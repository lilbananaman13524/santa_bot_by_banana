const content = document.querySelector('#santa-content');
const dialog = document.querySelector('#santa-dialog');
const toast = document.querySelector('#santa-toast');
const home = document.querySelector('#santa-home');
const states = { WAITING: 'Ожидаем участников', ACTIVE: 'Игра идёт', COMPLETED: 'Игра завершена', CANCELLED: 'Игра отменена' };
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeStyle: 'short' });
const zone = new Intl.DateTimeFormat('ru-RU', { timeZoneName: 'short' }).formatToParts().find(part => part.type === 'timeZoneName').value;
const numberFormat = new Intl.NumberFormat('ru-RU');
const playerPlural = new Intl.PluralRules('ru-RU');
const roomCode = /^(?:[A-Z0-9]{8}|[A-Z0-9]{6})$/;
const spark = '<span class="santa-spark" aria-hidden="true"></span>';
const envelope = '<span class="santa-envelope"></span>';
let currentRoom;
let currentGames;
const tabKeys = new Map();
let routeVersion = 0;
let mutationPending = false;
let refreshing = false;
let toastTimeout;

function esc(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value ?? '').replace(/[&<>"']/g, char => entities[char]);
}

function notify(message) {
  clearTimeout(toastTimeout);
  toast.textContent = message;
  toast.hidden = false;
  toastTimeout = setTimeout(() => { toast.hidden = true; }, 4000);
}

async function api(path, body) {
  let response;
  try {
    response = await fetch('/api' + path, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Нет связи с сайтом. Проверьте подключение и попробуйте ещё раз.');
  }
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error);
    error.status = response.status;
    throw error;
  }
  return result;
}

function formPage(title, body) {
  content.innerHTML = `<section class="santa-form-view"><h1>${title}</h1>${body}</section>`;
}

function errorRegion() {
  return '<p class="santa-error" role="alert" hidden></p>';
}

function openingForm(action, fields, label, extra = '') {
  return `<form data-form="${action}">${fields}${errorRegion()}
    <button class="santa-primary" type="submit">${label}</button>${extra}</form>`;
}

function nameInput() {
  return '<label>Ваше имя<input name="name" required maxlength="60" autocomplete="nickname"></label>';
}

function codeInput(code = '') {
  return `<label>Код комнаты<input name="code" value="${esc(code)}" required maxlength="8"
    placeholder="8 букв и цифр"
    autocapitalize="characters" spellcheck="false" autocomplete="off"></label>`;
}

