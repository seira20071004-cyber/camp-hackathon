// 連帯責任タイマー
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
  disableNetwork, enableNetwork,
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js';
import { icon } from './icons.js';
import { growingTree, setGrowth, felledTree, grownTree, forest } from './tree.js';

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

const IN_LINE = /\bLine\//i.test(navigator.userAgent); // LINEの中のブラウザで開いている
const COUNTDOWN_MS = 3000;
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PRESETS = [25, 30, 60];
const GRACES = [0, 3, 5, 10];
const HEARTBEAT_MS = 20_000;          // 集中中に「見ています」を書き込む間隔
const LOST_MS = 45_000;               // これだけ「見ています」が途切れたら離脱とみなす（1回届かなくてもセーフ）
const GRACE_MARGIN_MS = 1000;         // 通信の遅れで、猶予内に戻った人をアウトにしないための余裕
const WAIT_LIMIT_MS = 5 * 60_000;     // 離脱した人がこれより後に戻ったら、再スタートせず募集画面に戻す
const CHECK_FOCUS_MS = 15_000;        // 変更の知らせが止まっていないかを確かめる間隔（集中中）
const CHECK_WAIT_MS = 5000;           // 同じく、スタートや戻ってくるのを待っている間（何も起きなければ間をのばす）
const CHECK_WAIT_MAX_MS = 60_000;
const ARRIVE_MS = 2500;               // サーバーの変更が、知らせとして届くのを待つ時間
const STUCK_MS = 6000;                // 書き込みの返事がこれだけ来なければ、つなぎ直す
const RECONNECT_GAP_MS = 10_000;      // つなぎ直しを続けて行わないための間隔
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
  busySince: 0,
  checkNow: false,        // 次の見回りで、最新の状態かどうかをすぐ確かめる
  lastCheck: 0,
  checkGap: CHECK_WAIT_MS,
  checking: false,        // 最新かどうかを確かめている最中か
  transactions: 0,        // 実行中のトランザクションの数（つなぎ直しで邪魔しないため）
  lastReconnect: 0,
  lastAwayClear: 0,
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
    `${group.durationMin}分で1本`,
    group.graceSec ? `猶予${group.graceSec}秒` : '',
    group.resetMode === 'lobby' ? '離脱したら準備OK画面へ' : '',
  ].filter(Boolean).join('・');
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
    showBanner('木が育つまでグループから出られません');
    return;
  }
  if (next === state.groupId) return;
  state.groupId = next;
  state.members = [];
  state.checkNow = true;
  state.shownViolation = undefined; // 開いた時点で残っている古い記録は表示しない
  state.sheet = null;
  state.error = '';
  state.checkGap = CHECK_WAIT_MS;
  membersListener?.();
  membersListener = null;
  if (next) listenMembers(next);
  render();
}

function listenMembers(id) {
  membersListener = onSnapshot(collection(db, 'groups', id, 'members'), snap => {
    state.members = snap.docs
      .map(d => ({ uid: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))
      .sort((a, b) => (a.joinedAt?.toMillis() ?? 0) - (b.joinedAt?.toMillis() ?? 0));
    render();
  }, error => {
    membersListener = null; // エラーで見張りは止まるので、つなぎ直したときに始め直す
    onListenError(error);
  });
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
  params.delete('openExternalBrowser');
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

let profileListener = null;

function listenProfile() {
  profileListener = onSnapshot(userRef(state.uid), snap => {
    state.profile = snap.exists() ? { groupIds: [], ...snap.data() } : null;
    syncGroupListeners();
    applyHash();
    if (state.profile && !clockStarted) {
      clockStarted = true;
      syncClock();
      openInvite();
    }
    render();
  }, error => {
    profileListener = null;
    onListenError(error);
  });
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
      if (snap.exists()) {
        receiveGroup(id, snap.data({ serverTimestamps: 'estimate' }));
      } else {
        state.groups.delete(id);
        render();
      }
    }, error => {
      groupListeners.delete(id); // エラーで見張りは止まるので、つなぎ直したときに始め直せるようにする
      onListenError(error);
    }));
  }
}

