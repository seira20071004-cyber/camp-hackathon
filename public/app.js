const main = document.querySelector('#main');
const notice = document.querySelector('#notice');
const homeButton = document.querySelector('#home-button');
const native = window.CampFocusAndroid;
const themeOptions = [
  ['night', '星空'], ['woods', '森'], ['ocean', '海'],
  ['dawn', '夕暮れ'], ['violet', '薄明'], ['sand', '砂丘'],
];

let savedRooms = JSON.parse(localStorage.getItem('camp-focus-rooms') || '{}');
let displayName = localStorage.getItem('camp-focus-name') || '';
let activeCode = localStorage.getItem('camp-focus-active');
let room = null;
let modal = '';
let draftMinutes = null;
let draftTheme = null;
let clockOffset = 0;
let lastRoom = '';
let busy = false;
let revision = 0;
let lastNativeEnd = null;

function escapeText(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function say(message = '') {
  notice.textContent = message;
  notice.hidden = !message;
}

function saveLocal() {
  localStorage.setItem('camp-focus-rooms', JSON.stringify(savedRooms));
  localStorage.setItem('camp-focus-name', displayName);
  if (activeCode) localStorage.setItem('camp-focus-active', activeCode);
  else localStorage.removeItem('camp-focus-active');
}

async function api(path, body, key) {
  const started = Date.now();
  const response = await fetch('/api/rooms' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(key ? { Authorization: 'Bearer ' + key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data);
    error.status = response.status;
    throw error;
  }
  const sample = data.room || data;
  if (sample.serverNow) {
    Object.defineProperty(sample, 'clockOffset', { value: sample.serverNow - (started + Date.now()) / 2 });
  }
  return data;
}

function now() {
  return Date.now() + clockOffset;
}

function adopt(next) {
  clockOffset = next.clockOffset;
  room = next;
  savedRooms[room.code].name = room.name;
  const signature = JSON.stringify({ ...next, serverNow: undefined });
  if (signature !== lastRoom) {
    lastRoom = signature;
    if (room.phase !== 'configuring') {
      draftMinutes = null;
      draftTheme = null;
    }
    render();
  }
  updateClock();
}

async function poll() {
  if (busy || !activeCode || !savedRooms[activeCode]) return;
  const version = revision;
  const code = activeCode;
  try {
    const next = await api('/' + code, undefined, savedRooms[code].key);
    if (version !== revision || busy || code !== activeCode) return;
    adopt(next);
    if (notice.dataset.offline) {
      delete notice.dataset.offline;
      say();
    }
  } catch (error) {
    if (version !== revision || busy || code !== activeCode) return;
    if (error.status === 403 || error.status === 404) {
      delete savedRooms[code];
      showHome();
      say(error.message);
      return;
    }
    notice.dataset.offline = 'true';
    say('ルームに接続できません。再接続しています。');
  }
}

function showHome() {
  activeCode = null;
  room = null;
  lastRoom = '';
  modal = '';
  revision++;
  saveLocal();
  render();
}

function openRoom(code) {
  activeCode = code;
  room = null;
  lastRoom = '';
  modal = '';
  revision++;
  saveLocal();
  render();
  void poll();
}

function renderHome() {
  const entries = Object.entries(savedRooms).map(([code, entry]) => `
    <button type="button" class="room-entry" data-room="${code}">
      <span>${escapeText(entry.name)}</span><span class="muted">${code} ›</span>
    </button>`).join('');
  return `
    <span class="eyebrow">ホーム</span>
    <h1>集中ルーム</h1>
    ${entries ? '<div class="stack">' + entries + '</div>' : '<p class="muted">ルームを作成するか、友達の招待コードで参加できます。</p>'}
    <button class="primary full spaced" type="button" data-action="options">＋ ルームを追加</button>
    ${renderModal()}`;
}

function renderModal() {
  if (!modal) return '';
  const name = '<label>表示名<input name="displayName" maxlength="20" required autocomplete="nickname" value="' +
    escapeText(displayName) + '"></label>';
  const title = { options: 'ルームを追加', create: 'ルーム作成', join: 'ルーム参加' }[modal];
  const content = modal === 'options'
    ? '<div class="stack"><button class="primary" data-action="create">ルームを作成</button><button data-action="join">招待コードで参加</button></div>'
    : `<form id="entry-form">
        ${name}
        ${modal === 'create'
          ? '<label>ルーム名<input name="roomName" maxlength="32" required></label>'
          : '<label>招待コード<input name="code" minlength="6" maxlength="6" required autocapitalize="characters" autocomplete="off" spellcheck="false"></label>'}
        <p class="hint form-error" role="alert" hidden></p>
        <button class="primary" type="submit">${modal === 'create' ? '作成する' : '参加する'}</button>
      </form>`;
  return `<div class="modal"><section class="card" role="dialog" aria-modal="true" aria-labelledby="modal-title">
    <div class="row"><h2 id="modal-title">${title}</h2><button class="quiet" aria-label="閉じる" data-action="close">×</button></div>
    ${content}
  </section></div>`;
}

function renderLobby() {
  const people = room.members.filter(person => person.status === 'waiting');
  const me = people.find(person => person.id === room.me.id);
  const isHost = room.host === room.me.id;
  const everyoneReady = people.length > 0 && people.every(person => person.ready);
  const available = room.phase === 'waiting';
  return `
    <span class="eyebrow">募集中</span><h1>${escapeText(room.name)}</h1>
    <div class="code row"><div><small>招待コード</small><strong>${room.code}</strong></div>
      <button class="quiet" data-action="copy">コピー</button>
    </div>
    <section class="spaced" aria-label="参加者">
      <h2>参加者 <span class="muted">${people.length}人</span></h2>
      <div class="stack">${people.map(person => `
        <div class="member">
          <span class="member-name">${escapeText(person.name)}${person.id === room.me.id ? '（自分）' : ''}</span>
          <span class="status ${person.ready ? 'ready' : ''}">${person.ready ? '✓ 準備OK' : '準備中'}</span>
        </div>`).join('')}</div>
    </section>
    ${available ? `<div class="actions spaced">
      <button class="${me?.ready ? '' : 'primary'}" data-action="ready">${me?.ready ? '準備を取り消す' : '準備OK'}</button>
      ${isHost ? `<button class="primary" data-action="configure" ${everyoneReady ? '' : 'disabled'}>開始する</button>` : ''}
    </div>
    <p class="hint">${everyoneReady ? '全員の準備ができました。' : '全員の準備ができると、ホストが開始できます。'}</p>`
      : '<p class="hint">進行中のセットが終わると、準備できるようになります。</p>'}
    <button class="quiet spaced" data-action="leave">ルームを退出</button>`;
}

function renderSetup() {
  if (room.host !== room.me.id) {
    return `<section class="finished card"><span class="eyebrow">開始までお待ちください</span><h1>ホストが設定中</h1></section>`;
  }
  const minutes = draftMinutes ?? room.minutes;
  const theme = draftTheme ?? room.theme;
  return `
    <span class="eyebrow">設定中</span><h1>集中時間を設定</h1>
    <form id="setup-form" class="card">
      <label>時間（分）<input id="minutes" type="number" inputmode="numeric" min="1" max="120" required value="${escapeText(minutes)}"></label>
      <div class="presets">${[15, 25, 45].map(value => `<button type="button" data-minutes="${value}">${value}分</button>`).join('')}</div>
      <fieldset><legend>背景</legend><div class="themes">
        ${themeOptions.map(([value, label]) => `<button type="button" class="theme-chip" data-theme="${value}" aria-pressed="${value === theme}">${label}</button>`).join('')}
      </div></fieldset>
      <div class="actions"><button type="button" data-action="cancel">募集へ戻る</button><button class="primary" type="submit">設定して開始</button></div>
      ${native ? '<p class="hint">開始時に表示されるAndroidの画面固定を確認してください。</p>' : ''}
    </form>`;
}

function renderFocus() {
  return `<section class="focus" data-theme="${room.theme}">
    <span class="eyebrow">${escapeText(room.name)}</span>
    <div id="clock" class="clock" role="timer" aria-label="残り時間">--:--</div>
    <p class="hint" id="clock-status"></p>
    ${native ? '<button id="pin-again" hidden data-action="pin">画面を固定する</button>' : '<p class="hint">この画面ではタイマー終了まで画面移動を制限します。</p>'}
  </section>`;
}

function renderComplete() {
  return `<section class="finished" data-theme="${room.theme}">
    <span class="eyebrow">${escapeText(room.name)}</span><h1>完了しました</h1>
    <p class="muted">次のセットに参加できます。</p>
    <div class="actions"><button data-action="park">ホームへ</button>
      <button class="primary" data-action="continue">続ける</button></div>
  </section>`;
}

function focusing() {
  return room?.me.status === 'focusing' && now() < room.endsAt;
}

function render() {
  const locked = focusing();
  document.body.classList.toggle('focus-mode', locked);
  homeButton.hidden = !room || locked || room.me.status === 'complete' || room.phase === 'configuring';
  if (!activeCode) main.innerHTML = renderHome();
  else if (!room) main.innerHTML = '<p class="muted">ルームに接続中…</p>';
  else if (locked) main.innerHTML = renderFocus();
  else if (room.me.status === 'complete' || room.me.status === 'focusing') main.innerHTML = renderComplete();
  else if (room.me.status === 'idle') main.innerHTML = `<h1>${escapeText(room.name)}</h1>
    <div class="stack"><button class="primary" data-action="return">募集に戻る</button>
    <button class="quiet" data-action="leave">ルームを退出</button></div>`;
  else if (room.phase === 'configuring') main.innerHTML = renderSetup();
  else main.innerHTML = renderLobby();
}

function updateClock() {
  if (!focusing()) {
    if (lastNativeEnd !== null) {
      lastNativeEnd = null;
      native?.finishFocus();
    }
    if (document.querySelector('#clock')) render();
    return;
  }
  const clock = document.querySelector('#clock');
  if (!clock) return;
  if (native && lastNativeEnd !== room.endsAt) {
    lastNativeEnd = room.endsAt;
    native.startFocus(Math.max(0, Math.round(room.endsAt - now())));
  }
  const untilStart = room.startsAt - now();
  const seconds = Math.max(0, Math.ceil((room.endsAt - Math.max(now(), room.startsAt)) / 1000));
  const value = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  if (clock.textContent !== value) clock.textContent = value;
  const status = document.querySelector('#clock-status');
  const message = untilStart > 0 ? 'まもなく開始' : '集中中';
  if (status.textContent !== message) status.textContent = message;
  const pinAgain = document.querySelector('#pin-again');
  if (pinAgain) pinAgain.hidden = untilStart > 0 || native.isPinned();
}

async function run(operation) {
  if (busy) return;
  busy = true;
  revision++;
  say();
  try {
    await operation();
  } catch (error) {
    const formError = document.querySelector('.form-error');
    if (formError) {
      formError.textContent = error.message;
      formError.hidden = false;
    } else {
      say(error.message);
    }
  } finally {
    busy = false;
  }
}

async function roomAction(action, payload = {}) {
  await run(async () => {
    const next = await api('/' + activeCode + '/' + action, payload, savedRooms[activeCode].key);
    if (action === 'leave') {
      delete savedRooms[activeCode];
      showHome();
      return;
    }
    if (action === 'park') {
      showHome();
      return;
    }
    adopt(next);
  });
}

document.addEventListener('click', async event => {
  const button = event.target.closest('button');
  if (!button) return;
  const { action, room: targetRoom, minutes, theme } = button.dataset;
  if (button === homeButton && !focusing()) {
    await roomAction('park');
  } else if (targetRoom && !busy) {
    openRoom(targetRoom);
  } else if (['options', 'create', 'join', 'close'].includes(action) && !busy) {
    modal = action === 'close' ? '' : action;
    render();
    (main.querySelector('.modal input') || main.querySelector('.modal button'))?.focus();
  } else if (action === 'copy') {
    try {
      if (native) native.copyInvite(room.code);
      else await navigator.clipboard.writeText(room.code);
      say('招待コードをコピーしました。');
    } catch {
      say('招待コードを長押ししてコピーしてください。');
    }
  } else if (action === 'pin' && focusing()) {
    native?.pinAgain();
  } else if (action === 'ready') {
    const me = room.members.find(person => person.id === room.me.id);
    await roomAction('ready', { ready: !me.ready });
  } else if (['configure', 'cancel', 'continue', 'park', 'return', 'leave'].includes(action)) {
    await roomAction(action);
  } else if (minutes) {
    const field = document.querySelector('#minutes');
    field.value = minutes;
    draftMinutes = minutes;
  } else if (theme && button.classList.contains('theme-chip')) {
    draftTheme = theme;
    for (const choice of document.querySelectorAll('.theme-chip')) {
      choice.setAttribute('aria-pressed', String(choice === button));
    }
  }
});

document.addEventListener('input', event => {
  if (event.target.id === 'minutes') draftMinutes = event.target.value;
});

document.addEventListener('submit', event => {
  event.preventDefault();
  if (event.target.id === 'entry-form') {
    const values = Object.fromEntries(new FormData(event.target));
    const code = (values.code || '').trim().toUpperCase();
    if (modal === 'join' && savedRooms[code]) {
      openRoom(code);
      return;
    }
    void run(async () => {
      const result = await api(modal === 'join' ? '/' + encodeURIComponent(code) + '/join' : '', values);
      const joined = result.room;
      savedRooms[joined.code] = { key: result.key, name: joined.name };
      displayName = values.displayName.trim();
      activeCode = joined.code;
      modal = '';
      saveLocal();
      adopt(joined);
    });
  } else if (event.target.id === 'setup-form') {
    void roomAction('start', {
      minutes: Number(document.querySelector('#minutes').value),
      theme: draftTheme ?? room.theme,
    });
  }
});

window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && modal && !busy) {
    modal = '';
    render();
  }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    updateClock();
    void poll();
  }
});

if (!savedRooms[activeCode]) activeCode = null;
render();
void poll();
setInterval(() => void poll(), 1000);
setInterval(updateClock, 200);
