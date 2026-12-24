const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { session, daemonSocks, foreignDir } = require('../codex-ws.js');
const { fakeDaemon, frame, send } = require('./fake-codex.js');

const tmp = fs.mkdtempSync('/tmp/am-ws-');
let n = 0;

const dsock = () => path.join(tmp, `d${++n}.sock`);

test('reassembles a reply split across WebSocket fragments', async () => {
  const d = fakeDaemon(dsock(), (m, c) => {
    if (m.method === 'initialize') return send(c, { id: m.id, result: {} });
    if (m.method !== 'thread/loaded/list') return;
    const text = JSON.stringify({ id: m.id, result: { data: ['t'.repeat(300)] } });
    c.write(frame(1, text.slice(0, 100), false));
    c.write(frame(9, 'ping')); // control frames may arrive between fragments
    c.write(frame(0, text.slice(100, 200), false));
    c.write(frame(0, text.slice(200), true));
  });
  const s = await session({ sock: d.sock });
  const r = await s.call('thread/loaded/list', {});
  assert.strictEqual(r.result.data[0].length, 300);
  s.close();
  d.close();
});

test('a dropped connection rejects pending calls instead of hanging', async () => {
  const d = fakeDaemon(dsock(), (m, c) => {
    if (m.method === 'initialize') return send(c, { id: m.id, result: {} });
    c.destroy(); // daemon restarts mid-request
  });
  const s = await session({ sock: d.sock });
  await assert.rejects(s.call('thread/loaded/list', {}), /closed/);
  d.close();
});

test('a call with no reply times out', async () => {
  const d = fakeDaemon(dsock(), (m, c) => { if (m.method === 'initialize') send(c, { id: m.id, result: {} }); });
  const s = await session({ sock: d.sock, timeoutMs: 200 });
  await assert.rejects(s.call('thread/loaded/list', {}), /timed out/);
  s.close();
  d.close();
});

test('session() skips daemon sockets that close the connection', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'dd-'));
  // Tried first because it has the lock file, but drops every connection like a stale or helper socket.
  const stale = net.createServer((c) => c.destroy()).listen(path.join(dir, 'a'));
  fs.writeFileSync(path.join(dir, 'a.lock'), '');
  const live = fakeDaemon(path.join(dir, 'b'), (m, c) => { if (m.id != null) send(c, { id: m.id, result: { data: ['ok'] } }); });
  process.env.CODEX_DAEMON_DIR = dir;
  try {
    const s = await session();
    assert.deepStrictEqual((await s.call('thread/loaded/list', {})).result.data, ['ok']);
    s.close();
  } finally {
    delete process.env.CODEX_DAEMON_DIR;
    stale.close();
    live.close();
  }
});

test('a socket that never answers the upgrade fails within timeoutMs', { timeout: 5000 }, async (t) => {
  const sock = dsock(), conns = [];
  const silent = net.createServer((c) => conns.push(c)).listen(sock);
  t.after(() => { for (const c of conns) c.destroy(); silent.close(); });
  const t0 = Date.now();
  await assert.rejects(session({ sock, timeoutMs: 200 }), /timed out/);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
});

test('a server request with the id of a pending call is not taken as its reply', async (t) => {
  const d = fakeDaemon(dsock(), (m, c) => {
    if (m.method === 'initialize') return send(c, { id: m.id, result: {} });
    if (m.method !== 'turn/start') return;
    send(c, { id: m.id, method: 'item/commandExecution/requestApproval', params: {} });
    send(c, { id: m.id, error: { code: -32600, message: 'turn rejected' } });
  });
  t.after(() => d.close());
  const s = await session({ sock: d.sock, timeoutMs: 1000 });
  t.after(() => s.close());
  assert.strictEqual((await s.call('turn/start', {})).error?.message, 'turn rejected');
});

test('a null frame is ignored', async (t) => {
  const d = fakeDaemon(dsock(), (m, c) => { if (m.id != null) { send(c, null); send(c, { id: m.id, result: { ok: true } }); } });
  t.after(() => d.close());
  const s = await session({ sock: d.sock, timeoutMs: 1000 });
  t.after(() => s.close());
  assert.strictEqual((await s.call('thread/loaded/list', {})).result.ok, true);
});

