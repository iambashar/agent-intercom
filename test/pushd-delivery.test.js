// Delivery and routing edge cases of the push daemon, with short timeouts and retry intervals.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Unix socket paths are capped near 104 bytes on macOS, so keep the fixture under /tmp.
const tmp = fs.mkdtempSync('/tmp/am-');
const MAIL = path.join(tmp, 'mail');
const CLAUDE = path.join(tmp, 'claude');
const AGY_SESSIONS = path.join(MAIL, 'gemini', 'sessions');
fs.mkdirSync(path.join(CLAUDE, 'sessions'), { recursive: true });
fs.mkdirSync(AGY_SESSIONS, { recursive: true });
fs.mkdirSync(path.join(tmp, 'realhome'));
fs.symlinkSync(path.join(tmp, 'realhome'), path.join(tmp, 'home'));

// Fake agy: records the conversation id of each send, then runs AGY_DO (shell) when that file exists.
const AGY_CALLS = path.join(tmp, 'agy.calls');
const AGY_DO = path.join(tmp, 'agy.do');
const AGY = path.join(tmp, 'agy');
fs.writeFileSync(AGY, `#!/bin/sh\necho "$3" >> ${AGY_CALLS}\nif [ -f ${AGY_DO} ]; then . ${AGY_DO}; fi\necho '{"response":{}}'\n`, { mode: 0o755 });

