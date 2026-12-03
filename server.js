import { randomInt, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const dataPath = process.env.ROOM_DATA_FILE || '.room-data.json';
const rooms = new Map();
try {
  for (const room of JSON.parse(readFileSync(dataPath, 'utf8'))) rooms.set(room.code, room);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const themes = ['night', 'woods', 'ocean', 'dawn', 'violet', 'sand'];
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const roomLimit = 12;
const idleLimit = 24 * 60 * 60 * 1000;

function save() {
  writeFileSync(dataPath + '.tmp', JSON.stringify([...rooms.values()]), { mode: 0o600 });
  renameSync(dataPath + '.tmp', dataPath);
}

function finishIfDue(room, now) {
  if (room.phase !== 'focus' || now < room.endsAt) return;
  room.phase = 'waiting';
  for (const member of room.members) {
    if (member.status === 'focusing') member.status = 'complete';
  }
  assignHost(room);
  save();
}

function lobbyMembers(room) {
  return room.members.filter(member => member.status === 'waiting');
}

function assignHost(room) {
  const waiting = lobbyMembers(room);
  if (waiting.length && !waiting.some(member => member.id === room.host)) {
    room.host = waiting[0].id;
  }
}

function snapshot(room, member, now) {
  return {
    code: room.code,
    name: room.name,
    phase: room.phase,
    host: room.host,
    me: { id: member.id, status: member.status },
    members: room.members
      .filter(person => person.status === 'waiting' || person.status === 'focusing')
      .map(({ id, name, ready, status }) => ({ id, name, ready, status })),
    startsAt: room.startsAt,
    endsAt: room.endsAt,
    theme: room.theme,
    minutes: room.minutes,
    serverNow: now,
  };
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cleanName(value, fallback, max) {
  return (typeof value === 'string' ? value.trim().slice(0, max) : '') || fallback;
}

function newMember(name) {
  return {
    id: randomUUID(),
    key: randomUUID(),
    name: cleanName(name, 'ゲスト', 20),
    status: 'waiting',
    ready: false,
  };
}

async function bodyOf(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 4096) throw new RequestError(413, '入力が長すぎます。');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString() || '{}') ?? {};
  } catch {
    throw new RequestError(400, '送信内容を読み取れませんでした。');
  }
}

function requireHost(room, member) {
  if (member.id !== room.host) throw new RequestError(403, 'ホストだけが操作できます。');
}

function updateRoom(room, member, action, body, now) {
  const waiting = lobbyMembers(room);
  switch (action) {
    case 'ready':
      if (room.phase !== 'waiting' || member.status !== 'waiting') {
        throw new RequestError(409, '募集画面で準備を切り替えられます。');
      }
      member.ready = body.ready === true;
      return;
    case 'configure':
      requireHost(room, member);
      if (room.phase !== 'waiting' || !waiting.length || waiting.some(person => !person.ready)) {
        throw new RequestError(409, '全員の準備ができてから開始できます。');
      }
      room.phase = 'configuring';
      return;
    case 'cancel':
      requireHost(room, member);
      if (room.phase !== 'configuring') throw new RequestError(409, 'すでに設定画面を閉じています。');
      room.phase = 'waiting';
      return;
    case 'start':
      requireHost(room, member);
      if (room.phase !== 'configuring') throw new RequestError(409, '先に開始設定を開いてください。');
      if (!Number.isInteger(body.minutes) || body.minutes < 1 || body.minutes > 120 || !themes.includes(body.theme)) {
        throw new RequestError(400, '1〜120分の時間と背景を選んでください。');
      }
      room.phase = 'focus';
      room.minutes = body.minutes;
      room.theme = body.theme;
      room.startsAt = now + 2000;
      room.endsAt = room.startsAt + body.minutes * 60_000;
      for (const participant of waiting) {
        participant.status = 'focusing';
        participant.ready = false;
      }
      return;
    case 'continue':
      if (member.status === 'waiting') return;
      if (member.status !== 'complete') throw new RequestError(409, 'タイマー終了後に続けられます。');
      if (room.phase === 'configuring') room.phase = 'waiting';
      member.status = 'waiting';
      member.ready = false;
      if (room.phase === 'waiting') assignHost(room);
      return;
    case 'park':
      if (member.status === 'focusing') throw new RequestError(409, '集中が終わってからホームに戻れます。');
      member.status = 'idle';
      member.ready = false;
      if (member.id === room.host) {
        if (room.phase === 'configuring') room.phase = 'waiting';
        assignHost(room);
      }
      return;
    case 'return':
      if (member.status !== 'idle') return;
      if (room.phase === 'configuring') room.phase = 'waiting';
      member.status = 'waiting';
      if (room.phase === 'waiting') assignHost(room);
      return;
    case 'leave':
      if (member.status === 'focusing') throw new RequestError(409, '集中が終わってから退出できます。');
      room.members = room.members.filter(person => person.id !== member.id);
      if (member.id === room.host) {
        if (room.phase === 'configuring') room.phase = 'waiting';
        assignHost(room);
      }
      if (!room.members.length) rooms.delete(room.code);
      return;
    default:
      throw new RequestError(404, '操作が見つかりません。');
  }
}

