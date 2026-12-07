// 連帯責任タイマー 試作版
//
// 画面の流れ（チームで決めたもの）
//   グループ一覧 →（右下の＋で作成 / 招待キーで参加）→ グループの募集画面
//   → 参加する人が「準備OK」→ スタート → 集中画面 → 結果画面 →「もう一回」か「一覧へ」
//   集中中にだれか1人でも画面を離れたら、全員に警告が出てタイマーがリセットされる。
//
// Firestore に保存するもの（残り時間は保存せず、各スマホが開始時刻から計算する）
//   users/{uid}                      自分の名前と、入っているグループの一覧
//   groups/{招待キー}                 グループの設定・いまの状態・合計勉強時間
//   groups/{招待キー}/members/{uid}   メンバーごとの名前・準備OK・離脱状態

import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, signInAnonymously, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import {
  getFirestore, doc, collection, getDoc, setDoc, updateDoc, deleteDoc,
  onSnapshot, runTransaction, serverTimestamp, arrayUnion, arrayRemove,
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

// URL に ?u=b のように付けると別ユーザーとして動く（1台のPCで2人分を試すため）
const params = new URLSearchParams(location.search);
const testUser = params.get('u');
const app = testUser ? initializeApp(firebaseConfig, `test-${testUser}`) : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const COUNTDOWN_MS = 3000;
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRESETS = [25, 30, 60];
const GRACES = [0, 3, 5, 10];

const state = {
  uid: null,
  profile: undefined,     // undefined = 読み込み中, null = まだ名前がない
  groups: new Map(),      // 入っているグループ（一覧用）
  groupId: null,          // いま開いているグループ
  members: [],
  offset: 0,              // サーバー時刻 - このスマホの時刻（ミリ秒）
  sheet: null,            // 右下の＋で開くメニュー: 'menu' | 'create' | 'join'
  hidden: null,           // 集中中に画面を離れた時刻 { at, round, groupId }
  triggeredRound: null,   // 同じラウンドで何度もリセットを書き込まないため
  finishingRound: null,
  shownViolation: null,
  wakeLock: null,
  wakeLockPending: false,
  wakeLockFailed: false,
  error: '',
  busy: false,
};
const groupListeners = new Map();
let membersListener = null;
let lastView = '';

// ---------- 小さな道具 ----------

class UserError extends Error {}

const escapeHtml = s => String(s ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const withHonorific = name => (/(さん|くん|ちゃん|様)$/.test(name) ? name : `${name}さん`);
const serverNow = () => Date.now() + state.offset;
const userRef = uid => doc(db, 'users', uid);
const groupRef = id => doc(db, 'groups', id);
const memberRef = (id, uid) => doc(db, 'groups', id, 'members', uid);
const currentGroup = () => (state.groupId ? state.groups.get(state.groupId) : null);
const me = () => state.members.find(m => m.uid === state.uid);
const isReady = (m, group = currentGroup()) => !!group && m.readyRound === group.round;
const isParticipant = (group = currentGroup()) => !!group && group.participants.includes(state.uid);

function formatTotal(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h}時間${m ? `${m}分` : ''}` : `${m}分`;
}

function times(group) {
  const start = group.startedAt.toMillis() + COUNTDOWN_MS;
  return { start, end: start + group.durationMin * 60_000 };
}

// 'lobby' 募集中 / 'countdown' 開始直前 / 'running' 集中中 / 'done' 終わった
function stageOf(group) {
  if (!group) return 'none';
  if (group.phase === 'lobby' || !group.startedAt) return 'lobby';
  if (group.phase === 'done') return 'done';
  const { start, end } = times(group);
  const now = serverNow();
  if (now < start) return 'countdown';
  if (now < end) return 'running';
  return 'done';
}

// 自分が参加している集中が進行中か（カウントダウン中も含む）
function focusActive() {
  const group = currentGroup();
  const stage = stageOf(group);
  return isParticipant(group) && group.phase === 'focus' && (stage === 'countdown' || stage === 'running');
}

function settingsSummary(group) {
  return [
    `${group.durationMin}分`,
    `タイマー表示: ${group.showTimer ? 'あり' : 'なし'}`,
    `猶予: ${group.graceSec}秒`,
    `離脱したら: ${group.resetMode === 'restart' ? '最初から再スタート' : '準備OK画面に戻る'}`,
  ].join(' / ');
}

let bannerTimer;
function showBanner(text, kind = 'warn') {
  const banner = document.getElementById('banner');
  banner.textContent = text;
  banner.className = `banner ${kind === 'info' ? 'info' : ''}`;
  banner.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { banner.hidden = true; }, 6000);
}

// ---------- 画面の切り替え（URLの # で今どの画面かを持つ） ----------

function openGroup(id) {
  location.hash = id ? `#g=${id}` : '';
}

function applyHash() {
  const id = new URLSearchParams(location.hash.slice(1)).get('g');
  const next = id && state.profile?.groupIds.includes(id) ? id : null;
  // 集中中は、アプリの中でも一覧に戻れない
  if (state.groupId && next !== state.groupId && focusActive()) {
    location.hash = `#g=${state.groupId}`;
    showBanner('集中中はグループから出られません');
    return;
  }
  if (next === state.groupId) return;
  state.groupId = next;
  state.members = [];
  state.shownViolation = undefined; // 開いた時点で残っている古い記録は表示しない
  state.sheet = null;
  state.error = '';
  membersListener?.();
  membersListener = null;
  if (next) {
    membersListener = onSnapshot(collection(db, 'groups', next, 'members'), snap => {
      state.members = snap.docs
        .map(d => ({ uid: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))
        .sort((a, b) => (a.joinedAt?.toMillis() ?? 0) - (b.joinedAt?.toMillis() ?? 0));
      render();
    }, onListenError);
  }
  render();
}
window.addEventListener('hashchange', applyHash);

// ---------- プロフィールとグループ一覧 ----------

function listenProfile() {
  onSnapshot(userRef(state.uid), snap => {
    state.profile = snap.exists() ? { groupIds: [], ...snap.data() } : null;
    syncGroupListeners();
    applyHash();
    render();
  }, onListenError);
}

function syncGroupListeners() {
  const wanted = new Set(state.profile?.groupIds ?? []);
  for (const [id, unsubscribe] of groupListeners) {
    if (!wanted.has(id)) {
      unsubscribe();
      groupListeners.delete(id);
      state.groups.delete(id);
    }
  }
  for (const id of wanted) {
    if (groupListeners.has(id)) continue;
    groupListeners.set(id, onSnapshot(groupRef(id), snap => {
      if (!snap.exists()) {
        state.groups.delete(id);
      } else {
        state.groups.set(id, { id, ...snap.data({ serverTimestamps: 'estimate' }) });
        if (id === state.groupId) {
          noticeViolation();
          syncWakeLock();
        }
      }
      render();
    }, onListenError));
  }
}

// サーバーの時計とこのスマホの時計のずれを測る（全員のタイマーを同じ時刻に合わせるため）
async function measureOffset() {
  const ref = userRef(state.uid);
  const before = Date.now();
  await updateDoc(ref, { ping: serverTimestamp() });
  const after = Date.now();
  const ping = (await getDoc(ref)).data()?.ping;
  if (ping) state.offset = ping.toMillis() - (before + after) / 2;
}

function randomKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map(b => KEY_ALPHABET[b % KEY_ALPHABET.length]).join('');
}

async function createGroup(name) {
  for (let i = 0; i < 5; i++) {
    const id = randomKey();
    if ((await getDoc(groupRef(id))).exists()) continue;
    await setDoc(groupRef(id), {
      name,
      ownerUid: state.uid,
      createdAt: serverTimestamp(),
      phase: 'lobby',
      round: 0,
      durationMin: 25,
      graceSec: 0,
      resetMode: 'restart',
      showTimer: true,
      startedAt: null,
      participants: [],
      lastViolation: null,
      totalMinutes: 0,
      sessionCount: 0,
      lastResult: null,
    });
    await joinGroup(id);
    return;
  }
  throw new UserError('グループを作れませんでした。もう一度試してください。');
}

async function joinGroup(id) {
  if (!(await getDoc(groupRef(id))).exists()) throw new UserError('その招待キーのグループが見つかりません。');
  const mine = await getDoc(memberRef(id, state.uid));
  if (!mine.exists()) {
    await setDoc(memberRef(id, state.uid), {
      name: state.profile.name, joinedAt: serverTimestamp(), readyRound: -1, awayRound: -1, awaySince: null,
    });
  }
  await updateDoc(userRef(state.uid), { groupIds: arrayUnion(id) });
  state.sheet = null;
  openGroup(id);
}

async function leaveGroup() {
  const id = state.groupId;
  if (focusActive()) throw new UserError('集中中はグループから出られません。');
  // 先に画面を閉じて、メンバー一覧の読み取りを止めてから抜ける
  openGroup(null);
  applyHash();
  await updateDoc(userRef(state.uid), { groupIds: arrayRemove(id) });
  await deleteDoc(memberRef(id, state.uid));
}

function onListenError(error) {
  console.error(error);
  state.error = `通信エラー（${error.code || error.message}）`;
  render();
}

// ---------- 離脱検知と連帯責任リセット ----------

document.addEventListener('visibilitychange', () => {
  const group = currentGroup();
  if (document.hidden) {
    // 画面を離れた。すぐに「離脱中」を書き込み、ほかのメンバーに知らせる
    if (focusActive()) {
      state.hidden = { at: Date.now(), round: group.round, groupId: group.id };
      updateDoc(memberRef(group.id, state.uid), { awayRound: group.round, awaySince: serverTimestamp() })
        .catch(console.error);
    }
    return;
  }
  // 戻ってきた
  state.wakeLockFailed = false;
  syncWakeLock();
  const away = state.hidden;
  state.hidden = null;
  if (away && group?.id === away.groupId && group.phase === 'focus' && group.round === away.round) {
    if (Date.now() - away.at > group.graceSec * 1000) {
      triggerReset(group.id, away.round, state.uid, state.profile.name);
    } else {
      // 猶予の時間内に戻ったのでセーフ
      updateDoc(memberRef(group.id, state.uid), { awaySince: null }).catch(console.error);
    }
  }
  render();
});

// ほかの参加者が猶予を超えて離れていないか、画面を開いている参加者全員で見張る
function checkViolations() {
  const group = currentGroup();
  if (!focusActive() || state.triggeredRound === group.round) return;
  for (const m of state.members) {
    if (m.uid === state.uid || !group.participants.includes(m.uid)) continue;
    if (m.awayRound !== group.round || !m.awaySince) continue;
    if (serverNow() - m.awaySince.toMillis() > group.graceSec * 1000) {
      triggerReset(group.id, group.round, m.uid, m.name);
      return;
    }
  }
}

// リセットを書き込む。何人かが同時に書いても1回だけになるようトランザクションを使う
async function triggerReset(groupId, round, uid, name) {
  if (state.triggeredRound === round) return;
  state.triggeredRound = round;
  try {
    await runTransaction(db, async tx => {
      const ref = groupRef(groupId);
      const group = (await tx.get(ref)).data();
      if (!group || group.phase !== 'focus' || group.round !== round) return;
      const update = { round: round + 1, lastViolation: { uid, name: name || 'だれか', round } };
      if (group.resetMode === 'restart') update.startedAt = serverTimestamp();
      else update.phase = 'lobby';
      tx.update(ref, update);
    });
  } catch (error) {
    console.error(error);
    state.triggeredRound = null;
  }
}

function noticeViolation() {
  const group = currentGroup();
  const v = group?.lastViolation;
  if (group && state.shownViolation === undefined) {
    state.shownViolation = v?.round ?? null;
    return;
  }
  if (!v || v.round === state.shownViolation) return;
  state.shownViolation = v.round;
  const who = v.uid === state.uid ? 'あなた' : withHonorific(v.name);
  const next = group.phase === 'focus' ? 'タイマーを最初からやり直します' : '準備OK画面に戻ります';
  showBanner(`⚠ ${who}が画面を離れました。${next}。`);
  navigator.vibrate?.([200, 100, 200]);
}

// 時間になったら完走を記録し、グループの合計勉強時間に足す
async function checkFinish() {
  const group = currentGroup();
  if (!group || group.phase !== 'focus' || !isParticipant(group)) return;
  if (state.finishingRound === group.round || serverNow() < times(group).end + 1000) return;
  const round = group.round;
  state.finishingRound = round;
  try {
    await runTransaction(db, async tx => {
      const ref = groupRef(group.id);
      const latest = (await tx.get(ref)).data();
      if (!latest || latest.phase !== 'focus' || latest.round !== round) return;
      const names = state.members.filter(m => latest.participants.includes(m.uid)).map(m => m.name);
      tx.update(ref, {
        phase: 'done',
        totalMinutes: latest.totalMinutes + latest.durationMin,
        sessionCount: latest.sessionCount + 1,
        lastResult: { round, minutes: latest.durationMin, names },
      });
    });
  } catch (error) {
    console.error(error);
    state.finishingRound = null;
  }
}

// ---------- スリープ防止（Wake Lock） ----------

async function syncWakeLock() {
  const want = focusActive() && !document.hidden;
  if (want && !state.wakeLock && !state.wakeLockPending && !state.wakeLockFailed) {
    if (!('wakeLock' in navigator)) { state.wakeLockFailed = true; return; }
    state.wakeLockPending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => { if (state.wakeLock === lock) state.wakeLock = null; });
      state.wakeLock = lock;
    } catch (error) {
      console.warn('Wake Lock を使えませんでした', error);
      state.wakeLockFailed = true;
    }
    state.wakeLockPending = false;
  } else if (!want && state.wakeLock) {
    const lock = state.wakeLock;
    state.wakeLock = null;
    lock.release().catch(() => {});
  }
}

