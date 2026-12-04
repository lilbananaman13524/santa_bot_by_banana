import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createSantaServer } from '../server.mjs';

async function start(t, databasePath = ':memory:') {
  const server = createSantaServer({ databasePath });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.listening ? new Promise(resolve => server.close(resolve)) : undefined);
  return { url: `http://127.0.0.1:${server.address().port}`, server };
}

function visitor(url, initialCookie = '') {
  let cookie = initialCookie;
  return {
    cookie: () => cookie,
    async request(path, data) {
      const options = { headers: cookie ? { cookie } : {} };
      if (data !== undefined) {
        Object.assign(options, { method: 'POST', body: JSON.stringify(data) });
        options.headers['Content-Type'] = 'application/json';
      }
      const response = await fetch(url + '/api' + path, options);
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return { status: response.status, ...await response.json() };
    },
  };
}

test('one private draw, shared progress, recovery and completion', async t => {
  const { url } = await start(t);
  const players = Array.from({ length: 4 }, () => visitor(url));
  const [organizer, first, second, third] = players;
  const created = await organizer.request('/rooms', { name: 'Аня', reveal: true });
  assert.equal(created.status, 201);
  assert.match(created.room.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  assert.equal(created.room.title, 'Тайный Санта · Аня');
  const path = '/rooms/' + created.room.code;
  assert.equal((await first.request(path)).status, 403);
  assert.equal((await organizer.request(path + '/draw', {})).status, 409);

  const entries = await Promise.all([first, second, third].map((player, index) => player.request(path + '/join', { name: ['Борис', 'Вера', 'Глеб'][index] })));
  assert.ok(entries.every(result => result.key && result.room.state === 'WAITING'));
  assert.equal((await first.request(path + '/draw', {})).status, 403);
  const drawAttempts = await Promise.all([organizer.request(path + '/draw', {}), organizer.request(path + '/draw', {})]);
  assert.deepEqual(drawAttempts.map(result => result.status).sort(), [200, 409]);
  const rooms = (await Promise.all(players.map(player => player.request(path)))).map(result => result.room);
  const pairs = new Map(rooms.map(room => [room.you.name, room.recipient.name]));
  const seen = new Set();
  let name = rooms[0].you.name;
  for (let index = 0; index < players.length; index++) {
    assert.ok(!seen.has(name));
    seen.add(name);
    name = pairs.get(name);
  }
  assert.equal(name, rooms[0].you.name);
  assert.ok(rooms.every(room => room.giver === null && Object.keys(room.recipient).length === 2));
  assert.equal((await visitor(url).request(path + '/join', { name: 'Даша' })).status, 409);

  const wished = await first.request(path + '/wish', { wish: 'Чай и открытка' });
  const santaIndex = rooms.findIndex(room => room.recipient.name === wished.room.you.name);
  assert.equal((await players[santaIndex].request(path)).room.recipient.wish, 'Чай и открытка');
  await first.request(path + '/ready', { ready: true });
  const visible = (await organizer.request(path)).room;
  assert.equal(visible.readyCount, 1);
  assert.ok(visible.players.every(player => !('ready' in player) && !('keyHash' in player) && !('wish' in player)));
  const recovered = visitor(url);
  assert.equal((await recovered.request(path + '/recover', { key: 'wrong' })).status, 403);
  assert.equal((await recovered.request(path + '/recover', { key: entries[0].key })).room.you.id, entries[0].room.you.id);
  const finished = await organizer.request(path + '/complete', {});
  assert.equal(finished.room.state, 'COMPLETED');
  assert.deepEqual(finished.room.players.map(player => player.name).sort(), ['Аня', 'Борис', 'Вера', 'Глеб']);
  assert.equal(pairs.get(finished.room.giver.name), finished.room.you.name);
  assert.equal(finished.room.expiresAt - finished.room.completedAt, 90 * 86400000);
});

test('SQLite persists access and rooms across restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'santa-test-'));
  const database = join(directory, 'test.sqlite');
  try {
    const first = await start(t, database);
    const organizer = visitor(first.url);
    const create = await organizer.request('/rooms', { name: 'Я', plays: false });
    const path = '/rooms/' + create.room.code;
    assert.equal(create.room.players.length, 0);
    assert.equal((await organizer.request('/rooms', { name: 'Я' })).status, 201);
    assert.equal((await organizer.request('/rooms')).rooms.length, 2);
    await new Promise(resolve => first.server.close(resolve));

    const second = await start(t, database);
    try {
      const reopened = visitor(second.url, organizer.cookie());
      assert.equal((await reopened.request(path)).room.you.plays, false);
      assert.equal((await reopened.request(path + '/cancel', {})).room.state, 'CANCELLED');
      assert.equal((await reopened.request('/rooms')).rooms.length, 2);
    } finally { await new Promise(resolve => second.server.close(resolve)); }
  } finally { rmSync(directory, { recursive: true }); }
});