Object.assign(process.env, {
  HOME: path.join(tmp, 'home'),
  AGENT_MAIL_DIR: MAIL,
  CLAUDE_CONFIG_DIR: CLAUDE,
  AGY_BIN: AGY,
  CODEX_DAEMON_DIR: path.join(tmp, 'no-codex-daemon'),
  AGENT_MAIL_RETRY_MS: '100',
  AGENT_MAIL_AGY_TIMEOUT_MS: '1000',
  AGENT_MAIL_CODEX_TIMEOUT_MS: '500',
});
const { scan, claims } = require('../pushd.js');
const { fakeDaemon, send } = require('./fake-codex.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const agyCalls = () => (fs.existsSync(AGY_CALLS) ? fs.readFileSync(AGY_CALLS, 'utf8').trim().split('\n') : []);

// Writes a message file; `raw` replaces its whole content.
function drop(to, body, { raw, ...extra } = {}) {
  const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const file = path.join(MAIL, to, 'inbox', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, raw ?? JSON.stringify({ id, from: 'tester', to, body, reply_to: null, ...extra }));
  return { id, file, read: path.join(MAIL, to, 'read', `${id}.json`) };
}

function agySession(t, rec, pid = process.pid) {
  const file = path.join(AGY_SESSIONS, `${pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid, lsAddress: 'localhost:9', csrfToken: 'tok', updatedAt: 1, ...rec }));
  t.after(() => fs.rmSync(file, { force: true }));
}

function claudeSession(t, name, sessionId, updatedAt, dir = CLAUDE) {
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  const sock = path.join(tmp, `${name}.sock`);
  const got = [];
  const server = net.createServer((c) => c.on('data', (d) => got.push(String(d)))).listen(sock);
  const hash = crypto.createHash('sha256').update(sock).digest('hex');
  const reg = path.join(dir, 'sessions', `${crypto.randomInt(1e9)}.json`);
  fs.writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId, name, messagingSocketPath: sock, statusUpdatedAt: updatedAt }));
  fs.writeFileSync(path.join(dir, 'sessions', `${process.pid}.${hash}.key`), JSON.stringify({ peerToken: 'tok' }));
  t.after(() => { server.close(); fs.rmSync(reg); });
  return got;
}

// Collects the daemon's log lines (without the timestamp) for the rest of the test.
function captureLog(t) {
  const lines = [];
  const orig = console.log;
  console.log = (_ts, ...a) => lines.push(a.join(' '));
  t.after(() => { console.log = orig; });
  return lines;
}

// Every test starts with empty inboxes and a well-behaved agy.
test.beforeEach(() => {
  for (const n of fs.readdirSync(MAIL)) if (n !== 'gemini') fs.rmSync(path.join(MAIL, n), { recursive: true });
  for (const d of ['inbox', 'read']) fs.rmSync(path.join(MAIL, 'gemini', d), { recursive: true, force: true });
  fs.rmSync(AGY_CALLS, { force: true });
  fs.rmSync(AGY_DO, { force: true });
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('an unreadable inbox file is logged once, left alone and does not stop the others', async (t) => {
  const got = claudeSession(t, 'solo', 'aaaa', 1);
  const lines = captureLog(t);
  const bad = [
    drop('claude', { toString: 0, valueOf: 0 }),
    ...['"hi"', '5', '[]', '{}', '{"id":"x"', 'null'].map((raw) => drop('claude', '', { raw })),
  ];
  const good = drop('claude', 'the good one', { reply_to: { toString: 0 }, cwd: 5 });
  await scan('claude');
  await scan('claude');
  assert.ok(fs.existsSync(good.read));
  assert.match(got.join(''), /from tester:\\nthe good one/);
  assert.ok(!got.join('').includes('undefined'));
  for (const b of bad) {
    assert.ok(fs.existsSync(b.file));
    assert.strictEqual(lines.filter((l) => l.includes(path.basename(b.file))).length, 1, lines.join('\n'));
  }
  // Corrected in place: looked at again.
  fs.writeFileSync(bad[1].file, JSON.stringify({ id: bad[1].id, from: 'tester', body: 'fixed' }));
  await scan('claude');
  assert.ok(fs.existsSync(bad[1].read));
});

test('a FIFO in an inbox does not block the daemon', (t) => {
  const file = path.join(MAIL, 'claude', 'inbox', '1-fifo.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (spawnSync('mkfifo', [file]).status !== 0) return t.skip('no mkfifo');
  // In a child, because a blocking read would hang this process too.
  const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../pushd.js'))}).scan('claude').then(() => console.log('scanned'))`],
    { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' });
  assert.match(r.stdout, /1-fifo\.json -> claude: not a regular file[^]*scanned/);
});

// ---- Codex: a fake daemon whose handlers can also stay silent (return undefined) or drop the connection ----
let codexN = 0;
const DROP = Symbol('drop');
function fakeCodex(t, handlers) {
  const dir = path.join(tmp, `codex${++codexN}`);
  fs.mkdirSync(dir);
  const calls = [];
  const d = fakeDaemon(path.join(dir, 'sock'), (m, c) => {
    if (m.id == null) return;
    calls.push(m);
    const r = m.method === 'initialize' ? { result: {} } : handlers[m.method]?.(m.params);
    if (r === DROP) c.destroy();
    else if (r) send(c, { id: m.id, ...r });
  });
  const before = process.env.CODEX_DAEMON_DIR;
  process.env.CODEX_DAEMON_DIR = dir;
  t.after(() => { process.env.CODEX_DAEMON_DIR = before; d.close(); });
  return (method) => calls.filter((c) => c.method === method);
}
const thread = (id, extra) => ({ result: { thread: { id, ephemeral: false, updatedAt: 1, status: { type: 'idle' }, ...extra } } });
const loaded = (...ids) => () => ({ result: { data: ids } });
const STARTED = { result: { turn: { id: 'turn-1', status: 'inProgress' } } };

test('an agy push that times out is not repeated, and the mail stays readable', async (t) => {
  const lines = captureLog(t);
  agySession(t, { conversationId: 'conv-1' });
  fs.writeFileSync(AGY_DO, 'exec sleep 5\n');
  const m = drop('gemini', 'slow');
  await scan('gemini');
  await scan('gemini');
  await wait(300);
  await scan('gemini');
  assert.deepStrictEqual(agyCalls(), ['conv-1']);
  assert.ok(fs.existsSync(m.file) && !fs.existsSync(`${m.file}.pushing`) && !fs.existsSync(m.read));
  const mine = lines.filter((l) => l.includes(m.id));
  assert.strictEqual(mine.length, 1, lines.join('\n'));
  assert.match(mine[0], /outcome unknown \(agentapi: timed out after 1s\)/);
});

test('an agy that ignores SIGTERM cannot hold up the queue', async (t) => {
  captureLog(t);
  agySession(t, { conversationId: 'conv-1' });
  fs.writeFileSync(AGY_DO, `exec ${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 5000)'\n`);
  const m = drop('gemini', 'stuck');
  const start = Date.now();
  await scan('gemini');
  assert.ok(Date.now() - start < 3000, `the scan took ${Date.now() - start} ms`);
  assert.ok(fs.existsSync(m.file) && !fs.existsSync(`${m.file}.pushing`));
});

for (const [method, status] of [['turn/start', 'idle'], ['turn/steer', 'active']]) {
  test(`a Codex connection dropped after ${method} is not pushed again`, async (t) => {
    const lines = captureLog(t);
    const calls = fakeCodex(t, {
      'thread/loaded/list': loaded('thr-1'),
      'thread/read': () => thread('thr-1', { status: { type: status } }),
      'thread/turns/list': () => ({ result: { data: [{ id: 'turn-1', status: 'inProgress' }] } }),
      [method]: () => DROP,
    });
    const m = drop('codex', 'dropped');
    await scan('codex');
    await scan('codex');
    await wait(300);
    await scan('codex');
    assert.strictEqual(calls('turn/start').length + calls('turn/steer').length, 1);
    assert.ok(fs.existsSync(m.file) && !fs.existsSync(`${m.file}.pushing`));
    assert.strictEqual(lines.filter((l) => /outcome unknown/.test(l)).length, 1, lines.join('\n'));
  });
}

test('a push that keeps failing is retried at growing intervals', async (t) => {
  const times = [];
  const orig = console.log;
  console.log = (_ts, ...a) => { if (/push failed/.test(a.join(' '))) times.push(Date.now()); };
  t.after(() => { console.log = orig; });
  agySession(t, { conversationId: 'conv-1' });
  fs.writeFileSync(AGY_DO, 'exit 3\n');
  const m = drop('gemini', 'never');
  await scan('gemini');
  await wait(1300);
  fs.rmSync(m.file); // ends the retries
  const gaps = times.slice(1).map((x, i) => x - times[i]);
  assert.ok(gaps.length >= 2 && gaps.length <= 3, `gaps: ${gaps}`);
  gaps.forEach((g, i) => assert.ok(g >= 100 * 2 ** i, `gaps: ${gaps}`));
});

test('a failed agy push does not put the message body in the log', async (t) => {
  const lines = captureLog(t);
  agySession(t, { conversationId: 'conv-1' });
  fs.writeFileSync(AGY_DO, 'echo "bad token" >&2; exit 3\n');
  const m = drop('gemini', 'MARKER');
  const nul = drop('gemini', 'MARKER\0');
  await scan('gemini');
  fs.rmSync(m.file);
  fs.rmSync(nul.file);
  const line = (x) => lines.find((l) => l.startsWith(x.id));
  assert.match(line(m), /push failed, retry in 0\.1s: agentapi: exit code 3: bad token$/);
  assert.match(line(nul), /push failed/);
  assert.ok(!lines.join('\n').includes('MARKER'), lines.join('\n'));
});

test('waiting mail is logged once, with the session that was asked for', async (t) => {
  const lines = captureLog(t);
  const ROUTES = path.join(MAIL, 'routes.json');
  t.after(() => fs.rmSync(ROUTES, { force: true }));
  const m = drop('claude', 'waiting');
  for (let i = 0; i < 3; i++) await scan('claude');
  assert.deepStrictEqual(lines, [`${m.id} -> claude: no live session, left in inbox`]);
  // A new reason is worth a new line.
  fs.writeFileSync(ROUTES, '{"claude":"api"}');
  for (let i = 0; i < 3; i++) await scan('claude');
  assert.deepStrictEqual(lines.slice(1), [`${m.id} -> claude: no live session named "api" (from routes.json), left in inbox`]);
  const m2 = drop('claude.web', 'waiting');
  await scan('claude.web');
  assert.strictEqual(lines[2], `${m2.id} -> claude.web: no live session named "web" (from the address), left in inbox`);
});

test('an unusable routes.json is ignored with one warning', async (t) => {
  const got = claudeSession(t, 'solo', 'aaaa', 1);
  const lines = captureLog(t);
  const ROUTES = path.join(MAIL, 'routes.json');
  t.after(() => fs.rmSync(ROUTES, { force: true }));
  for (const [i, content] of ['null', '{"claude": '].entries()) {
    fs.writeFileSync(ROUTES, content);
    const ms = [drop('claude', 'a'), drop('claude', 'b')];
    await scan('claude');
    assert.ok(ms.every((m) => fs.existsSync(m.read)), lines.join('\n'));
    assert.strictEqual(lines.filter((l) => /routes\.json/.test(l)).length, i + 1, lines.join('\n'));
  }
  assert.ok(got.length);
});

test('an exact session name wins over a more recent session with that id prefix', async (t) => {
  const named = claudeSession(t, 'fe', 'aaaa', 1);
  const byId = claudeSession(t, 'other', 'fe12', 2);
  const m = drop('claude.fe', 'by name');
  await scan('claude.fe');
  assert.ok(fs.existsSync(m.read));
  assert.strictEqual(byId.length, 0);
  assert.match(named.join(''), /by name/);

  agySession(t, { conversationId: 'conv-1', name: 'fe', updatedAt: 1 });
  agySession(t, { conversationId: 'fe34', name: 'other', updatedAt: 2 }, process.ppid);
  drop('gemini.fe', 'by name');
  await scan('gemini.fe');
  assert.deepStrictEqual(agyCalls(), ['conv-1']);
});

test('agy session records without a usable pid or conversation id are ignored', async (t) => {
  agySession(t, { conversationId: 'conv-1', name: 'good', updatedAt: 1 });
  agySession(t, { name: 'broken', updatedAt: 2 }, process.ppid);
  const noPid = path.join(AGY_SESSIONS, 'x.json');
  fs.writeFileSync(noPid, '{"conversationId":"conv-x","updatedAt":3}');
  t.after(() => fs.rmSync(noPid, { force: true }));
  const m = drop('gemini', 'plain');
  const m2 = drop('gemini.good', 'named');
  await scan('gemini');
  await scan('gemini.good');
  assert.deepStrictEqual(agyCalls(), ['conv-1', 'conv-1']);
  assert.ok(fs.existsSync(m.read) && fs.existsSync(m2.read));
  assert.ok(fs.existsSync(noPid) && fs.existsSync(path.join(AGY_SESSIONS, `${process.ppid}.json`)), 'not deleted');
});

test('mail pushed but not movable to read/ is reported as such and not pushed again', async (t) => {
  const lines = captureLog(t);
  agySession(t, { conversationId: 'conv-1' });
  const m = drop('gemini', 'once');
  fs.writeFileSync(path.join(MAIL, 'gemini', 'read'), 'not a directory');
  await scan('gemini');
  assert.match(lines[0], /pushed into agy conversation conv-1 .*the file could not be moved to read\/: EEXIST/);
  assert.strictEqual(claims.size, 0);
  // Even when another daemon puts the claim back.
  fs.renameSync(`${m.file}.pushing`, m.file);
  await scan('gemini');
  await wait(200);
  assert.deepStrictEqual(agyCalls(), ['conv-1']);
  assert.strictEqual(lines.length, 1, lines.join('\n'));
});

test('a file is in the claims set while it is being pushed', async (t) => {
  agySession(t, { conversationId: 'conv-1' });
  fs.writeFileSync(AGY_DO, 'sleep 0.3\n');
  const m = drop('gemini', 'in flight');
  const done = scan('gemini');
  await wait(100);
  assert.deepStrictEqual([...claims], [`${m.file}.pushing`]);
  await done;
  assert.strictEqual(claims.size, 0);
});

test('a home directory that is a symlink is not a project under its real path either', async (t) => {
  const home = fs.realpathSync(process.env.HOME);
  assert.notStrictEqual(home, process.env.HOME);
  agySession(t, { conversationId: 'in-home', cwd: home, updatedAt: 1 });
  agySession(t, { conversationId: 'recent', cwd: '/work/x', updatedAt: 2 }, process.ppid);
  drop('gemini', 'hi', { cwd: path.join(home, 'project') });
  await scan('gemini');
  assert.deepStrictEqual(agyCalls(), ['recent']);
});

// ---- Codex lookups ----
test('a Codex thread that never answers does not hold up mail for another thread', async (t) => {
  const lines = captureLog(t);
  const calls = fakeCodex(t, {
    'thread/loaded/list': loaded('hung-1', 'ok-1'),
    'thread/read': (p) => (p.threadId === 'ok-1' ? thread('ok-1') : undefined),
    'turn/start': () => STARTED,
  });
  const m = drop('codex.ok', 'addressed');
  await scan('codex.ok');
  assert.ok(fs.existsSync(m.read), lines.join('\n'));
  assert.deepStrictEqual(calls('thread/read').map((c) => c.params.threadId), ['ok-1']);
  // Without a thread in the address, the hung one is skipped after its timeout.
  const m2 = drop('codex', 'anyone');
  await scan('codex');
  assert.ok(fs.existsSync(m2.read), lines.join('\n'));
  assert.ok(lines.some((l) => /codex thread\/read hung-1 failed: .*timed out/.test(l)), lines.join('\n'));
});

test('turn/start is still tried when the turn lookup never answers', async (t) => {
  const lines = captureLog(t);
  fakeCodex(t, {
    'thread/loaded/list': loaded('thr-1'),
    'thread/read': () => thread('thr-1', { status: { type: 'active' } }),
    'turn/start': () => STARTED,
    'thread/turns/list': () => undefined,
  });
  const m = drop('codex', 'busy');
  await scan('codex');
  assert.ok(fs.existsSync(m.read), lines.join('\n'));
});

test('Codex lookup errors are failed pushes, not "no live session"', async (t) => {
  const lines = captureLog(t);
  const boom = () => ({ error: { code: -32603, message: 'boom' } });
  const handlers = { 'thread/loaded/list': boom, 'thread/read': boom, 'turn/start': () => STARTED };
  fakeCodex(t, handlers);
  const m = drop('codex', 'retry me');
  await scan('codex');
  assert.match(lines.at(-1), /push failed, retry in 0\.1s: codex thread\/loaded\/list: boom/);
  handlers['thread/loaded/list'] = loaded('thr-1');
  await wait(110);
  await scan('codex');
  assert.match(lines.at(-1), /push failed, retry in 0\.2s: codex: none of the 1 loaded threads could be read/);
  handlers['thread/read'] = () => thread('thr-1');
  for (let i = 0; i < 50 && !fs.existsSync(m.read); i++) await wait(50); // its own retry timer delivers it
  assert.ok(fs.existsSync(m.read), lines.join('\n'));
});

test('a Codex daemon that does not answer is logged once, also behind a dead socket', async (t) => {
  const lines = captureLog(t);
  const dir = path.join(tmp, 'codex-hung');
  fs.mkdirSync(dir);
  const d = fakeDaemon(path.join(dir, 'live'), () => {}); // never answers initialize
  fs.writeFileSync(path.join(dir, 'live.lock'), '');
  const dead = path.join(dir, 'dead'); // refuses connections: its process was killed without cleaning up
  spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(dead)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  const before = process.env.CODEX_DAEMON_DIR;
  process.env.CODEX_DAEMON_DIR = dir;
  t.after(() => { process.env.CODEX_DAEMON_DIR = before; d.close(); });
  drop('codex', 'hello?');
  await scan('codex');
  await scan('codex');
  assert.strictEqual(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /codex daemon not usable: codex initialize timed out/);
  assert.match(lines[1], /no live session, left in inbox/);
});

test('sessions of another Claude profile get only mail that names the profile or the session', async (t) => {
  const main = claudeSession(t, 'local', 'aaaa', 1); // a session name equal to the profile name
  const other = claudeSession(t, 'some title', 'bbbb', 9, `${CLAUDE}-local`);
  const lines = captureLog(t);
  drop('claude', 'plain'); // the profile's session is more recent, but was not asked for
  drop('claude.local', 'by profile');
  drop('claude.bbbb', 'by id');
  for (const n of ['claude', 'claude.local', 'claude.bbbb']) await scan(n);
  const bodies = (got) => ['plain', 'by profile', 'by id'].filter((b) => got.join('').includes(`:\\n${b}\\n`));
  assert.deepStrictEqual(bodies(main), ['plain']);
  assert.deepStrictEqual(bodies(other), ['by profile', 'by id']);
  assert.match(lines.join('\n'), /claude session some title \(profile local, pid \d+\)/);
});

test('mail that names no session waits when only another profile is open', async (t) => {
  const other = claudeSession(t, 'some title', 'bbbb', 9, `${CLAUDE}-local`);
  const m = drop('claude', 'plain');
  await scan('claude');
  assert.ok(fs.existsSync(m.file) && !other.length);
});