// ---------- ボタンの動き ----------

const value = id => document.getElementById(id)?.value.trim() ?? '';

const actions = {
  async saveName() {
    const name = value('name').slice(0, 20);
    if (!name) throw new UserError('名前を入れてください。');
    const isNew = !state.profile;
    if (!isNew) {
      await updateDoc(userRef(state.uid), { name });
      await Promise.all(state.profile.groupIds.map(id => updateDoc(memberRef(id, state.uid), { name }).catch(() => {})));
    } else {
      await setDoc(userRef(state.uid), { name, groupIds: [], ping: null });
      await measureOffset();
    }
    // 招待リンクから来た人は、名前を決めたらそのまま参加の画面へ
    state.sheet = isNew && params.get('join') ? 'join' : null;
  },
  sheet(button) {
    state.sheet = button.dataset.sheet || null;
    state.error = '';
  },
  async create() {
    const name = value('group-name').slice(0, 30);
    if (!name) throw new UserError('グループ名を入れてください。');
    await createGroup(name);
  },
  async join() {
    const key = value('key').toUpperCase();
    if (key.length !== 6) throw new UserError('招待キーは6文字です。');
    await joinGroup(key);
  },
  open(button) {
    openGroup(button.dataset.id);
  },
  back() {
    openGroup(null);
  },
  async ready() {
    const group = currentGroup();
    await updateDoc(memberRef(group.id, state.uid), { readyRound: isReady(me()) ? -1 : group.round });
  },
  async start() {
    const group = currentGroup();
    const participants = state.members.filter(m => isReady(m)).map(m => m.uid);
    if (!participants.includes(state.uid)) throw new UserError('先に「準備OK」を押してください。');
    await updateDoc(groupRef(group.id), {
      phase: 'focus', startedAt: serverTimestamp(), participants, lastViolation: null,
    });
  },
  async again() {
    const group = currentGroup();
    await updateDoc(groupRef(group.id), { phase: 'lobby', round: group.round + 1 });
  },
  async leave() {
    if (!confirm('このグループから抜けますか？')) return;
    await leaveGroup();
  },
  async copy() {
    const url = `${location.origin}${location.pathname}?join=${state.groupId}`;
    await navigator.clipboard.writeText(url);
    showBanner('招待リンクをコピーしました', 'info');
  },
  async preset(button) {
    await updateDoc(groupRef(state.groupId), { durationMin: Number(button.dataset.minutes) });
  },
  async showTimer(button) {
    await updateDoc(groupRef(state.groupId), { showTimer: button.dataset.value === 'true' });
  },
  async setting(input) {
    const key = input.dataset.setting;
    let next = input.value;
    if (key !== 'resetMode') next = Number(next);
    if (key === 'durationMin' && !(Number.isInteger(next) && next >= 1 && next <= 180)) {
      throw new UserError('時間は1〜180分で入れてください。');
    }
    await updateDoc(groupRef(state.groupId), { [key]: next });
  },
};