function reply(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']],
]);
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  try {
    if (request.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      const payload = await readFile(new URL('./public/' + file, import.meta.url));
      response.writeHead(200, {
        'Content-Type': type + '; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      });
      response.end(payload);
      return;
    }
    if (path === '/api/rooms' && request.method === 'POST') {
      const body = await bodyOf(request);
      const now = Date.now();
      for (const [code, room] of rooms) {
        if (now - room.updatedAt > idleLimit) rooms.delete(code);
      }
      const member = newMember(body.displayName);
      let code;
      do {
        code = Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
      } while (rooms.has(code));
      const room = {
        code,
        name: cleanName(body.roomName, '集中ルーム', 32),
        phase: 'waiting',
        members: [member],
        host: member.id,
        minutes: 25,
        theme: 'night',
        updatedAt: now,
      };
      rooms.set(code, room);
      save();
      reply(response, 201, { key: member.key, room: snapshot(room, member, now) });
      return;
    }
    const route = path.match(/^\/api\/rooms\/([A-Z2-9]{6})(?:\/([a-z]+))?$/);
    if (!route) throw new RequestError(404, 'ページが見つかりません。');
    const [, code, action] = route;
    const body = request.method === 'POST' ? await bodyOf(request) : {};
    const room = rooms.get(code);
    if (!room) throw new RequestError(404, 'ルームが見つかりません。招待コードを確認してください。');
    const now = Date.now();
    finishIfDue(room, now);
    if (request.method === 'POST' && action === 'join') {
      if (room.phase !== 'waiting') throw new RequestError(409, '募集が再開したら参加できます。');
      if (room.members.length >= roomLimit) throw new RequestError(409, 'ルームが満員です。');
      const member = newMember(body.displayName);
      room.members.push(member);
      assignHost(room);
      room.updatedAt = now;
      save();
      reply(response, 200, { key: member.key, room: snapshot(room, member, now) });
      return;
    }
    const key = request.headers.authorization;
    const member = room.members.find(person => 'Bearer ' + person.key === key);
    if (!member) throw new RequestError(403, 'このルームへの参加情報が見つかりません。');
    if (request.method === 'POST' && action) {
      updateRoom(room, member, action, body, now);
      room.updatedAt = now;
      save();
      if (action === 'leave') return reply(response, 200, { left: true });
    } else if (request.method !== 'GET' || action) {
      throw new RequestError(405, 'この操作には対応していません。');
    }
    reply(response, 200, snapshot(room, member, now));
  } catch (error) {
    if (!(error instanceof RequestError)) console.error(error);
    reply(response, error.status || 500, error.status ? error.message : 'サーバーで問題が発生しました。');
  }
});

server.listen(Number(process.env.PORT || 3000), process.env.HOST || '0.0.0.0', () => {
  console.log('Camp Focus is listening on port ' + server.address().port);
});
