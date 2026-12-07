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
import { getAuth, signInAnonymously, onAuthStateChanged, connectAuthEmulator } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import {
  getFirestore, doc, collection, getDoc, setDoc, updateDoc, deleteDoc,
  onSnapshot, runTransaction, serverTimestamp, arrayUnion, arrayRemove, connectFirestoreEmulator,
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';

// URL に ?u=b のように付けると別ユーザーとして動く（1台のPCで2人分を試すため）
const params = new URLSearchParams(location.search);
const testUser = params.get('u');
const app = testUser ? initializeApp(firebaseConfig, `test-${testUser}`) : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

// PCで ?emu=1 を付けると、本物のデータに触らずエミュレーターで試せる
if (location.hostname === 'localhost' && params.has('emu')) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
}

const COUNTDOWN_MS = 3000;
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRESETS = [25, 30, 60];
const GRACES = [0, 3, 5, 10];
const HEARTBEAT_MS = 20_000;          // 集中中に「見ています」を書き込む間隔
const LOST_MS = 45_000;               // これだけ「見ています」が途切れたら離脱とみなす（1回届かなくてもセーフ）
const GRACE_MARGIN_MS = 1000;         // 通信の遅れで、猶予内に戻った人をアウトにしないための余裕
const WAIT_LIMIT_MS = 5 * 60_000;     // 離脱した人がこれより後に戻ったら、再スタートせず募集画面に戻す
const OUTSIDER_DELAY_MS = 8000;       // 参加者がだれもいないとき、ほかのメンバーが片付けるまでの時間

const state = {
  uid: null,
  profile: undefined,     // undefined = 読み込み中, null = まだ名前がない
  groups: new Map(),      // 入っているグループ（一覧用）
  groupId: null,          // いま開いているグループ
  members: [],
  offset: 0,              // サーバー時刻 - このスマホの時刻（ミリ秒）
  sheet: null,            // 右下の＋で開くメニュー: 'menu' | 'create' | 'join'
  hidden: null,           // 集中中に画面を離れた記録 { at, backAt, round, groupId }
  judging: false,         // 離脱・完走の判定を書き込んでいる最中か
  nextJudgeAt: 0,
  lastBeat: 0,
  clockReady: false,      // サーバーとの時計合わせが終わったか
  shownViolation: null,
  pendingBanner: null,    // 画面を離れている間に出すはずだった警告
  testOpen: false,        // 「テスト用の設定」を開いているか
  wakeLock: null,
  wakeLockPending: false,
  wakeLockFailed: false,
  error: '',
  busy: null,             // 通信中の操作（なければ null）
};
const groupListeners = new Map();
let membersListener = null;
let lastView = '';
let lastHtml = '';
let composing = false;    // 日本語の変換中か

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

// 'lobby' 募集中 / 'countdown' 開始直前 / 'running' 集中中 / 'waiting' 離脱した人を待っている / 'done' 終わった
function stageOf(group) {
  if (!group) return 'none';
  if (group.phase === 'lobby' || !group.startedAt) return 'lobby';
  if (group.phase === 'waiting' || group.phase === 'done') return group.phase;
  const { start, end } = times(group);
  const now = serverNow();
  if (now < start) return 'countdown';
  if (now < end) return 'running';
  return 'done';
}

const ONGOING = ['countdown', 'running', 'waiting'];

// 自分が参加しているセットが進行中か（カウントダウン中と、離脱した人を待っている間も含む）
function sessionActive() {
  const group = currentGroup();
  return isParticipant(group) && ONGOING.includes(stageOf(group));
}