async function run(action, element) {
  if (state.busy || !actions[action]) return;
  state.busy = true;
  state.error = '';
  try {
    await actions[action](element);
  } catch (error) {
    console.error(error);
    state.error = error instanceof UserError ? error.message : `エラー（${error.code || error.message}）`;
  } finally {
    state.busy = false;
    render();
  }
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (button && !button.disabled) run(button.dataset.action, button);
});
document.addEventListener('change', event => {
  const input = event.target.closest('[data-setting]');
  if (input) run('setting', input);
});
document.addEventListener('submit', event => {
  event.preventDefault();
  const action = event.target.dataset.submit;
  if (action) run(action);
});

// ---------- 画面 ----------

function viewKey() {
  return [state.profile === undefined ? 'loading' : state.profile ? 'ok' : 'new',
    state.groupId, stageOf(currentGroup()), state.sheet].join(':');
}

function render() {
  lastView = viewKey();
  const root = document.getElementById('app');
  // 入力中の欄があれば、書き換えたあとも入力を続けられるように覚えておく
  const active = document.activeElement;
  const keep = active?.id && root.contains(active)
    ? { id: active.id, value: active.value, start: active.selectionStart, end: active.selectionEnd }
    : null;

  let html;
  if (!state.uid || state.profile === undefined) html = `<p class="loading">${escapeHtml(state.error || '接続中…')}</p>`;
  else if (!state.profile) html = nameView();
  else if (!state.groupId) html = homeView();
  else if (!currentGroup()) html = '<p class="loading">読み込み中…</p>';
  else {
    const stage = stageOf(currentGroup());
    html = stage === 'lobby' ? lobbyView()
      : stage === 'done' ? resultView()
      : focusView();
  }
  root.innerHTML = html + debugView();

  if (keep) {
    const input = document.getElementById(keep.id);
    if (input && 'value' in input) {
      input.value = keep.value;
      input.focus();
      try { input.setSelectionRange(keep.start, keep.end); } catch { /* 数字欄などは対象外 */ }
    }
  }
  updateClock();
}

