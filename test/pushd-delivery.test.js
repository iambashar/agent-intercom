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
const { scan } = require('../pushd.js');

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

function claudeSession(t, name, sessionId, updatedAt) {
  const sock = path.join(tmp, `${name}.sock`);
  const got = [];
  const server = net.createServer((c) => c.on('data', (d) => got.push(String(d)))).listen(sock);
  const hash = crypto.createHash('sha256').update(sock).digest('hex');
  const reg = path.join(CLAUDE, 'sessions', `${crypto.randomInt(1e9)}.json`);
  fs.writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId, name, messagingSocketPath: sock, statusUpdatedAt: updatedAt }));
  fs.writeFileSync(path.join(CLAUDE, 'sessions', `${process.pid}.${hash}.key`), JSON.stringify({ peerToken: 'tok' }));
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