// グループの進み具合を数字にしたもの。必ず増えていくので、どちらの記録が新しいか比べられる
const progress = group => group.round * 4 + ['waiting', 'lobby', 'focus', 'done'].indexOf(group.phase);

function receiveGroup(id, data) {
  const known = state.groups.get(id);
  if (known && progress(data) < progress(known)) return; // 遅れて届いた古い記録
  if (!known || progress(data) > progress(known)) state.checkGap = CHECK_WAIT_MS;
  state.groups.set(id, { id, ...data });
  if (id === state.groupId) {
    noticeViolation();
    syncWakeLock();
  }
  if (state.clockReady) openOngoingSession();
  render();
}

// ---------- 変更の知らせが止まったときの立て直し ----------
//
// ふだんは変更があるとサーバーから知らせが届く（onSnapshot）。ところが電波の切り替わりなどで、
// つながっているように見えたまま知らせだけが数十秒止まることがある。そのままだと、スタートしても
// 画面が募集中のままになる。そこで、最新の記録を直接読んで比べ、遅れていたらつなぎ直す。

async function reconnect() {
  // 実行中のトランザクションがあると巻き込んで失敗させるので、そのときは次の機会にする
  if (state.transactions > 0 || Date.now() - state.lastReconnect < RECONNECT_GAP_MS) return;
  state.lastReconnect = Date.now();
  console.warn('知らせが止まっているようなので、つなぎ直します');
  try {
    await disableNetwork(db);
  } finally {
    await enableNetwork(db);
  }
  // エラーで止まった見張りがあれば、もう一度始める
  if (!profileListener) listenProfile();
  syncGroupListeners();
  if (state.groupId && !membersListener) listenMembers(state.groupId);
}

async function catchUp(id) {
  if (state.checking) return; // 確かめている最中なら、重ねて読まない
  state.checking = true;
  state.lastCheck = Date.now();
  try {
    const latest = await readFresh(groupRef(id));
    if (!latest) return;
    const arrived = () => !state.groups.has(id) || progress(state.groups.get(id)) >= progress(latest);
    for (let waited = 0; !arrived() && waited < ARRIVE_MS; waited += 100) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (arrived()) return;
    receiveGroup(id, latest);
    await reconnect();
  } catch (error) {
    console.warn('最新の状態を確かめられませんでした', error);
  } finally {
    state.checking = false;
  }
}

// 開いた直後・戻ってきた直後と、ほかの人の操作を待っている間は、ときどき確かめる
function checkConnection() {
  if (document.hidden) return;
  if (state.busy && Date.now() - state.busySince > STUCK_MS) reconnect().catch(console.warn);
  const group = currentGroup();
  if (!group || state.checking) return;
  const waiting = sessionActive() || (group.phase === 'lobby' && !!me() && isReady(me()));
  const interval = focusActive() ? CHECK_FOCUS_MS : state.checkGap;
  if (!state.checkNow && !(waiting && Date.now() - state.lastCheck > interval)) return;
  // 何も起きないまま待ち続けているときは、確かめる間隔を 5秒 → 10秒 → … → 60秒 とのばす
  if (!state.checkNow && !focusActive()) state.checkGap = Math.min(state.checkGap * 2, CHECK_WAIT_MAX_MS);
  state.checkNow = false;
  catchUp(group.id);
}

// サーバーにある最新の内容を読む。getDoc や getDocFromServer は、見張っている文書だと
// 書き込み直後に手元の仮の内容（時刻が空）を返すことがあるので、トランザクションで読む
function readFresh(ref) {
  return transact(async tx => (await tx.get(ref)).data());
}