function errorView() {
  return `<p class="error">${escapeHtml(state.error)}</p>`;
}

function nameView() {
  return `
    <section class="card">
      <h1>連帯責任タイマー</h1>
      <p class="hint">友達と同じグループで集中。だれか1人でも画面を離れたら、全員のタイマーがリセットされます。</p>
      <form data-submit="saveName">
        <label for="name">あなたの名前</label>
        <input id="name" maxlength="20" placeholder="例: はる" autocomplete="nickname">
        <button>はじめる</button>
      </form>
      ${errorView()}
    </section>`;
}

function homeView() {
  const groups = state.profile.groupIds.map(id => state.groups.get(id)).filter(Boolean);
  const list = groups.length
    ? groups.map(group => `
        <button class="group-card" data-action="open" data-id="${escapeHtml(group.id)}">
          <span class="group-name">${escapeHtml(group.name)}</span>
          <span class="group-meta">
            合計 ${formatTotal(group.totalMinutes)}・${group.sessionCount}回
            ${group.phase === 'focus' ? '<span class="chip live">集中中</span>' : ''}
          </span>
        </button>`).join('')
    : '<p class="empty">まだグループがありません。<br>右下の＋から作るか、招待キーで参加しましょう。</p>';
  return `
    <header class="topbar">
      <h1>グループ</h1>
      <button class="link" data-action="sheet" data-sheet="name">${escapeHtml(state.profile.name)}</button>
    </header>
    <div class="group-list">${list}</div>
    ${state.sheet ? '' : errorView()}
    <button class="fab" data-action="sheet" data-sheet="menu" aria-label="グループを追加">＋</button>
    ${sheetView()}`;
}