function localDateInput(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  const local = new Date(timestamp - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function ruleField(label, name, input, enabled) {
  return `<div class="santa-rule-field">
    <label class="santa-check"><input type="checkbox" data-toggle="${name}" ${enabled ? 'checked' : ''}> ${label}</label>
    <div data-field="${name}" ${enabled ? '' : 'hidden'}>${input}</div>
  </div>`;
}

function ruleFields(settings = {}, allowReveal = true) {
  return [
    ruleField('Установить бюджет', 'budget', `<label>До, ₽<input type="number" name="budget" min="1" max="100000000" value="${esc(settings.budget)}" ${settings.budget ? 'required' : 'disabled'}></label>`, Boolean(settings.budget)),
    ruleField('Назначить дату обмена', 'deadline', `<label>Дата и время обмена (${esc(zone)})<input type="datetime-local" name="deadline" value="${localDateInput(settings.deadline)}" ${settings.deadline ? 'required' : 'disabled'}></label>`, Boolean(settings.deadline)),
    ruleField('Добавить правила', 'rules', `<label>Правила игры<textarea name="rules" rows="3" maxlength="2000" ${settings.text ? '' : 'disabled'}>${esc(settings.text)}</textarea></label>`, Boolean(settings.text)),
    allowReveal ? `<label class="santa-check"><input type="checkbox" name="reveal" ${settings.reveal ? 'checked' : ''}> Раскрыть Санту после завершения</label>` : '',
  ].join('');
}

function renderCreate() {
  const form = openingForm('create', `${nameInput()}
    <details class="santa-settings">
      <summary>Дополнительные настройки</summary>
      <label>Название комнаты<input name="title" maxlength="80" placeholder="Автоматическое название"></label>
      <label class="santa-check"><input type="checkbox" name="plays" checked> Я участвую в обмене</label>
      ${ruleFields()}
    </details>`, 'Создать комнату');
  content.innerHTML = `<section class="santa-form-view santa-create-view">
    <div><h1>Создать комнату</h1>${form}</div>
    <div class="santa-photo-stage">
      <div class="santa-photo-slot" id="santa-create-photo" aria-hidden="true">
        <figure class="santa-photo-print">
          <img src="/create-photo.png" width="1280" height="960" alt="Групповая фотография в компьютерном классе">
          <span class="santa-photo-stamp" aria-hidden="true">${spark}</span>
        </figure>
      </div>
      <button type="button" class="santa-photo-envelope" data-photo-envelope
        aria-label="Открыть конверт" aria-expanded="false" aria-controls="santa-create-photo">
        <span class="santa-photo-flap" aria-hidden="true"></span>
        <span class="santa-photo-seal" aria-hidden="true">${spark}</span>
      </button>
    </div>
  </section>`;
}

function renderJoin(preview = null) {
  const recover = preview ? '/recover?code=' + preview.code : '/recover';
  const title = preview ? esc(preview.title) : 'Присоединиться';
  if (preview && preview.state !== 'WAITING') {
    formPage(title, `<p class="santa-message">${states[preview.state]}. Участники могут войти по личному ключу.</p>
      <p><a class="santa-link" href="${recover}" data-nav>Восстановить доступ</a></p>`);
    return;
  }
  const fields = (preview ? `<input type="hidden" name="code" value="${preview.code}">` : codeInput()) + nameInput();
  formPage(title, openingForm('join', fields, 'Присоединиться', `<a class="santa-link" href="${recover}" data-nav>Восстановить доступ</a>`));
}

function renderRecover(code) {
  formPage('Восстановить доступ', `<p class="santa-message">Используйте код комнаты и личный ключ, который получили при входе.</p>
    ${openingForm('recover', codeInput(code) + '<label>Личный ключ<input type="password" name="key" required maxlength="100" autocomplete="off"></label>', 'Вернуться в игру')}`);
}

function renderGames(rooms) {
  currentGames = rooms;
  const list = rooms.length ? `<ul class="santa-game-list">${rooms.map(room => `<li>
      <a href="/room/${room.code}" data-nav>${esc(room.title)}</a>
      <div class="santa-game-meta">
        <span>${states[room.state]}</span>
        ${room.canDelete ? `<button type="button" class="santa-link santa-danger" data-action="deletegame"
          data-code="${room.code}" aria-label="Удалить игру «${esc(room.title)}»">Удалить</button>` : ''}
      </div>
    </li>`).join('')}</ul>` : '<p class="santa-message">На этом устройстве пока нет сохранённых игр.</p>';
  formPage('Мои игры', `${list}<div class="santa-actions santa-games-actions">
    <a class="santa-primary" href="/create" data-nav>Создать комнату</a>
    <a class="santa-link" href="/recover" data-nav>Восстановить доступ</a>
  </div>`);
}

function formatDeadline(deadline) {
  return `${dateFormat.format(deadline)} · ${zone}`;
}

function noteList(room) {
  const { settings } = room;
  const notes = [];
  if (settings.budget) notes.push(`<p>Бюджет до ${numberFormat.format(settings.budget)} ₽</p>`);
  if (settings.deadline) notes.push(`<p>Обмен подарками — ${esc(formatDeadline(settings.deadline))}</p>`);
  if (settings.text) notes.push(`<p class="santa-user-text">${esc(settings.text)}</p>`);
  if (settings.reveal) notes.push('<p>После завершения каждый игрок узнает своего Санту.</p>');
  return notes.join('') || '<p>Дополнительных правил пока нет.</p>';
}

function rulesPanel(room) {
  const canEdit = room.you.organizer && ['WAITING', 'ACTIVE'].includes(room.state);
  return `<details data-panel="rules"><summary>Правила игры${room.rulesChangedAt ? '<span class="santa-update">Обновлены</span>' : ''}</summary>
    ${noteList(room)}
    ${canEdit ? '<button type="button" class="santa-link" data-action="rules">Изменить правила</button>' : ''}
  </details>`;
}

function wishesPanel(room) {
  if (!room.you.plays) return '';
  return `<details data-panel="wishes"><summary>Мои пожелания</summary>
    <p class="santa-user-text">${esc(room.you.wish || 'Вы пока ничего не написали.')}</p>
    <button type="button" class="santa-link" data-action="wish">${room.you.wish ? 'Изменить пожелания' : 'Добавить пожелания'}</button>
  </details>`;
}

function invitePanel(room) {
  return `<div class="santa-room-feature santa-invite">
    <div class="santa-invite-art" aria-hidden="true"><span class="santa-pine"></span>${spark}${envelope}</div>
    <h2>Пригласите друзей</h2>
    <p>Код комнаты <strong class="santa-code">${room.code}</strong></p>
    <button class="santa-primary" type="button" data-action="invite">Скопировать ссылку</button>
  </div>`;
}

function playersPanel(room) {
  const waiting = room.state === 'WAITING';
  const missing = Math.max(0, 3 - room.players.length);
  const list = room.players.map(player => {
    const isYou = player.id === room.you.id;
    const label = [player.organizer ? 'Организатор' : '', isYou ? 'вы' : ''].filter(Boolean).join(' · ');
    const canRemove = waiting && room.you.organizer && !isYou;
    return `<li><strong>${esc(player.name)}</strong>
      ${label ? `<span>${label}</span>` : ''}
      ${canRemove ? `<button type="button" class="santa-link" data-action="remove" data-member="${player.id}" aria-label="Удалить игрока ${esc(player.name)}">Удалить</button>` : ''}
    </li>`;
  }).join('');
  const draw = room.you.organizer ? `<button class="santa-secondary" type="button" data-action="draw"
    ${missing ? 'disabled aria-describedby="santa-minimum-hint"' : ''}>Провести жеребьёвку</button>` : '';
  const hint = missing === 0 ? (room.you.organizer ? 'Все готово для жеребьёвки.' : 'Жеребьёвку проведёт организатор.')
    : missing === 1 ? 'Для жеребьёвки нужен ещё один игрок.' : missing === 2 ? 'Для жеребьёвки нужны ещё два игрока.' : 'Для жеребьёвки нужны хотя бы три игрока.';
  return `<section><h2>Участники <span class="santa-count">${room.players.length}</span></h2>
    ${list ? `<ul class="santa-players">${list}</ul>` : '<p class="santa-note">Игроки ещё не присоединились.</p>'}
    ${room.players.some(player => player.organizer) ? '' : `<p class="santa-note">Организатор · ${esc(room.organizerName)}</p>`}
    ${waiting ? `<p id="santa-minimum-hint" class="santa-note">${hint}</p>${draw}` : ''}
  </section>`;
}

function recipientPanel(room) {
  if (!room.recipient) return playersPanel(room);
  return `<div class="santa-room-feature santa-recipient">
    <div class="santa-recipient-art" aria-hidden="true">${envelope}${spark}</div>
    <div><p>Вы дарите подарок</p><h2>${esc(room.recipient.name)}</h2></div>
    <p class="santa-user-text">${esc(room.recipient.wish || 'Пожеланий пока нет.')}</p>
  </div>`;
}

function progressPanel(room) {
  const verb = playerPlural.select(room.readyCount) === 'one' ? 'готов' : 'готовы';
  return `<section class="santa-progress"><h2>Готовность подарков</h2>
    <progress aria-label="Общая готовность подарков" value="${room.readyCount}" max="${room.players.length}"></progress>
    <p>${room.readyCount} из ${room.players.length} ${verb}</p>
    ${room.you.plays ? `<label class="santa-check"><input type="checkbox" data-ready ${room.you.ready ? 'checked' : ''}> Мой подарок готов</label>` : ''}
  </section>`;
}

function deadlinePanel(deadline) {
  if (!deadline) return '';
  return `<section class="santa-date"><h2>Обмен подарками</h2>
    <p>${esc(formatDeadline(deadline))}</p><p class="santa-note" data-deadline="${deadline}"></p>
  </section>`;
}

function organizerPanel(room) {
  if (!room.you.organizer || !['WAITING', 'ACTIVE'].includes(room.state)) return '';
  return `<details data-panel="organizer"><summary>Управление игрой</summary><div class="santa-organizer-actions">
    ${room.state === 'ACTIVE' ? '<button type="button" class="santa-link" data-action="complete">Завершить игру</button>' : ''}
    <button type="button" class="santa-link santa-danger" data-action="cancel">Отменить игру</button>
  </div></details>`;
}

function rememberKey(memberId, key) {
  tabKeys.set(memberId, key);
  try { sessionStorage.setItem('santa-key:' + memberId, key); } catch {}
}

function personalKey(room) {
  const memberId = room.you.id;
  if (tabKeys.has(memberId)) return tabKeys.get(memberId);
  try { return sessionStorage.getItem('santa-key:' + memberId); } catch { return null; }
}

function keyPanel(room) {
  const key = personalKey(room);
  if (!key) return '';
  return `<section class="santa-key"><h2>Сохраните личный ключ</h2>
    <p>Он нужен для входа с другого устройства. Если сессия закончится, без ключа восстановить доступ не получится.</p>
    <div class="santa-key-actions">
      <button type="button" class="santa-secondary" data-action="key">Скопировать ключ</button>
      <details data-panel="key">
        <summary><span class="santa-key-show">Показать ключ</span><span class="santa-key-hide">Скрыть ключ</span></summary>
        <code>${esc(key)}</code>
      </details>
    </div>
  </section>`;
}

function renderRoom(room) {
  const openPanels = new Set([...content.querySelectorAll('details[open][data-panel]')].map(panel => panel.dataset.panel));
  const focused = document.activeElement?.dataset.action;
  const waiting = room.state === 'WAITING';
  const active = room.state === 'ACTIVE';
  const complete = room.state === 'COMPLETED';
  const organizerPlayers = room.you.organizer && room.you.plays ? playersPanel(room) : '';
  let body;
  if (waiting) {
    body = `${invitePanel(room)}<div class="santa-room-side">${playersPanel(room)}${wishesPanel(room)}${rulesPanel(room)}${organizerPanel(room)}</div>`;
  } else if (active) {
    body = `${recipientPanel(room)}<div class="santa-room-side">${progressPanel(room)}${deadlinePanel(room.settings.deadline)}
      ${organizerPlayers || (room.you.plays ? `<details data-panel="players"><summary>Участники</summary>${playersPanel(room)}</details>` : '')}
      ${wishesPanel(room)}${rulesPanel(room)}${organizerPanel(room)}</div>`;
  } else if (complete) {
    body = `${recipientPanel(room)}<div class="santa-room-side">
      ${room.giver ? `<section><h2>Ваш Тайный Санта</h2><p class="santa-message">${esc(room.giver.name)}</p></section>` : ''}
      <p class="santa-note">Комната доступна до ${esc(dateFormat.format(room.expiresAt))}.</p>
      ${organizerPlayers}${rulesPanel(room)}</div>`;
  } else {
    body = `<p>Организатор отменил игру. Обмен подарками завершён.</p>
      ${room.you.organizer ? `<div class="santa-room-side">${playersPanel(room)}</div>` : ''}`;
  }
  currentRoom = room;
  content.innerHTML = `<section class="santa-room">
    <header class="santa-room-heading"><p class="santa-status">${spark}${states[room.state]}</p><h1>${esc(room.title)}</h1></header>
    ${keyPanel(room)}<div class="santa-room-grid">${body}</div>
  </section>`;
  for (const panel of content.querySelectorAll('details[data-panel]')) panel.open = openPanels.has(panel.dataset.panel);
  if (focused && focused !== 'remove') content.querySelector(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
  updateCountdown();
}

function updateCountdown() {
  const line = content.querySelector('[data-deadline]');
  if (!line) return;
  const minutes = Math.max(0, Math.ceil((Number(line.dataset.deadline) - Date.now()) / 60000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const rest = minutes % 60;
  line.textContent = minutes ? 'До обмена: ' + [days && `${days} дн.`, hours && `${hours} ч.`, !days && rest && `${rest} мин.`].filter(Boolean).join(' ') : 'Время обмена наступило.';
}

async function route() {
  const version = ++routeVersion;
  currentRoom = null;
  currentGames = null;
  if (dialog.open) dialog.close();
  const path = location.pathname;
  const match = path.match(/^\/(join|room)\/([a-z0-9]{8}|[a-z0-9]{6})$/i);
  if (path === '/') {
    content.replaceChildren(home.content.cloneNode(true));
    return;
  }
  if (path === '/create') return renderCreate();
  if (path === '/join') return renderJoin();
  if (path === '/recover') return renderRecover(new URLSearchParams(location.search).get('code') ?? '');
  formPage(path === '/games' ? 'Мои игры' : 'Комната', '<p class="santa-message" role="status">Загружаем…</p>');
  try {
    if (path === '/games') {
      const { rooms } = await api('/rooms');
      if (version === routeVersion) renderGames(rooms);
    } else if (match) {
      const code = match[2].toUpperCase();
      if (match[1] === 'join') {
        const { preview, hasAccess } = await api(`/rooms/${code}/preview`);
        if (version !== routeVersion) return;
        if (hasAccess) return go('/room/' + preview.code, { replace: true });
        if (preview.code !== code) history.replaceState(null, '', '/join/' + preview.code);
        renderJoin(preview);
      } else {
        const { room } = await api('/rooms/' + code);
        if (version !== routeVersion) return;
        if (room.code !== code) return go('/room/' + room.code, { replace: true, room });
        renderRoom(room);
      }
    } else {
      formPage('Страница не найдена', '<a href="/" data-nav class="santa-link">Вернуться на главную</a>');
    }
  } catch (error) {
    if (version !== routeVersion) return;
    const retry = match && error.status === 403 ? '/recover?code=' + match[2].toUpperCase() : '/join';
    formPage('Не удалось открыть страницу', `<p class="santa-message" role="alert">${esc(error.message)}</p>
      <a href="${retry}" data-nav class="santa-link">${retry.startsWith('/recover') ? 'Восстановить доступ' : 'Присоединиться к комнате'}</a>`);
  }
}

function go(path, { replace = false, room = null } = {}) {
  history[replace ? 'replaceState' : 'pushState'](null, '', path);
  document.title = room ? `${room.title} · Тайный Санта` : 'Тайный Санта';
  window.scrollTo(0, 0);
  if (room) {
    routeVersion++;
    currentGames = null;
    renderRoom(room);
  } else {
    route();
  }
}

function showDialog(title, body) {
  dialog.innerHTML = `<div class="santa-dialog-heading"><h2 id="santa-dialog-title">${title}</h2>
    <button type="button" class="santa-link" data-action="closedialog">Закрыть</button></div>${body}`;
  dialog.showModal();
}

function confirmGameDeletion(code) {
  const game = currentGames?.find(room => room.code === code && room.canDelete);
  if (!game) return;
  showDialog('Удалить игру?', `<p class="santa-message">Игра «${esc(game.title)}» будет удалена у всех участников.
    Восстановить её не получится.</p>${openingForm('deletegame',
    `<input type="hidden" name="code" value="${game.code}">`, 'Удалить игру')}`);
}

function openRoomAction(action, memberId) {
  const room = currentRoom;
  if (action === 'wish') {
    showDialog('Мои пожелания', openingForm('wish', `<label>Что вам хотелось бы получить?<textarea name="wish" rows="5" maxlength="1500">${esc(room.you.wish)}</textarea></label>`, 'Сохранить'));
  } else if (action === 'rules') {
    showDialog('Правила игры', openingForm('rules', ruleFields(room.settings, room.state === 'WAITING'), 'Сохранить правила'));
  } else {
    const copy = {
      draw: ['Провести жеребьёвку?', 'После жеребьёвки новые игроки не смогут присоединиться. Каждый участник получит одного получателя.', 'Провести жеребьёвку'],
      complete: ['Завершить игру?', 'Комната останется доступной ещё 90 дней.', 'Завершить игру'],
      cancel: ['Отменить игру?', 'Участники увидят сообщение об отмене, а назначения станут недоступны.', 'Отменить игру'],
      remove: ['Удалить игрока?', `Профиль «${room.players.find(player => player.id === memberId)?.name ?? ''}» потеряет доступ к комнате.`, 'Удалить игрока'],
    }[action];
    if (copy) showDialog(copy[0], `<p class="santa-message">${esc(copy[1])}</p>${openingForm(action,
      memberId ? `<input type="hidden" name="member" value="${esc(memberId)}">` : '', copy[2])}`);
  }
}

async function copyText(value, success, label) {
  try {
    await navigator.clipboard.writeText(value);
    notify(success);
  } catch {
    showDialog(label, `<form><label>${label}<input data-copy readonly value="${esc(value)}"></label></form>`);
    dialog.querySelector('[data-copy]').select();
  }
}

document.addEventListener('click', event => {
  const navigation = event.target.closest('[data-screen], [data-nav]');
  if (navigation && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    go(navigation.href ? navigation.pathname + navigation.search : navigation.dataset.screen === 'home' ? '/' : '/' + navigation.dataset.screen);
    return;
  }
  const tree = event.target.closest('[data-tree]');
  if (tree) {
    tree.setAttribute('aria-pressed', String(tree.getAttribute('aria-pressed') !== 'true'));
    return;
  }
  const photoEnvelope = event.target.closest('[data-photo-envelope]');
  if (photoEnvelope) {
    const open = photoEnvelope.getAttribute('aria-expanded') !== 'true';
    photoEnvelope.setAttribute('aria-expanded', String(open));
    photoEnvelope.setAttribute('aria-label', open ? 'Закрыть конверт' : 'Открыть конверт');
    document.getElementById(photoEnvelope.getAttribute('aria-controls')).setAttribute('aria-hidden', String(!open));
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const action = button.dataset.action;
  if (action === 'closedialog') dialog.close();
  else if (action === 'deletegame') confirmGameDeletion(button.dataset.code);
  else if (action === 'invite') copyText(location.origin + '/join/' + currentRoom.code, 'Ссылка скопирована', 'Ссылка приглашения');
  else if (action === 'key') copyText(personalKey(currentRoom), 'Личный ключ скопирован', 'Личный ключ');
  else if (currentRoom) openRoomAction(action, button.dataset.member);
});

document.addEventListener('change', async event => {
  const input = event.target;
  if (input.matches('[data-toggle]')) {
    const field = input.closest('.santa-rule-field').querySelector('[data-field]');
    const target = field.querySelector('input, textarea');
    field.hidden = !input.checked;
    target.disabled = !input.checked;
    target.required = input.checked && target.name !== 'rules';
  }
  if (input.matches('[data-ready]') && currentRoom) {
    const version = routeVersion;
    input.disabled = true;
    mutationPending = true;
    try {
      const { room } = await api(`/rooms/${currentRoom.code}/ready`, { ready: input.checked });
      if (version === routeVersion) {
        renderRoom(room);
        content.querySelector('[data-ready]')?.focus({ preventScroll: true });
      }
    } catch (error) {
      input.checked = !input.checked;
      notify(error.message);
    } finally {
      input.disabled = false;
      mutationPending = false;
    }
  }
});

function submittedSettings(data) {
  const deadline = data.get('deadline');
  return {
    budget: data.get('budget'), deadline: deadline ? new Date(deadline).toISOString() : null,
    rules: data.get('rules'), reveal: data.has('reveal'),
  };
}

document.addEventListener('submit', async event => {
  const form = event.target;
  event.preventDefault();
  const action = form.dataset.form;
  if (!action || mutationPending) return;
  const version = routeVersion;
  const data = new FormData(form);
  const errorRegion = form.querySelector('[role="alert"]');
  const submit = form.querySelector('[type="submit"]');
  errorRegion.hidden = true;
  submit.disabled = true;
  mutationPending = true;
  try {
    if (action === 'deletegame') {
      const { memberId } = await api(`/rooms/${data.get('code')}/delete`, { confirm: true });
      tabKeys.delete(memberId);
      try { sessionStorage.removeItem('santa-key:' + memberId); } catch {}
      if (version === routeVersion) {
        await route();
        notify('Игра удалена');
      }
      return;
    }
    let result;
    if (action === 'create') {
      result = await api('/rooms', { name: data.get('name'), title: data.get('title'), plays: data.has('plays'), ...submittedSettings(data) });
    } else if (action === 'join' || action === 'recover') {
      const code = String(data.get('code')).trim().toUpperCase();
      if (!roomCode.test(code)) throw new Error('Введите код комнаты из восьми букв и цифр.');
      result = await api(`/rooms/${code}/${action}`, { name: data.get('name'), key: data.get('key') });
    } else {
      const input = action === 'rules' ? submittedSettings(data) : { member: data.get('member'), wish: data.get('wish') };
      result = await api(`/rooms/${currentRoom.code}/${action}`, input);
    }
    const { room, key } = result;
    const savedKey = key ?? (action === 'recover' ? String(data.get('key')).trim() : null);
    if (savedKey) rememberKey(room.you.id, savedKey);
    if (version !== routeVersion) return;
    if (dialog.open) dialog.close();
    if (['create', 'join', 'recover'].includes(action)) go('/room/' + room.code, { room });
    else renderRoom(room);
  } catch (error) {
    if (version === routeVersion) {
      errorRegion.textContent = error.message;
      errorRegion.hidden = false;
    }
  } finally {
    submit.disabled = false;
    mutationPending = false;
  }
});

setInterval(async () => {
  updateCountdown();
  if ((!currentRoom && !currentGames) || refreshing || mutationPending || dialog.open || document.hidden) return;
  const version = routeVersion;
  const roomBefore = currentRoom;
  const gamesBefore = currentGames;
  refreshing = true;
  try {
    if (roomBefore) {
      const { room } = await api('/rooms/' + roomBefore.code);
      if (version === routeVersion && roomBefore === currentRoom && !mutationPending && !dialog.open && JSON.stringify(room) !== JSON.stringify(roomBefore)) {
        renderRoom(room);
      }
    } else {
      const { rooms } = await api('/rooms');
      if (version === routeVersion && gamesBefore === currentGames && !mutationPending && !dialog.open && JSON.stringify(rooms) !== JSON.stringify(gamesBefore)) {
        renderGames(rooms);
      }
    }
  } catch (error) {
    if (roomBefore && version === routeVersion && (error.status === 403 || error.status === 404)) route();
  } finally {
    refreshing = false;
  }
}, 3500);

window.addEventListener('popstate', route);
route();