// いま集中しているか（待っている間は含まない）
const focusActive = () => sessionActive() && currentGroup().phase === 'focus';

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
  if (document.hidden) {
    // 見ていない間に消えてしまわないよう、戻ってきたときに出す
    state.pendingBanner = [text, kind];
    return;
  }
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
  if (state.groupId && next !== state.groupId && sessionActive()) {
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

// 準備OKを押したまま一覧や別のグループを見ていても、始まったらその画面に移る
function openOngoingSession() {
  if (sessionActive()) return;
  for (const group of state.groups.values()) {
    if (group.id !== state.groupId && isParticipant(group) && ONGOING.includes(stageOf(group))) {
      openGroup(group.id);
      return;
    }
  }
}

// 参加し終わった招待リンクの ?join=... をURLから消す（再読み込みで参加画面が出ないように）
function clearInvite() {
  if (!params.has('join')) return;
  params.delete('join');
  const query = params.toString();
  history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
}

function openInvite() {
  const invited = (params.get('join') || '').toUpperCase();
  if (!invited) return;
  if (state.profile.groupIds.includes(invited)) {
    clearInvite();
    openGroup(invited);
  } else {
    state.sheet = 'join';
  }
}

// ---------- プロフィールとグループ一覧 ----------

function listenProfile() {
  onSnapshot(userRef(state.uid), snap => {
    state.profile = snap.exists() ? { groupIds: [], ...snap.data() } : null;
    syncGroupListeners();
    applyHash();
    if (state.profile && !clockStarted) {
      clockStarted = true;
      syncClock();
      openInvite();
    }
    render();
  }, onListenError);
}
let clockStarted = false;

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
        if (state.clockReady) openOngoingSession();
      }
      render();
    }, onListenError));
  }
}

// サーバーにある最新の内容を読む。getDoc や getDocFromServer は、見張っている文書だと
// 書き込み直後に手元の仮の内容（時刻が空）を返すことがあるので、トランザクションで読む
function readFresh(ref) {
  return runTransaction(db, async tx => (await tx.get(ref)).data());
}

// サーバーの時計とこのスマホの時計のずれを測る（全員のタイマーを同じ時刻に合わせるため）
async function measureOffset() {
  const ref = userRef(state.uid);
  const before = Date.now();
  await updateDoc(ref, { ping: serverTimestamp() });
  const after = Date.now();
  const ping = (await readFresh(ref))?.ping;
  if (!ping) throw new Error('サーバーの時刻を読めませんでした');
  state.offset = ping.toMillis() - (before + after) / 2;
}

// 時計が合うまでは離脱や完走の判定をしない。失敗したら間をあけてやり直す
async function syncClock() {
  for (let wait = 2000; !state.clockReady; wait = Math.min(wait * 2, 30_000)) {
    try {
      await measureOffset();
      state.clockReady = true;
      openOngoingSession();
    } catch (error) {
      console.warn('時計合わせをやり直します', error);
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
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
      name: state.profile.name, joinedAt: serverTimestamp(), readyRound: -1, awayRound: -1, awaySince: null, lastSeen: null,
    });
  }
  await updateDoc(userRef(state.uid), { groupIds: arrayUnion(id) });
  state.sheet = null;
  clearInvite();
  openGroup(id);
}

async function leaveGroup() {
  const id = state.groupId;
  if (sessionActive()) throw new UserError('集中中はグループから出られません。');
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
//
// 離脱は2つの方法で見つける。
//   1. 画面を離れた瞬間に、本人のスマホが「離脱中」を書き込む（すぐ伝わる）
//   2. 集中中は全員が20秒ごとに「見ています」を書き込み、45秒途切れたら離脱とみなす
//      （アプリを強制終了したときや、1の書き込みが届かなかったときのため）

const hiddenKey = `rentai:${testUser || 'main'}:hidden`;

// 離れた記録はスマホにも残す。裏にいる間にページが読み込み直されても、戻ったときに判定できる
function saveHidden(record) {
  state.hidden = record;
  try {
    if (record) localStorage.setItem(hiddenKey, JSON.stringify(record));
    else localStorage.removeItem(hiddenKey);
  } catch { /* 保存できなくても動く */ }
}

function restoreHidden() {
  try {
    const record = JSON.parse(localStorage.getItem(hiddenKey));
    if (record) state.hidden = { ...record, backAt: document.hidden ? null : Date.now() };
  } catch { /* 記録がなければ何もしない */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (sessionActive()) {
      const group = currentGroup();
      // まだ判定が終わっていない前の離脱があれば、そちらを残す
      if (!(state.hidden?.groupId === group.id && state.hidden.round === group.round)) {
        saveHidden({ at: Date.now(), backAt: null, round: group.round, groupId: group.id });
      }
      updateDoc(memberRef(group.id, state.uid), { awayRound: group.round, awaySince: serverTimestamp() })
        .catch(console.error);
    }
    return;
  }
  if (state.hidden) state.hidden.backAt ??= Date.now();
  if (state.pendingBanner) {
    const banner = state.pendingBanner;
    state.pendingBanner = null;
    showBanner(...banner);
  }
  state.wakeLockFailed = false;
  syncWakeLock();
  render();
});