function sheetView() {
  if (!state.sheet) return '';
  const invited = params.get('join') || '';
  const body = {
    menu: `
      <button data-action="sheet" data-sheet="create">グループを作る</button>
      <button class="secondary" data-action="sheet" data-sheet="join">招待キーで参加</button>`,
    create: `
      <form data-submit="create">
        <label for="group-name">グループ名</label>
        <input id="group-name" maxlength="30" placeholder="例: テスト勉強組">
        <button>作る</button>
      </form>`,
    join: `
      <form data-submit="join">
        <label for="key">招待キー（6文字）</label>
        <input id="key" maxlength="6" autocapitalize="characters" autocomplete="off"
               placeholder="例: K7QX2M" value="${escapeHtml(invited)}">
        <button>参加する</button>
      </form>`,
    name: `
      <form data-submit="saveName">
        <label for="name">あなたの名前</label>
        <input id="name" maxlength="20" value="${escapeHtml(state.profile.name)}">
        <button>変更する</button>
      </form>`,
  }[state.sheet];
  return `
    <div class="sheet-backdrop" data-action="sheet"></div>
    <section class="sheet">
      ${body}
      <button class="secondary small" data-action="sheet">閉じる</button>
      ${errorView()}
    </section>`;
}

function groupHeader(group, { canLeave }) {
  return `
    <header class="topbar">
      ${canLeave ? '<button class="link" data-action="back">← 一覧</button>' : '<span></span>'}
      <h1>${escapeHtml(group.name)}</h1>
      <span class="total">合計 ${formatTotal(group.totalMinutes)}</span>
    </header>`;
}