async function transact(work) {
  state.transactions++;
  try {
    return await runTransaction(db, work);
  } finally {
    state.transactions--;
  }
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
  if (sessionActive()) throw new UserError('木が育つまでグループから出られません。');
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
  state.checkNow = true; // 裏にいる間に通信が切れていることがある
  state.checkGap = CHECK_WAIT_MS;
  syncWakeLock();
  render();
});

// 戻ってきた自分がアウトなら true。セーフなら「離脱中」を消す
function iWasAway(group) {
  const away = state.hidden;
  if (!away || away.groupId !== group.id) return false;
  if (group.phase === 'focus' && group.round === away.round) {
    // 離脱した人を待っている間に離れていた分は数えない。そのときは、カウントダウンが終わってから数える
    const from = awayCountFrom(group, away.at + state.offset) - state.offset;
    const end = times(group).end - state.offset;
    if (Math.min(away.backAt ?? Date.now(), end) - from > group.graceSec * 1000) return true;
  }
  saveHidden(null);
  if (group.round === away.round) {
    updateDoc(memberRef(group.id, state.uid), { awaySince: null }).catch(console.error);
  }
  return false;
}

// 離れた時間をいつから数えるか（サーバーの時刻で）。今のセットが始まる前（離脱した人を待っている間）に
// 離れていたなら、カウントダウンの3秒で戻ってこられるように、カウントダウンが終わってから数える
function awayCountFrom(group, awayAt) {
  return awayAt < group.startedAt.toMillis() ? times(group).start : awayAt;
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
    const awayFrom = away && awayCountFrom(group, m.awaySince.toMillis());
    if (away && until - awayFrom > grace) return { uid, name: m.name, reason: 'away' };
    if (until - Math.max(start, m.lastSeen?.toMillis() ?? 0) > LOST_MS) return { uid, name: m.name, reason: 'lost' };
  }
  return null;
}

// 画面を開いている人が見張り、離脱か終了に気づいたら判定する
function patrol() {
  if (document.hidden || !state.clockReady || state.judging || Date.now() < state.nextJudgeAt) return;
  // 結果を記録する前に一覧へ戻っても、自分が参加して時間が終わったセットは記録する
  for (const other of state.groups.values()) {
    if (other.id === state.groupId || other.phase !== 'focus' || !other.startedAt || !isParticipant(other)) continue;
    if (serverNow() - times(other).end > 1000 * (1 + other.participants.indexOf(state.uid))) {
      settle(other.id, () => judge(other, false));
      return;
    }
  }
  const group = currentGroup();
  if (!group) return;
  const selfAway = iWasAway(group);
  if (group.phase === 'waiting' && group.lastViolation?.uid === state.uid) {
    settle(group.id, () => resumeAfterReturn(group));
    return;
  }
  if (group.phase !== 'focus' || !group.startedAt || !state.members.length) return;

  const late = serverNow() - times(group).end;
  if (!isParticipant(group)) {
    if (late > OUTSIDER_DELAY_MS) settle(group.id, () => judge(group, false));
    return;
  }
  // 終了時は全員が同時に書き込まないよう、1秒ずつずらす（先頭の人がいなければ次の人が書く）
  const myTurn = late > 1000 * (1 + group.participants.indexOf(state.uid));
  if (selfAway || myTurn || (late < 0 && findViolator(group, state.members))) {
    settle(group.id, () => judge(group, selfAway));
  }
}

async function settle(groupId, work) {
  state.judging = true;
  let settled = false;
  try {
    settled = await work();
    if (settled) await catchUp(groupId);
    else await reconnect(); // 手元では離脱に見えたのに違った = 手元のメンバー情報が古い
  } catch (error) {
    console.error(error);
  }
  state.judging = false;
  state.nextJudgeAt = Date.now() + (settled ? 1000 : 3000);
}

