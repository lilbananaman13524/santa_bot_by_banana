import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const publicDirectory = new URL('./public/', import.meta.url);
const retention = 90 * 24 * 60 * 60 * 1000;
const sessionLifetime = 180 * 24 * 60 * 60;
const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const codeLength = 8;
const cookieName = 'santa_session';
const sessionPattern = /^[A-Za-z0-9_-]{43}$/;
const stateNames = new Set(['WAITING', 'ACTIVE']);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function reject(status, message) {
  throw new RequestError(status, message);
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function field(value, maxLength, label, required = false) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((value != null && typeof value !== 'string') || (required && !text) || text.length > maxLength) {
    reject(400, `${label}: укажите от ${required ? 1 : 0} до ${maxLength} символов.`);
  }
  return text;
}

function settings(input) {
  if (input.budget != null && !['string', 'number'].includes(typeof input.budget)) reject(400, 'Укажите сумму бюджета.');
  if (input.deadline != null && typeof input.deadline !== 'string') reject(400, 'Укажите дату и время обмена.');
  const budget = input.budget == null || input.budget === '' ? null : Number(input.budget);
  if (budget !== null && (!Number.isSafeInteger(budget) || budget < 1 || budget > 100000000)) {
    reject(400, 'Укажите целую сумму бюджета от 1 до 100 000 000 ₽.');
  }
  const deadline = input.deadline == null || input.deadline === '' ? null : Date.parse(input.deadline);
  if (deadline !== null && (!Number.isFinite(deadline) || deadline <= Date.now())) {
    reject(400, 'Укажите будущие дату и время обмена.');
  }
  return { budget, deadline, text: field(input.rules, 2000, 'Правила'), reveal: input.reveal === true };
}

function newMember(name, plays) {
  const key = randomBytes(24).toString('base64url');
  return { key, member: { id: randomUUID(), name, plays, keyHash: hash(key), wish: '', ready: false } };
}

function roomSummary(room) {
  return { code: room.code, title: room.title, state: room.state };
}

function roomView(room, member) {
  const organizer = member.id === room.organizerId;
  const players = room.members.filter(person => person.plays);
  const assignmentsVisible = room.state === 'ACTIVE' || room.state === 'COMPLETED';
  const recipient = assignmentsVisible && room.members.find(person => person.id === room.assignments[member.id]);
  const giver = room.state === 'COMPLETED' && room.settings.reveal && players.find(person => room.assignments[person.id] === member.id);
  return {
    ...roomSummary(room),
    organizerName: room.members.find(person => person.id === room.organizerId).name,
    players: players.map(person => ({ id: person.id, name: person.name, organizer: person.id === room.organizerId })),
    you: { id: member.id, name: member.name, organizer, plays: member.plays, wish: member.wish, ready: member.ready },
    settings: room.settings,
    rulesChangedAt: room.rulesChangedAt,
    recipient: recipient ? { name: recipient.name, wish: recipient.wish } : null,
    giver: giver ? { name: giver.name } : null,
    readyCount: assignmentsVisible ? players.filter(person => person.ready).length : 0,
    completedAt: room.completedAt,
    expiresAt: room.completedAt ? room.completedAt + retention : null,
  };
}

async function jsonBody(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    reject(415, 'Обновите страницу и попробуйте ещё раз.');
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 16000) reject(413, 'Слишком большой объём данных.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    reject(400, 'Обновите страницу и попробуйте ещё раз.');
  }
}

