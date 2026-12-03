import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('friends join, get ready, focus together, and return to recruitment', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'camp-focus-'));
  const clockPath = join(directory, 'clock');
  const fixture = join(directory, 'clock.mjs');
  await writeFile(clockPath, '0');
  await writeFile(fixture, `import { readFileSync } from 'node:fs';
    const realNow = Date.now;
    Date.now = () => realNow() + Number(readFileSync(${JSON.stringify(clockPath)}, 'utf8'));
  `);
  const processHandle = spawn(process.execPath, ['--import', fixture, 'server.js'], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', ROOM_DATA_FILE: join(directory, 'rooms.json') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (processHandle.exitCode === null) {
      const exited = once(processHandle, 'exit');
      processHandle.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });
  const [ready] = await Promise.race([
    once(processHandle.stdout, 'data'),
    once(processHandle, 'exit').then(([code]) => {
      throw new Error('Test server exited before listening (code ' + code + ')');
    }),
  ]);
  const port = String(ready).match(/port (\d+)/)[1];
  const origin = 'http://127.0.0.1:' + port;
  async function call(path, body, key, status = 200) {
    const response = await fetch(origin + '/api/rooms' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(key ? { Authorization: 'Bearer ' + key } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }

  assert.equal((await fetch(origin)).status, 200);
  const host = await call('', { displayName: 'ホスト', roomName: '夜の勉強会' }, null, 201);
  const path = '/' + host.room.code;
  const guest = await call(path + '/join', { displayName: 'ゲスト' });
  assert.equal(guest.room.members.length, 2);
  assert.ok(guest.room.members.every(member => !Object.hasOwn(member, 'key')));
  await call(path, undefined, 'invalid', 403);
  await call(path + '/configure', {}, host.key, 409);
  await call(path + '/ready', { ready: true }, host.key);
  await call(path + '/ready', { ready: true }, guest.key);
  await call(path + '/configure', {}, guest.key, 403);
  await call(path + '/configure', {}, host.key);
  assert.equal((await call(path, undefined, guest.key)).phase, 'configuring');
  const started = await call(path + '/start', { minutes: 1, theme: 'woods' }, host.key);
  const other = await call(path, undefined, guest.key);
  assert.equal(other.me.status, 'focusing');
  assert.equal(other.startsAt, started.startsAt);
  assert.equal(other.endsAt, started.endsAt);
  assert.equal(other.theme, 'woods');
  await call(path + '/park', {}, guest.key, 409);
  await call(path + '/join', { displayName: '次の参加者' }, null, 409);

  await writeFile(clockPath, '65000');
  const complete = await call(path, undefined, guest.key);
  assert.equal(complete.me.status, 'complete');
  const again = await call(path + '/continue', {}, guest.key);
  assert.equal(again.phase, 'waiting');
  assert.equal(again.host, again.me.id);
  assert.deepEqual(again.members.map(person => person.ready), [false]);
  await call(path + '/park', {}, host.key);
  await call(path + '/join', { displayName: '次の参加者' });
  assert.equal((await call(path, undefined, guest.key)).members.length, 2);
  const returned = await call(path + '/return', {}, host.key);
  assert.equal(returned.me.status, 'waiting');
  assert.equal(returned.members.length, 3);
});