// 最新の記録を読み直してから、リセットか完走を書き込む。
// 手元の情報が古いだけで他の人をアウトにしないためと、何人かが同時に書いても1回だけにするため。
async function judge(group, selfAway) {
  const settled = await transact(async tx => {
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
  await transact(async tx => {
    const ref = groupRef(group.id);
    const latest = (await tx.get(ref)).data();
    if (latest?.phase !== 'waiting' || latest.lastViolation.uid !== state.uid) return;
    const waited = serverNow() - latest.lastViolation.at.toMillis();
    tx.update(ref, waited > WAIT_LIMIT_MS ? { phase: 'lobby' } : { phase: 'focus', startedAt: serverTimestamp() });
  });
  return true;
}

// 画面を見ているのに「離脱中」が残っていたら消す（戻った直後の書き込みが届かなかったとき）。
// 待っている間や募集中に残ったものも、次のセットで離脱扱いにならないよう消す
function clearLeftoverAway() {
  const group = currentGroup();
  const mine = me();
  if (!group || document.hidden || state.hidden || state.judging || !mine) return;
  if (mine.awayRound !== group.round || !mine.awaySince || Date.now() - state.lastAwayClear < 2000) return;
  state.lastAwayClear = Date.now();
  updateDoc(memberRef(group.id, state.uid), { awaySince: null }).catch(console.warn);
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
    focus: '木が切られたので、芽からやり直します',
    waiting: '戻ってきたら、芽からやり直します',
  }[group.phase] ?? '木が切られたので、準備OK画面に戻ります';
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
    await transact(async tx => {
      if (!notMoved((await tx.get(ref)).data())) return;
      tx.update(ref, typeof update === 'function' ? await update(tx) : update);
    });
  } catch (error) {
    // ほぼ同時に押して負けた側は、ルールに拒否される。もう進んでいるならエラーではない
    if (error.code !== 'permission-denied' || notMoved(await readFresh(ref))) throw error;
  }
  await catchUp(group.id);
}