function lobbyView() {
  const group = currentGroup();
  const ready = state.members.filter(m => isReady(m));
  const myReady = me() ? isReady(me()) : false;
  const custom = !PRESETS.includes(group.durationMin);
  return `
    ${groupHeader(group, { canLeave: true })}
    <section class="card">
      <h2>メンバー（準備OK ${ready.length} / ${state.members.length}人）</h2>
      <ul class="members">
        ${state.members.map(m => `
          <li>
            <span>${escapeHtml(m.name)}${m.uid === state.uid ? '（あなた）' : ''}</span>
            <span class="status ${isReady(m) ? 'ok' : ''}">${isReady(m) ? '準備OK' : '—'}</span>
          </li>`).join('')}
      </ul>
      <button data-action="ready" class="${myReady ? 'secondary' : ''}">${myReady ? '準備OKを取り消す' : '今回参加する（準備OK）'}</button>
    </section>

    <section class="card">
      <h2>集中する時間</h2>
      <div class="presets">
        ${PRESETS.map(min => `
          <button class="chip-button ${group.durationMin === min ? 'selected' : ''}" data-action="preset" data-minutes="${min}">${min}分</button>`).join('')}
        <label class="custom ${custom ? 'selected' : ''}">
          <input id="custom-minutes" type="number" inputmode="numeric" min="1" max="180"
                 data-setting="durationMin" value="${custom ? group.durationMin : ''}" placeholder="自由">分
        </label>
      </div>

      <h2>タイマー表示</h2>
      <div class="presets">
        ${[true, false].map(on => `
          <button class="chip-button ${group.showTimer === on ? 'selected' : ''}"
                  data-action="showTimer" data-value="${on}">${on ? 'あり' : 'なし'}</button>`).join('')}
      </div>

      <details class="test-settings">
        <summary>テスト用の設定</summary>
        <div class="settings">
          <div>
            <label for="s-grace">猶予</label>
            <select id="s-grace" data-setting="graceSec">
              ${GRACES.map(g => `<option value="${g}" ${g === group.graceSec ? 'selected' : ''}>${g ? `${g}秒` : 'なし（即アウト）'}</option>`).join('')}
            </select>
          </div>
          <div>
            <label for="s-reset">離脱したら</label>
            <select id="s-reset" data-setting="resetMode">
              <option value="restart" ${group.resetMode === 'restart' ? 'selected' : ''}>最初から再スタート</option>
              <option value="lobby" ${group.resetMode === 'lobby' ? 'selected' : ''}>準備OK画面に戻る</option>
            </select>
          </div>
        </div>
      </details>

      <button data-action="start" ${myReady ? '' : 'disabled'}>
        ${myReady ? `${ready.length}人でスタート` : '準備OKを押すとスタートできます'}
      </button>
      <p class="hint">準備OKを押した人だけで始まります。始まったあとは途中から参加できません。</p>
    </section>

    <section class="card invite">
      <p class="label">招待キー</p>
      <p class="code">${escapeHtml(group.id)}</p>
      <button class="secondary small" data-action="copy">招待リンクをコピー</button>
      <button class="link danger" data-action="leave">このグループを抜ける</button>
    </section>
    ${errorView()}`;
}