// 戻ってきた自分がアウトなら true。セーフなら「離脱中」を消す
function iWasAway(group) {
  const away = state.hidden;
  if (!away || away.groupId !== group.id) return false;
  if (group.phase === 'focus' && group.round === away.round) {
    const end = times(group).end - state.offset;
    if (Math.min(away.backAt ?? Date.now(), end) - away.at > group.graceSec * 1000) return true;
  }
  saveHidden(null);
  if (group.round === away.round) {
    updateDoc(memberRef(group.id, state.uid), { awaySince: null }).catch(console.error);
  }
  return false;
}

// 参加者の中から、離脱した人を1人探す。終了時刻を過ぎていたら、終了時刻の時点で判定する
function findViolator(group, members) {
  const { start, end } = times(group);
  const until = Math.min(serverNow(), end);
  const grace = group.graceSec ? group.graceSec * 1000 + GRACE_MARGIN_MS : 0;
  for (const uid of group.participants) {
    const m = members.find(member => member.uid === uid);
    if (!m) return { uid, name: 'だれか', reason: 'lost', gone: true }; // グループを抜けた
    const away = uid !== state.uid && m.awayRound === group.round && m.awaySince;
    if (away && until - m.awaySince.toMillis() > grace) return { uid, name: m.name, reason: 'away' };
    if (until - Math.max(start, m.lastSeen?.toMillis() ?? 0) > LOST_MS) return { uid, name: m.name, reason: 'lost' };
  }
  return null;
}

// 画面を開いている人が見張り、離脱か終了に気づいたら判定する
function patrol() {
  const group = currentGroup();
  if (!group || document.hidden || !state.clockReady || state.judging || Date.now() < state.nextJudgeAt) return;
  const selfAway = iWasAway(group);
  if (group.phase === 'waiting' && group.lastViolation?.uid === state.uid) {
    settle(() => resumeAfterReturn(group));
    return;
  }
  if (group.phase !== 'focus' || !group.startedAt || !state.members.length) return;

  const late = serverNow() - times(group).end;
  if (!isParticipant(group)) {
    if (late > OUTSIDER_DELAY_MS) settle(() => judge(group, false));
    return;
  }
  // 終了時は全員が同時に書き込まないよう、1秒ずつずらす（先頭の人がいなければ次の人が書く）
  const myTurn = late > 1000 * (1 + group.participants.indexOf(state.uid));
  if (selfAway || myTurn || (late < 0 && findViolator(group, state.members))) {
    settle(() => judge(group, selfAway));
  }
}

async function settle(work) {
  state.judging = true;
  let settled = false;
  try {
    settled = await work();
  } catch (error) {
    console.error(error);
  }
  state.judging = false;
  state.nextJudgeAt = Date.now() + (settled ? 1000 : 3000);
}