test('only the organizer can explicitly confirm permanent deletion of a game', async t => {
  const { url } = await start(t);
  const organizer = visitor(url);
  const participant = visitor(url);
  const stranger = visitor(url);
  const { room } = await organizer.request('/rooms', { name: 'Аня' });
  const path = '/rooms/' + room.code;
  const { key } = await participant.request(path + '/join', { name: 'Борис' });
  const other = await participant.request('/rooms', { name: 'Борис' });

  assert.equal((await organizer.request('/rooms')).rooms[0].canDelete, true);
  assert.equal((await participant.request('/rooms')).rooms.find(game => game.code === room.code).canDelete, false);
  assert.equal((await participant.request(path + '/delete', { confirm: true })).status, 403);
  assert.equal((await stranger.request(path + '/delete', { confirm: true })).status, 403);
  assert.equal((await organizer.request(path + '/delete', {})).status, 400);
  assert.equal((await participant.request(path)).status, 200);

  const deleted = await organizer.request(path + '/delete', { confirm: true });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.memberId, room.you.id);
  assert.deepEqual((await organizer.request('/rooms')).rooms, []);
  assert.deepEqual((await participant.request('/rooms')).rooms.map(game => game.code), [other.room.code]);
  assert.equal((await participant.request(path)).status, 404);
  assert.equal((await stranger.request(path + '/preview')).status, 404);
  assert.equal((await stranger.request(path + '/join', { name: 'Вера' })).status, 404);
  assert.equal((await stranger.request(path + '/recover', { key })).status, 404);
});

test('a due game completes automatically and expired completed games are deleted', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'santa-lifecycle-'));
  const database = join(directory, 'test.sqlite');
  const { url, server } = await start(t, database);
  const db = new DatabaseSync(database);
  try {
    const organizer = visitor(url);
    const { room } = await organizer.request('/rooms', { name: 'Аня' });
    const path = '/rooms/' + room.code;
    await visitor(url).request(path + '/join', { name: 'Борис' });
    await visitor(url).request(path + '/join', { name: 'Борис' });
    assert.equal((await organizer.request(path + '/draw', {})).room.players.length, 3);
    const row = db.prepare('SELECT payload FROM rooms WHERE code = ?').get(room.code);
    const payload = JSON.parse(row.payload);
    payload.settings.deadline = Date.now() - 1000;
    db.prepare('UPDATE rooms SET payload = ?, deadline = ? WHERE code = ?').run(JSON.stringify(payload), payload.settings.deadline, room.code);
    assert.equal((await organizer.request(path)).room.state, 'COMPLETED');
    db.prepare('UPDATE rooms SET completed_at = ? WHERE code = ?').run(Date.now() - 91 * 86400000, room.code);
    assert.equal((await organizer.request(path)).status, 404);
    assert.deepEqual((await organizer.request('/rooms')).rooms, []);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM room_registry WHERE code = ?').get(room.code).count, 1);
    assert.throws(() => db.prepare('INSERT INTO room_registry (code) VALUES (?)').run(room.code), /UNIQUE/);
  } finally {
    db.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true });
  }
});

test('existing rooms get eight-character codes while old invitations and access still work', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'santa-codes-'));
  const database = join(directory, 'test.sqlite');
  const legacyCode = 'ABC234';
  try {
    const first = await start(t, database);
    const organizer = visitor(first.url);
    const { room, key } = await organizer.request('/rooms', { name: 'Аня' });
    await new Promise(resolve => first.server.close(resolve));

    const db = new DatabaseSync(database);
    try {
      const { payload } = db.prepare('SELECT payload FROM rooms WHERE code = ?').get(room.code);
      const legacy = { ...JSON.parse(payload), code: legacyCode };
      db.prepare('INSERT INTO rooms (code, payload, state) VALUES (?, ?, ?)').run(legacyCode, JSON.stringify(legacy), legacy.state);
      db.prepare('UPDATE access SET code = ? WHERE code = ?').run(legacyCode, room.code);
      db.prepare('DELETE FROM rooms WHERE code = ?').run(room.code);
      db.prepare('DROP TABLE room_registry').run();
    } finally { db.close(); }

    const second = await start(t, database);
    try {
      const reopened = visitor(second.url, organizer.cookie());
      const path = '/rooms/' + legacyCode;
      const { room: updated } = await reopened.request(path);
      assert.match(updated.code, /^[A-Z0-9]{8}$/);
      assert.equal(updated.you.id, room.you.id);
      assert.deepEqual((await reopened.request('/rooms')).rooms.map(game => game.code), [updated.code]);
      const guest = visitor(second.url);
      assert.equal((await guest.request(path + '/preview')).preview.code, updated.code);
      assert.equal((await guest.request(path + '/join', { name: 'Борис' })).room.code, updated.code);
      assert.equal((await visitor(second.url).request(path + '/recover', { key })).room.you.id, room.you.id);
      const codes = await Promise.all(Array.from({ length: 10 }, async () => {
        const { room } = await visitor(second.url).request('/rooms', { name: 'Вера' });
        return room.code;
      }));
      assert.equal(new Set([updated.code, ...codes]).size, 11);
      assert.equal((await reopened.request(path + '/delete', { confirm: true })).status, 200);
      assert.equal((await guest.request(path + '/preview')).status, 404);
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM room_registry').get().count, 11);
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM rooms').get().count, 10);
      } finally { db.close(); }
    } finally { await new Promise(resolve => second.server.close(resolve)); }
  } finally { rmSync(directory, { recursive: true }); }
});