// 設定を変える。手元の画面が古くて断られたときは、エラーにせず最新の画面に進める
async function changeSettings(update) {
  const { id, round, phase } = currentGroup();
  try {
    await updateDoc(groupRef(id), update);
  } catch (error) {
    if (error.code !== 'permission-denied') throw error;
    await catchUp(id);
    const now = state.groups.get(id);
    if (now?.round === round && now.phase === phase) throw error;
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
    const uids = state.members.map(m => m.uid);
    // 画面の「準備OK」が古いことがあるので、スタートの瞬間に全員分を読み直して決める
    await moveGroup(group, 'lobby', async tx => {
      const docs = await Promise.all(uids.map(uid => tx.get(memberRef(group.id, uid))));
      const participants = docs.filter(d => d.data()?.readyRound === group.round).map(d => d.id);
      if (!participants.includes(state.uid)) throw new UserError('先に「準備OK」を押してください。');
      return { phase: 'focus', startedAt: serverTimestamp(), participants, lastViolation: null };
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
    state.sheet = null;
    await leaveGroup();
  },
  async copy() {
    // openExternalBrowser=1 を付けると、LINEでタップしたときに Safari / Chrome で開く
    const url = `${location.origin}${location.pathname}?join=${state.groupId}&openExternalBrowser=1`;
    try {
      await navigator.clipboard.writeText(url);
      showBanner('招待リンクをコピーしました', 'info');
    } catch {
      showBanner(`コピーできませんでした。招待キーは ${state.groupId} です`);
    }
  },
  async preset(button) {
    await changeSettings({ durationMin: Number(button.dataset.minutes) });
  },
  async showTimer(button) {
    await changeSettings({ showTimer: button.dataset.value === 'true' });
  },
  async setting(input) {
    const key = input.dataset.setting;
    let next = input.value;
    if (key !== 'resetMode') next = Number(next);
    if (key === 'durationMin' && !(Number.isInteger(next) && next >= 1 && next <= 180)) {
      throw new UserError('時間は1〜180分で入れてください。');
    }
    await changeSettings({ [key]: next });
  },
};

// 通信しないボタン。電波が悪くて前の操作が終わらないときも、すぐ動かす
const LOCAL_ACTIONS = ['sheet', 'open', 'back', 'copy'];
let queued = null;        // 前の操作の通信中に押されたボタン（最後の1つだけ）

// 通信中に押されたボタンは、終わってから動かす。同じボタンの連打は1回と数える
async function run(action, element) {
  if (!actions[action]) return;
  if (LOCAL_ACTIONS.includes(action)) {
    if (action !== 'copy') queued = null; // 画面を移るなら、待っていた操作は取り消す
    Promise.resolve(actions[action](element)).catch(error => {
      console.error(error);
      state.error = `エラー（${error.code || error.message}）`;
    }).finally(render);
    return;
  }
  const key = JSON.stringify([action, { ...element?.dataset }, element?.value]);
  if (state.busy) {
    if (key !== state.busy) queued = { action, element, groupId: state.groupId };
    return;
  }
  state.busy = key;
  state.busySince = Date.now();
  state.checkGap = CHECK_WAIT_MS;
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

// Wake Lock は、画面をさわった直後なら通りやすい。失敗していたら、さわったときにもう一度試す
document.addEventListener('pointerdown', () => {
  if (!state.wakeLockFailed) return;
  state.wakeLockFailed = false;
  syncWakeLock();
});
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
    stageOf(currentGroup()) === 'waiting' && canStopWaiting(currentGroup()), // 5分たったらボタンを出す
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

  // ボタンを押した瞬間は入力欄から外れているので、フォームの中身は別に覚えておく
  const typed = [...root.querySelectorAll('form input[id]')]
    .filter(input => input.value !== input.defaultValue).map(input => [input.id, input.value]);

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

  for (const [id, text] of typed) {
    const input = root.querySelector(`form input#${id}`);
    if (input) input.value = text;
  }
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

// LINEの中のブラウザは、Safari / Chrome と記録が別になる（あとで開くと別の人になる）
function lineNotice() {
  return IN_LINE ? '<p class="notice line-notice">LINEの中で開いています。右下（または右上）のメニューから Safari / Chrome で開くと、次からも同じ記録で使えます。</p>' : '';
}

function nameView() {
  return `
    ${lineNotice()}
    <section class="welcome">
      ${grownTree(4)}
      <div class="welcome-body">
        <h1>連帯責任タイマー</h1>
        <p>友達と1本の木を育てながら集中。<br>だれか1人でも画面を離れたら、木は切り倒されます。</p>
        <form data-submit="saveName">
          <label for="name">あなたの名前</label>
          <input id="name" maxlength="20" placeholder="例: たろう" autocomplete="nickname">
          <button class="primary">はじめる</button>
        </form>
        ${errorView()}
      </div>
    </section>`;
}

function homeView() {
  const groups = state.profile.groupIds.map(id => state.groups.get(id)).filter(Boolean);
  const list = groups.map(group => `
    <button class="group-card" data-action="open" data-id="${escapeHtml(group.id)}">
      <span class="group-top">
        <span class="group-name">${escapeHtml(group.name)}</span>
        ${ONGOING.includes(stageOf(group)) ? '<span class="chip live">育成中</span>' : ''}
        ${icon('chevron-right')}
      </span>
      ${forest(group.sessionCount)}
      <span class="group-meta">${group.sessionCount
        ? `<b>${group.sessionCount}</b>本の森　合計 <b>${formatTotal(group.totalMinutes)}</b>`
        : 'まだ木がありません'}</span>
    </button>`).join('');
  return `
    <header class="topbar home">
      <h1>グループ</h1>
      <button class="pill" data-action="sheet" data-sheet="name" aria-label="名前を変える">${icon('user')}${escapeHtml(state.profile.name)}</button>
    </header>
    ${lineNotice()}
    ${list ? `<div class="group-list">${list}</div>` : `
      <div class="empty">
        ${icon('seedling')}
        <p><b>まだグループがありません</b><br>右下の＋から作るか、招待キーで参加しましょう。</p>
      </div>`}
    ${state.sheet ? '' : errorView()}
    <button class="fab" data-action="sheet" data-sheet="menu" aria-label="グループを追加">${icon('plus')}</button>
    ${sheetView()}`;
}

function sheetView() {
  if (!state.sheet) return '';
  const invited = params.get('join') || '';
  const [title, body] = {
    menu: ['グループを追加', `
      <button class="menu-item" data-action="sheet" data-sheet="create">
        ${icon('seedling')}<span><b>グループを作る</b><small>友達を招待して、一緒に森を育てる</small></span>${icon('chevron-right')}
      </button>
      <button class="menu-item" data-action="sheet" data-sheet="join">
        ${icon('key')}<span><b>招待キーで参加</b><small>友達からもらった6文字を入れる</small></span>${icon('chevron-right')}
      </button>`],
    create: ['グループを作る', `
      <form data-submit="create">
        <label for="group-name">グループ名</label>
        <input id="group-name" maxlength="30" placeholder="例: テスト勉強組">
        <button class="primary">作る</button>
      </form>`],
    join: ['招待キーで参加', `
      <form data-submit="join">
        <label for="key">招待キー（6文字）</label>
        <input id="key" class="key-input" maxlength="6" autocapitalize="characters" autocomplete="off"
               placeholder="K7QX2M" value="${escapeHtml(invited)}">
        <button class="primary">参加する</button>
      </form>`],
    leave: ['グループを抜ける', `
      <p class="sheet-text">「${escapeHtml(currentGroup()?.name)}」から抜けますか？<br>招待キーがあれば、また参加できます。</p>
      <button class="primary danger" data-action="leave">${icon('logout')}抜ける</button>
      <button class="secondary" data-action="sheet">やめる</button>`],
    name: ['名前を変える', `
      <form data-submit="saveName">
        <label for="name">あなたの名前</label>
        <input id="name" maxlength="20" value="${escapeHtml(state.profile.name)}">
        <button class="primary">変更する</button>
      </form>`],
  }[state.sheet];
  return `
    <div class="sheet-backdrop" data-action="sheet"></div>
    <section class="sheet" role="dialog" aria-label="${title}">
      <header><h2>${title}</h2><button class="icon-button" data-action="sheet" aria-label="閉じる">${icon('x')}</button></header>
      ${body}
      ${errorView()}
    </section>`;
}

function groupHeader(group, { canLeave }) {
  return `
    <header class="topbar">
      ${canLeave ? `<button class="icon-button" data-action="back" aria-label="グループ一覧へ">${icon('chevron-left')}</button>` : '<span></span>'}
      <h1>${escapeHtml(group.name)}</h1>
      <span></span>
    </header>`;
}

// 名前の木札。準備OKや離脱で見た目が変わる
function nameTag(m, kind, status) {
  return `
    <li class="tag ${kind}">
      <span class="tag-name">${escapeHtml(m.name)}</span>
      <span class="tag-status">${m.uid === state.uid ? 'あなた・' : ''}${status}</span>
    </li>`;
}

function lobbyView() {
  const group = currentGroup();
  const ready = state.members.filter(m => isReady(m));
  const myReady = me() ? isReady(me()) : false;
  const custom = !PRESETS.includes(group.durationMin);
  const v = group.lastViolation;
  const justCut = v && v.round === group.round - 1;
  return `
    ${groupHeader(group, { canLeave: true })}
    ${justCut ? `<p class="cut-note">前回は${escapeHtml(withHonorific(v.name))}が離れて、木が切られました</p>` : ''}
    <section class="forest-strip">
      ${forest(group.sessionCount)}
      <p>${group.sessionCount ? `<b>${group.sessionCount}</b>本の森　合計 <b>${formatTotal(group.totalMinutes)}</b>` : '最初の1本を育てましょう'}</p>
    </section>

    <section class="block">
      <h2>メンバー<small>準備OK ${ready.length} / ${state.members.length}人</small></h2>
      <ul class="tags">
        ${state.members.map(m => nameTag(m, isReady(m) ? 'ok' : 'idle', isReady(m) ? '準備OK' : 'まだ')).join('')}
      </ul>
    </section>

    <section class="block">
      <h2>集中する時間</h2>
      <div class="segments">
        ${PRESETS.map(min => `
          <button class="segment ${group.durationMin === min ? 'selected' : ''}" aria-pressed="${group.durationMin === min}" data-action="preset" data-minutes="${min}">${min}分</button>`).join('')}
        <label class="segment custom ${custom ? 'selected' : ''}">
          <input id="custom-minutes" type="number" inputmode="numeric" min="1" max="180" aria-label="自由に決める（分）"
                 data-setting="durationMin" value="${custom ? group.durationMin : ''}" placeholder="自由"><span>分</span>
        </label>
      </div>
      <button class="switch-row" role="switch" aria-checked="${group.showTimer}" data-action="showTimer" data-value="${!group.showTimer}">
        <span><b>残り時間を数字で出す</b><small>オフだと、木の育ち具合だけ見えます</small></span>
        <i class="switch"></i>
      </button>
      <details class="test-settings" ${state.testOpen ? 'open' : ''}>
        <summary>${icon('adjustments-horizontal')}テスト用の設定</summary>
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
    </section>

    <section class="block invite">
      <h2>友達を招待</h2>
      <div class="invite-row">
        <p class="code" aria-label="招待キー">${escapeHtml(group.id)}</p>
        <button class="secondary" data-action="copy">${icon('copy')}リンクをコピー</button>
      </div>
    </section>
    <button class="quiet-danger" data-action="sheet" data-sheet="leave">${icon('logout')}このグループを抜ける</button>

    <div class="action-bar">
      ${errorView()}
      ${myReady ? `
        <div class="action-row">
          <button class="secondary" data-action="ready">準備OKを取り消す</button>
          <button class="primary" data-action="start">${icon('player-play')}${ready.length}人でスタート</button>
        </div>` : `
        <button class="primary" data-action="ready" ${me() ? '' : 'disabled'}>${me() ? `${icon('check')}今回参加する（準備OK）` : '読み込み中…'}</button>`}
      <p class="hint">準備OKの人だけで始まり、途中参加はできません</p>
    </div>
    ${sheetView()}`;
}

function focusView() {
  const group = currentGroup();
  const participant = isParticipant(group);
  const v = group.lastViolation;
  const tags = state.members.filter(m => group.participants.includes(m.uid)).map(m => {
    const away = m.awayRound === group.round && m.awaySince;
    return nameTag(m, away ? 'away' : 'ok', away ? '離脱中！' : '育て中');
  }).join('');
  return `
    <div class="landscape">
      ${groupHeader(group, { canLeave: !participant })}
      <div class="sky">
        <p class="timer" id="timer"></p>
        <p class="label" id="phase-label"></p>
      </div>
      ${growingTree({ stump: !!v && v.round === group.round - 1 })}
      <div class="soil-area">
        ${participant ? '' : '<p class="notice">いま木を育てています。終わるまで途中から参加できません。</p>'}
        <ul class="tags">${tags}</ul>
        <p class="summary">${escapeHtml(settingsSummary(group))}</p>
        <p class="summary" id="wakelock"></p>
        ${errorView()}
      </div>
    </div>`;
}

// 「待たずに戻る」を押せるか。参加者はいつでも、ほかのメンバーは5分たってから（ルールと同じ）
function canStopWaiting(group) {
  const at = group.lastViolation?.at;
  return isParticipant(group) || (!!at && serverNow() - at.toMillis() > WAIT_LIMIT_MS + 2000);
}

function waitingView() {
  const group = currentGroup();
  const v = group.lastViolation;
  const mine = v.uid === state.uid;
  const name = escapeHtml(withHonorific(v.name));
  const { start, end } = times(group);
  const growth = v.at ? (v.at.toMillis() - start) / (end - start) : 0;
  return `
    <div class="landscape cut-scene">
      ${groupHeader(group, { canLeave: !isParticipant(group) })}
      <div class="sky">
        <p class="cut-title">木が切られました</p>
        <p class="label">${mine ? '再開しています…' : `${name}を待っています`}</p>
      </div>
      ${felledTree(growth)}
      <div class="soil-area">
        <p class="notice">${mine ? 'まもなく、新しい芽から始まります。' : `${name}${v.reason === 'lost' ? 'の通信が途切れました' : 'が画面を離れました'}。戻ってきたら、全員が芽からやり直します。`}</p>
        ${canStopWaiting(group) ? '<button class="secondary" data-action="stopWaiting">待たずに準備OK画面へ戻る</button>' : ''}
        ${errorView()}
      </div>
    </div>`;
}

function resultView() {
  const group = currentGroup();
  const result = group.phase === 'done' ? group.lastResult : null;
  return `
    <div class="landscape ${result ? 'grown' : ''}">
      ${groupHeader(group, { canLeave: true })}
      <div class="sky">
        <p class="cut-title">${result ? '完走！' : '結果を確認中…'}</p>
        <p class="label">${result ? `${group.sessionCount}本目の木が育ちました` : '全員が最後まで集中できたか確認しています'}</p>
      </div>
      ${grownTree(result ? result.names.length : 0)}
      <div class="soil-area">
        ${result ? `
          <dl class="stats">
            <div><dt>今回</dt><dd>${result.minutes}<small>分</small></dd></div>
            <div><dt>グループの合計</dt><dd>${formatTotal(group.totalMinutes).replace(/(\d+)(時間|分)/g, '$1<small>$2</small>')}</dd></div>
          </dl>
          <ul class="tags">${result.names.map(name => `<li class="tag ok"><span class="tag-name">${escapeHtml(name)}</span><span class="tag-status">最後まで集中</span></li>`).join('')}</ul>` : ''}
        <button class="primary" data-action="again" ${group.phase === 'done' ? '' : 'disabled'}>${icon('refresh')}もう一回（準備OK画面へ）</button>
        <button class="secondary" data-action="back">グループ一覧へ</button>
        ${errorView()}
      </div>
    </div>`;
}

// いちばん下の余白。PCで2人分を試すとき（?u=...）だけ、だれとして動いているかを出す
function debugView() {
  const text = testUser ? `テストユーザー ${escapeHtml(testUser)}${state.uid ? ` / id ${escapeHtml(state.uid.slice(0, 6))}` : ''}` : '';
  return `<p class="debug">${text}</p>`;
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
  setGrowth((now - start) / (end - start));
  if (stage === 'countdown') {
    label.textContent = 'まもなく開始';
    timer.textContent = String(Math.ceil((start - now) / 1000));
  } else {
    label.textContent = '画面を離れると全員リセット';
    if (group.showTimer) {
      const left = Math.max(0, Math.ceil((end - now) / 1000));
      timer.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    } else {
      timer.textContent = '育成中';
      timer.classList.add('quiet');
    }
  }
  const wake = document.getElementById('wakelock');
  if (wake) {
    wake.textContent = !isParticipant(group) ? ''
      : state.wakeLock ? 'スリープ防止: ON'
      : state.wakeLockFailed ? 'スリープ防止が使えません。自動ロックで画面が消えると離脱になるので、自動ロックや低電力モードをオフにしてください'
      : 'スリープ防止: 準備中';
  }
}

setInterval(() => {
  if (viewKey() !== lastView) render();
  else updateClock();
  patrol();
  checkConnection();
  clearLeftoverAway();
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