// 最新の記録を読み直してから、リセットか完走を書き込む。
// 手元の情報が古いだけで他の人をアウトにしないためと、何人かが同時に書いても1回だけにするため。
async function judge(group, selfAway) {
  const settled = await runTransaction(db, async tx => {
    const ref = groupRef(group.id);
    const latest = (await tx.get(ref)).data();
    if (!latest || latest.phase !== 'focus' || latest.round !== group.round) return true;
    const docs = await Promise.all(latest.participants.map(uid => tx.get(memberRef(group.id, uid))));
    const members = docs.filter(d => d.exists()).map(d => ({ uid: d.id, ...d.data() }));
    const ended = serverNow() >= times(latest).end;

    const violator = selfAway
      ? { uid: state.uid, name: state.profile.name, reason: 'away' }
      : findViolator(latest, members);
    if (violator) {
      const { uid, name, reason } = violator;
      const update = {
        round: latest.round + 1,
        lastViolation: { uid, name, round: latest.round, reason, at: serverTimestamp() },
      };
      if (ended || violator.gone || latest.resetMode === 'lobby') update.phase = 'lobby';
      else if (uid === state.uid) update.startedAt = serverTimestamp(); // もう戻っているので、すぐ最初から
      else update.phase = 'waiting';
      tx.update(ref, update);
      return true;
    }
    if (!ended) return false;
    tx.update(ref, {
      phase: 'done',
      totalMinutes: latest.totalMinutes + latest.durationMin,
      sessionCount: latest.sessionCount + 1,
      lastResult: { round: latest.round, minutes: latest.durationMin, names: members.map(m => m.name) },
    });
    return true;
  });
  if (selfAway) saveHidden(null);
  return settled;
}

// 離脱した本人が戻ってきたので、全員のタイマーを最初から始める
async function resumeAfterReturn(group) {
  await runTransaction(db, async tx => {
    const ref = groupRef(group.id);
    const latest = (await tx.get(ref)).data();
    if (latest?.phase !== 'waiting' || latest.lastViolation.uid !== state.uid) return;
    const waited = serverNow() - latest.lastViolation.at.toMillis();
    tx.update(ref, waited > WAIT_LIMIT_MS ? { phase: 'lobby' } : { phase: 'focus', startedAt: serverTimestamp() });
  });
  return true;
}

function heartbeat() {
  if (!focusActive() || document.hidden || state.hidden || state.judging) return;
  if (Date.now() - state.lastBeat < HEARTBEAT_MS) return;
  state.lastBeat = Date.now();
  updateDoc(memberRef(state.groupId, state.uid), { lastSeen: serverTimestamp() }).catch(console.warn);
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
  const mine = v.uid === state.uid;
  const what = v.reason === 'lost'
    ? (mine ? 'あなたの通信が途切れました' : `${withHonorific(v.name)}と通信できなくなりました`)
    : `${mine ? 'あなた' : withHonorific(v.name)}が画面を離れました`;
  const next = {
    focus: 'タイマーを最初からやり直します',
    waiting: '戻ってきたら最初からやり直します',
  }[group.phase] ?? '準備OK画面に戻ります';
  showBanner(`⚠ ${what}。${next}。`);
  navigator.vibrate?.([200, 100, 200]);
}

// ---------- スリープ防止（Wake Lock） ----------

async function syncWakeLock() {
  const want = sessionActive() && !document.hidden;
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

// ほかの人が先に押していたら何もしない（2人が同時に押しても、1回だけ進む）
async function moveGroup(group, fromPhase, update) {
  const ref = groupRef(group.id);
  const notMoved = latest => latest?.phase === fromPhase && latest.round === group.round;
  try {
    await runTransaction(db, async tx => {
      if (notMoved((await tx.get(ref)).data())) tx.update(ref, update);
    });
  } catch (error) {
    // ほぼ同時に押して負けた側は、ルールに拒否される。もう進んでいるならエラーではない
    if (error.code !== 'permission-denied' || notMoved(await readFresh(ref))) throw error;
  }
}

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
    await moveGroup(group, 'lobby', {
      phase: 'focus', startedAt: serverTimestamp(), participants, lastViolation: null,
    });
  },
  async again() {
    const group = currentGroup();
    await moveGroup(group, 'done', { phase: 'lobby', round: group.round + 1 });
  },
  async stopWaiting() {
    await moveGroup(currentGroup(), 'waiting', { phase: 'lobby' });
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

// 通信しないボタン。電波が悪くて前の操作が終わらないときも、すぐ動かす
const LOCAL_ACTIONS = ['sheet', 'open', 'back'];
let queued = null;        // 前の操作の通信中に押されたボタン（最後の1つだけ）

// 通信中に押されたボタンは、終わってから動かす。同じボタンの連打は1回と数える
async function run(action, element) {
  if (!actions[action]) return;
  if (LOCAL_ACTIONS.includes(action)) {
    queued = null;
    actions[action](element);
    render();
    return;
  }
  const key = JSON.stringify([action, { ...element?.dataset }, element?.value]);
  if (state.busy) {
    if (key !== state.busy) queued = { action, element, groupId: state.groupId };
    return;
  }
  state.busy = key;
  state.error = '';
  try {
    await actions[action](element);
  } catch (error) {
    console.error(error);
    state.error = error instanceof UserError ? error.message : `エラー（${error.code || error.message}）`;
  } finally {
    state.busy = null;
    render();
  }
  const next = queued;
  queued = null;
  if (next && next.groupId === state.groupId) run(next.action, next.element);
}

document.addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (button && !button.disabled) run(button.dataset.action, button);
});
document.addEventListener('change', event => {
  const input = event.target.closest('[data-setting]');
  if (input) run('setting', input);
});
// 「テスト用の設定」を開いたかどうかを覚えておく（toggle は親に伝わらないので capture で受ける）
document.addEventListener('toggle', event => {
  if (event.target.matches?.('.test-settings')) state.testOpen = event.target.open;
}, true);
// 日本語の変換中に画面を書き換えると文字が壊れるので、終わるまで待つ
document.addEventListener('compositionstart', () => { composing = true; });
document.addEventListener('compositionend', () => {
  composing = false;
  setTimeout(render);
});
document.addEventListener('submit', event => {
  event.preventDefault();
  const action = event.target.dataset.submit;
  if (action) run(action);
});