export function createSantaServer({ databasePath = './data/santa.sqlite', secureCookies = false } = {}) {
  if (databasePath !== ':memory:') mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL, deadline INTEGER, completed_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS access (
      session TEXT NOT NULL, code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
      member TEXT NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY (session, code)
    );
    CREATE TABLE IF NOT EXISTS room_registry (code TEXT PRIMARY KEY, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS legacy_room_codes (
      code TEXT PRIMARY KEY, room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS rooms_lifecycle ON rooms(state, deadline, completed_at);
    CREATE INDEX IF NOT EXISTS access_by_member ON access(code, member);
  `);
  const selectRoom = db.prepare('SELECT payload FROM rooms WHERE code = ?');
  const resolveLegacyCode = db.prepare('SELECT room_code FROM legacy_room_codes WHERE code = ?');
  const reserveCode = db.prepare('INSERT INTO room_registry (code, created_at) VALUES (?, ?) ON CONFLICT(code) DO NOTHING');
  const findAccess = db.prepare('SELECT member FROM access WHERE session = ? AND code = ?');
  const putRoom = db.prepare(`
    INSERT INTO rooms VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET payload=excluded.payload, state=excluded.state,
      deadline=excluded.deadline, completed_at=excluded.completed_at
  `);
  const putAccess = db.prepare(`
    INSERT INTO access VALUES (?, ?, ?, ?)
    ON CONFLICT(session, code) DO UPDATE SET member=excluded.member, seen_at=excluded.seen_at
  `);
  const sessionRooms = db.prepare('SELECT rooms.payload, access.member FROM access JOIN rooms USING (code) WHERE session = ? ORDER BY seen_at DESC');
  const dueRooms = db.prepare("SELECT payload FROM rooms WHERE state = 'ACTIVE' AND deadline <= ?");
  const expireRooms = db.prepare("DELETE FROM rooms WHERE state = 'COMPLETED' AND completed_at <= ?");
  const deleteRoom = db.prepare('DELETE FROM rooms WHERE code = ?');
  const expireSessions = db.prepare('DELETE FROM access WHERE seen_at <= ?');
  const removeAccess = db.prepare('DELETE FROM access WHERE code = ? AND member = ?');
  const touchAccess = db.prepare('UPDATE access SET seen_at = ? WHERE session = ? AND code = ?');
  const rateLimits = new Map();
  const files = new Map([
    ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
    ['/create-photo.png', ['create-photo.png', 'image/png']],
  ]);
  const shell = ['index.html', 'text/html; charset=utf-8'];
  const staticFiles = new Map([...files.values(), shell].map(([file]) => [file, readFileSync(new URL(file, publicDirectory))]));

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function save(room) {
    putRoom.run(room.code, JSON.stringify(room), room.state, room.settings.deadline, room.completedAt);
  }

  function registerRoomCode(createdAt) {
    let code;
    do {
      code = Array.from({ length: codeLength }, () => codeAlphabet[randomInt(codeAlphabet.length)]).join('');
    } while (reserveCode.run(code, createdAt).changes === 0);
    return code;
  }

  function migrateRoomCodes() {
    transaction(() => {
      db.exec('INSERT OR IGNORE INTO room_registry (code) SELECT code FROM rooms WHERE length(code) = 8');
      const legacyRooms = db.prepare('SELECT code, payload FROM rooms WHERE length(code) = 6').all();
      const moveAccess = db.prepare('UPDATE access SET code = ? WHERE code = ?');
      const saveAlias = db.prepare('INSERT INTO legacy_room_codes VALUES (?, ?)');
      for (const { code, payload } of legacyRooms) {
        const room = JSON.parse(payload);
        room.code = registerRoomCode(null);
        save(room);
        moveAccess.run(room.code, code);
        saveAlias.run(code, room.code);
        deleteRoom.run(code);
      }
    });
  }

  function complete(room, completedAt) {
    room.state = 'COMPLETED';
    room.completedAt = completedAt;
  }

  function maintainRooms() {
    const now = Date.now();
    transaction(() => {
      for (const row of dueRooms.all(now)) {
        const room = JSON.parse(row.payload);
        complete(room, room.settings.deadline);
        save(room);
      }
      expireRooms.run(now - retention);
      expireSessions.run(now - sessionLifetime * 1000);
    });
    for (const [key, limit] of rateLimits) {
      if (limit.until <= now) rateLimits.delete(key);
    }
  }

  function limit(request, action, max) {
    const key = `${request.socket.remoteAddress}/${action}`;
    const now = Date.now();
    const previous = rateLimits.get(key);
    const bucket = previous?.until > now ? previous : { count: 0, until: now + 60_000 };
    if (bucket.count >= max) reject(429, 'Слишком много попыток. Попробуйте через минуту.');
    bucket.count++;
    rateLimits.set(key, bucket);
  }

  function session(request, response, refresh = false) {
    const candidates = (request.headers.cookie ?? '').split(';').map(part => part.trim());
    const value = candidates.find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const token = sessionPattern.test(value ?? '') ? value : randomBytes(32).toString('base64url');
    if (token !== value || refresh) {
      response.setHeader('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionLifetime}${secureCookies ? '; Secure' : ''}`);
    }
    return hash(token);
  }

  function readRoom(code) {
    const row = selectRoom.get(code.length === codeLength ? code : resolveLegacyCode.get(code)?.room_code ?? code);
    if (!row) reject(404, 'Комната не найдена. Проверьте код или ссылку.');
    return JSON.parse(row.payload);
  }

  function createRoom(input, sessionId) {
    const name = field(input.name, 60, 'Имя', true);
    const title = field(input.title, 80, 'Название комнаты') || `Тайный Санта · ${name}`;
    const { member, key } = newMember(name, input.plays !== false);
    const initialSettings = settings(input);
    const code = registerRoomCode(Date.now());
    const room = {
      code, title, state: 'WAITING', organizerId: member.id, members: [member],
      settings: initialSettings, assignments: {}, completedAt: null, rulesChangedAt: null,
    };
    save(room);
    putAccess.run(sessionId, code, member.id, Date.now());
    return { room: roomView(room, member), key };
  }

  function updateRoom(room, member, action, input) {
    const players = room.members.filter(person => person.plays);
    const organizer = member.id === room.organizerId;
    if (['draw', 'remove', 'rules', 'complete', 'cancel', 'delete'].includes(action) && !organizer) {
      reject(403, 'Это действие доступно организатору.');
    }
    if (action === 'delete') {
      if (input.confirm !== true) reject(400, 'Подтвердите удаление игры.');
      deleteRoom.run(room.code);
      return { memberId: member.id };
    }
    if (action === 'draw') {
      if (room.state !== 'WAITING') reject(409, 'Жеребьёвка уже проведена или игра закрыта.');
      if (players.length < 3) reject(409, 'Для жеребьёвки нужны хотя бы три игрока.');
      if (room.settings.deadline && room.settings.deadline <= Date.now()) reject(409, 'Дата обмена прошла. Обновите её в правилах игры.');
      for (let index = players.length - 1; index > 0; index--) {
        const target = randomInt(index + 1);
        [players[index], players[target]] = [players[target], players[index]];
      }
      room.assignments = Object.fromEntries(players.map((person, index) => [person.id, players[(index + 1) % players.length].id]));
      room.state = 'ACTIVE';
    } else if (action === 'remove') {
      if (room.state !== 'WAITING') reject(409, 'После жеребьёвки состав изменить нельзя.');
      if (input.member === room.organizerId) reject(400, 'Организатора нельзя удалить.');
      const index = room.members.findIndex(person => person.id === input.member);
      if (index < 0) reject(404, 'Игрок уже покинул комнату.');
      room.members.splice(index, 1);
      removeAccess.run(room.code, input.member);
    } else if (action === 'rules') {
      if (!stateNames.has(room.state)) reject(409, 'Игра закрыта.');
      const next = settings({ ...input, reveal: room.state === 'WAITING' ? input.reveal : room.settings.reveal });
      if (JSON.stringify(next) !== JSON.stringify(room.settings)) {
        room.settings = next;
        room.rulesChangedAt = Date.now();
      }
    } else if (action === 'wish') {
      if (!member.plays || !stateNames.has(room.state)) reject(409, 'Пожелания сейчас недоступны.');
      member.wish = field(input.wish, 1500, 'Пожелания');
    } else if (action === 'ready') {
      if (!member.plays || room.state !== 'ACTIVE') reject(409, 'Отметить готовность можно только во время игры.');
      if (typeof input.ready !== 'boolean') reject(400, 'Укажите состояние подарка.');
      member.ready = input.ready;
    } else if (action === 'complete') {
      if (room.state !== 'ACTIVE') reject(409, 'Завершить можно только активную игру.');
      complete(room, Date.now());
    } else if (action === 'cancel') {
      if (!stateNames.has(room.state)) reject(409, 'Игра уже закрыта.');
      room.state = 'CANCELLED';
    } else {
      reject(404, 'Действие не найдено.');
    }
    save(room);
    return { room: roomView(room, member) };
  }

  async function handle(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const { pathname } = url;
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (!pathname.startsWith('/api/')) {
      const page = /^\/(?:games|create|join|recover|(?:room|join)\/(?:[A-Za-z0-9]{8}|[A-Za-z0-9]{6}))?$/.test(pathname);
      const asset = files.get(pathname) ?? (page ? shell : null);
      if (!asset || !['GET', 'HEAD'].includes(request.method)) reject(404, 'Страница не найдена.');
      if (asset === shell) session(request, response);
      response.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-cache' });
      response.end(request.method === 'HEAD' ? undefined : staticFiles.get(asset[0]));
      return;
    }
    const method = request.method;
    if (method !== 'GET' && method !== 'POST') reject(405, 'Способ запроса недоступен.');
    if (request.headers['sec-fetch-site'] === 'cross-site') reject(403, 'Откройте сайт напрямую.');
    if (method === 'POST' && request.headers.origin) {
      let sameHost = false;
      try { sameHost = new URL(request.headers.origin).host === request.headers.host; } catch {}
      if (!sameHost) reject(403, 'Откройте сайт напрямую.');
    }
    const input = method === 'POST' ? await jsonBody(request) : null;
    const sessionId = session(request, response, true);
    maintainRooms();
    let result;
    let status = 200;
    if (pathname === '/api/rooms' && method === 'GET') {
      result = { rooms: sessionRooms.all(sessionId).map(({ payload, member }) => {
        const room = JSON.parse(payload);
        return { ...roomSummary(room), canDelete: member === room.organizerId };
      }) };
    } else if (pathname === '/api/rooms' && method === 'POST') {
      limit(request, 'create', 20);
      result = transaction(() => createRoom(input, sessionId));
      status = 201;
    } else {
      const match = pathname.match(/^\/api\/rooms\/([a-z0-9]{8}|[a-z0-9]{6})(?:\/([a-z]+))?$/i);
      if (!match) reject(404, 'Комната не найдена. Проверьте код или ссылку.');
      const action = match[2];
      if (['preview', 'join', 'recover'].includes(action)) limit(request, action, 40);
      result = transaction(() => {
        const room = readRoom(match[1].toUpperCase());
        const { code } = room;
        if (method === 'GET' && action === 'preview') return { preview: roomSummary(room), hasAccess: Boolean(findAccess.get(sessionId, code)) };
        const memberId = findAccess.get(sessionId, code)?.member;
        const member = room.members.find(person => person.id === memberId);
        if (method === 'POST' && action === 'recover') {
          const key = field(input.key, 100, 'Личный ключ', true);
          const match = room.members.find(person => person.keyHash === hash(key));
          if (!match) reject(403, 'Личный ключ не подошёл. Проверьте ключ и код комнаты.');
          putAccess.run(sessionId, code, match.id, Date.now());
          return { room: roomView(room, match) };
        }
        if (method === 'POST' && action === 'join') {
          if (member) return { room: roomView(room, member) };
          if (room.state !== 'WAITING') reject(409, 'Игра уже началась или закрыта. Войти можно по личному ключу.');
          const name = field(input.name, 60, 'Имя', true);
          if (room.members.length >= 100) reject(409, 'В комнате больше нет свободных мест.');
          const { key, member: newcomer } = newMember(name, true);
          room.members.push(newcomer);
          save(room);
          putAccess.run(sessionId, code, newcomer.id, Date.now());
          return { room: roomView(room, newcomer), key };
        }
        if (!member) reject(403, 'Войдите в комнату по приглашению или восстановите доступ.');
        touchAccess.run(Date.now(), sessionId, code);
        if (method === 'GET' && !action) return { room: roomView(room, member) };
        if (method === 'POST') return updateRoom(room, member, action, input);
        reject(404, 'Действие не найдено.');
      });
    }
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(result));
  }

  migrateRoomCodes();
  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      if (!(error instanceof RequestError)) console.error(error.message);
      if (response.headersSent || response.destroyed) return;
      response.writeHead(error.status ?? 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ error: error.status ? error.message : 'Не удалось выполнить действие. Попробуйте ещё раз.' }));
    });
  });
  const cleanup = setInterval(() => {
    try { maintainRooms(); } catch (error) { console.error(error.message); }
  }, 30_000).unref();
  server.on('close', () => { clearInterval(cleanup); db.close(); });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT ?? 3000);
  const server = createSantaServer({ databasePath: process.env.SANTA_DATABASE, secureCookies: process.env.SECURE_COOKIES === '1' });
  server.listen(port, host, () => console.log(`Тайный Санта · http://${host}:${server.address().port}`));
}