test('a call after the daemon closed rejects at once and says it was not sent', async (t) => {
  let conn;
  const d = fakeDaemon(dsock(), (m, c) => { conn = c; if (m.method === 'initialize') send(c, { id: m.id, result: {} }); });
  t.after(() => d.close());
  const s = await session({ sock: d.sock, timeoutMs: 2000 });
  const pending = s.call('thread/loaded/list', {});
  setTimeout(() => conn.destroy(), 50);
  await assert.rejects(pending, (e) => /closed/.test(e.message) && !('sent' in e)); // written, so the outcome is unknown
  await assert.rejects(s.call('turn/start', {}), (e) => /closed/.test(e.message) && e.sent === false);
});

test('close() destroys the socket even if the daemon keeps its side open', async (t) => {
  const conns = [];
  const d = fakeDaemon(dsock(), (m, c) => { conns.push(c); if (m.method === 'initialize') send(c, { id: m.id, result: {} }); }, { allowHalfOpen: true });
  t.after(() => { for (const c of conns) c.destroy(); d.close(); });
  const create = t.mock.method(net, 'createConnection');
  const s = await session({ sock: d.sock });
  const client = create.mock.calls[0].result;
  s.close();
  for (let i = 0; i < 40 && !client.destroyed; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(client.destroyed, 'client socket still open 2 s after close()');
});

test('session() moves on when a socket answers initialize with an error', async (t) => {
  const dir = fs.mkdtempSync(path.join(tmp, 'dd-'));
  const bad = fakeDaemon(path.join(dir, 'a'), (m, c) => { if (m.id != null) send(c, { id: m.id, error: { code: -32600, message: 'not an app-server' } }); });
  fs.writeFileSync(path.join(dir, 'a.lock'), ''); // tried first
  const live = fakeDaemon(path.join(dir, 'b'), (m, c) => { if (m.id != null) send(c, { id: m.id, result: { data: ['ok'] } }); });
  process.env.CODEX_DAEMON_DIR = dir;
  t.after(() => { delete process.env.CODEX_DAEMON_DIR; bad.close(); live.close(); });
  const s = await session();
  t.after(() => s.close());
  assert.deepStrictEqual((await s.call('thread/loaded/list', {})).result?.data, ['ok']);
  await assert.rejects(session({ sock: path.join(dir, 'a') }), /not an app-server/);
});

test('a daemon directory must be a real directory owned by this user', () => {
  const real = fs.mkdtempSync(path.join(tmp, 'own-'));
  const link = path.join(tmp, 'own-link');
  fs.symlinkSync(real, link);
  const uid = fs.lstatSync(real).uid;
  assert.strictEqual(foreignDir(fs.lstatSync(real), uid), null);
  assert.match(foreignDir(fs.lstatSync(real), uid + 1), /another user/);
  assert.match(foreignDir(fs.lstatSync(link), uid), /not a directory/);
});

test('the default daemon directory is refused when another user owns it, CODEX_DAEMON_DIR is not', (t) => {
  // A made-up uid: its /tmp/codex-daemon-<uid> is created here, by a different (the real) user.
  const uid = 4000000000 + process.pid;
  t.mock.method(process, 'getuid', () => uid);
  const dir = `/tmp/codex-daemon-${uid}`;
  fs.mkdirSync(dir);
  const saved = process.env.CODEX_DAEMON_DIR;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.CODEX_DAEMON_DIR; else process.env.CODEX_DAEMON_DIR = saved;
  });
  fs.writeFileSync(path.join(dir, 'planted'), '');
  delete process.env.CODEX_DAEMON_DIR;
  assert.throws(() => daemonSocks(), /no codex app-server daemon.*another user/);
  process.env.CODEX_DAEMON_DIR = dir;
  assert.deepStrictEqual(daemonSocks(), [path.join(dir, 'planted')]);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