// ---------- 画面 ----------

function viewKey() {
  return [state.profile === undefined ? 'loading' : state.profile ? 'ok' : 'new',
    state.groupId, stageOf(currentGroup()), state.sheet,
    state.groupId ? '' : [...state.groups.values()].map(stageOf).join()].join(':');
}

function render() {
  if (composing && viewKey() === lastView) return;
  composing = false;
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
      : stage === 'waiting' ? waitingView()
      : focusView();
  }
  html += debugView();
  if (html === lastHtml) return; // 見た目が変わらないなら書き換えない
  lastHtml = html;
  root.innerHTML = html;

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
            ${ONGOING.includes(stageOf(group)) ? '<span class="chip live">集中中</span>' : ''}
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
      <button data-action="ready" class="${myReady ? 'secondary' : ''}" ${me() ? '' : 'disabled'}>${!me() ? '読み込み中…' : myReady ? '準備OKを取り消す' : '今回参加する（準備OK）'}</button>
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

      <details class="test-settings" ${state.testOpen ? 'open' : ''}>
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

function waitingView() {
  const group = currentGroup();
  const v = group.lastViolation;
  const mine = v.uid === state.uid;
  return `
    ${groupHeader(group, { canLeave: !isParticipant(group) })}
    <section class="focus">
      <p class="label">一時停止中</p>
      <p class="timer quiet">${mine ? '再開しています…' : `${escapeHtml(withHonorific(v.name))}を待っています`}</p>
      <p class="hint">${mine ? '' : '戻ってきたら、全員のタイマーが最初から始まります。'}</p>
      <button class="secondary" data-action="stopWaiting">待たずに準備OK画面へ戻る</button>
      ${errorView()}
    </section>`;
}

function resultView() {
  const group = currentGroup();
  const result = group.phase === 'done' ? group.lastResult : null;
  return `
    ${groupHeader(group, { canLeave: true })}
    <section class="focus">
      <p class="label">${result ? 'おつかれさま！' : '時間になりました'}</p>
      <p class="timer ${result ? '' : 'quiet'}">${result ? '完走！' : '結果を確認中…'}</p>
      <div class="card result">
        ${result ? `
          <p><strong>${result.minutes}分</strong> 集中しました</p>
          <p class="hint">参加: ${result.names.map(name => escapeHtml(name)).join('、')}</p>` : '<p class="hint">全員が最後まで集中できたか確認しています。</p>'}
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
  patrol();
  heartbeat();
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
  if (state.uid === user.uid) return;
  state.uid = user.uid;
  restoreHidden();
  listenProfile();
  render();
});