function focusView() {
  const group = currentGroup();
  const participant = isParticipant(group);
  const rows = state.members.filter(m => group.participants.includes(m.uid)).map(m => {
    const away = m.awayRound === group.round && m.awaySince;
    return `
      <li>
        <span>${escapeHtml(m.name)}${m.uid === state.uid ? '（あなた）' : ''}</span>
        <span class="status ${away ? 'away' : 'ok'}">${away ? '離脱中！' : '集中中'}</span>
      </li>`;
  }).join('');
  return `
    ${groupHeader(group, { canLeave: !participant })}
    <section class="focus">
      <p class="label" id="phase-label"></p>
      <p class="timer" id="timer"></p>
      ${participant ? '' : '<p class="hint">いま集中中です。終わるまで途中から参加できません。</p>'}
      <div class="card"><ul class="members">${rows}</ul></div>
      <p class="summary">${escapeHtml(settingsSummary(group))}</p>
      <p class="summary" id="wakelock"></p>
      ${errorView()}
    </section>`;
}

function resultView() {
  const group = currentGroup();
  const result = group.phase === 'done' ? group.lastResult : null;
  return `
    ${groupHeader(group, { canLeave: true })}
    <section class="focus">
      <p class="label">おつかれさま！</p>
      <p class="timer">完走！</p>
      <div class="card result">
        ${result ? `
          <p><strong>${result.minutes}分</strong> 集中しました</p>
          <p class="hint">参加: ${result.names.map(escapeHtml).join('、')}</p>` : '<p class="hint">記録しています…</p>'}
        <p>グループの合計 <strong>${formatTotal(group.totalMinutes)}</strong>（${group.sessionCount}回）</p>
      </div>
      <button data-action="again" ${group.phase === 'done' ? '' : 'disabled'}>もう一回（準備OK画面へ）</button>
      <button class="secondary" data-action="back">グループ一覧へ</button>
      ${errorView()}
    </section>`;
}

function debugView() {
  return `<p class="debug">試作版${testUser ? ` / テストユーザー ${escapeHtml(testUser)}` : ''}${state.uid ? ` / id ${escapeHtml(state.uid.slice(0, 6))}` : ''}</p>`;
}

// 毎回画面全体を書き換えず、時計の部分だけ更新する
function updateClock() {
  const group = currentGroup();
  const label = document.getElementById('phase-label');
  const timer = document.getElementById('timer');
  if (!group || !label || !timer || !group.startedAt) return;
  const { start, end } = times(group);
  const now = serverNow();
  const stage = stageOf(group);
  timer.classList.remove('quiet');
  if (stage === 'countdown') {
    label.textContent = 'まもなく開始';
    timer.textContent = String(Math.ceil((start - now) / 1000));
  } else {
    label.textContent = '集中中 — 画面を離れると全員リセット';
    if (group.showTimer) {
      const left = Math.max(0, Math.ceil((end - now) / 1000));
      timer.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    } else {
      timer.textContent = '集中中…';
      timer.classList.add('quiet');
    }
  }
  const wake = document.getElementById('wakelock');
  if (wake) {
    wake.textContent = !isParticipant(group) ? ''
      : state.wakeLock ? 'スリープ防止: ON'
      : state.wakeLockFailed ? 'スリープ防止: このブラウザでは使えません'
      : 'スリープ防止: 準備中';
  }
}

setInterval(() => {
  if (viewKey() !== lastView) render();
  else updateClock();
  checkViolations();
  checkFinish();
  syncWakeLock();
}, 250);

// ---------- 起動 ----------

onAuthStateChanged(auth, async user => {
  if (!user) {
    try {
      await signInAnonymously(auth);
    } catch (error) {
      console.error(error);
      state.error = `ログインできませんでした（${error.code}）`;
      render();
    }
    return;
  }
  state.uid = user.uid;
  listenProfile();
  if ((await getDoc(userRef(state.uid))).exists()) {
    measureOffset().catch(console.warn);
    // 招待リンクから来たら、参加の画面を開いておく
    if (params.get('join')) state.sheet = 'join';
  }
  render();
});
