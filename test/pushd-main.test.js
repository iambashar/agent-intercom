// The push daemon as a running process: the file watcher, claims left by another daemon, and shutdown.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(25)) if (fn()) return;
  assert.fail(`timed out waiting for ${what()}`);
}

// A mailbox, a Claude Code session named solo and an agy that logs its arguments, all in a temp dir of their own.
// Unix socket paths are capped near 104 bytes on macOS, so keep it under /tmp.
function fixture(t) {
  const tmp = fs.mkdtempSync('/tmp/am-');
  const mail = path.join(tmp, 'mail'), claude = path.join(tmp, 'claude'), sock = path.join(tmp, 's.sock');
  fs.mkdirSync(path.join(claude, 'sessions'), { recursive: true });
  const got = [];
  const server = net.createServer((c) => { c.on('data', (d) => got.push(String(d))); c.on('error', () => {}); }).listen(sock);
  const hash = crypto.createHash('sha256').update(sock).digest('hex');
  fs.writeFileSync(path.join(claude, 'sessions', '1.json'), JSON.stringify({ pid: process.pid, sessionId: 'aaaa', name: 'solo', messagingSocketPath: sock }));
  fs.writeFileSync(path.join(claude, 'sessions', `${process.pid}.${hash}.key`), JSON.stringify({ peerToken: 'tok' }));
  const agyLog = path.join(tmp, 'agy.log'), agy = path.join(tmp, 'agy');
  fs.writeFileSync(agy, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${agyLog}\necho '{"response":{}}'\n`, { mode: 0o755 });
  t.after(() => { server.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const dir = (...p) => { const d = path.join(mail, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  let n = 0;
  return {
    mail, dir,
    received: (body) => got.join('').split(`:\\n${body}\\n`).length - 1,
    agyCalls: () => { try { return fs.readFileSync(agyLog, 'utf8'); } catch { return ''; } },
    drop(to, body, suffix = '') {
      const id = `${Date.now()}-${++n}`, inbox = dir(to, 'inbox'), file = path.join(inbox, `${id}.json`);
      fs.writeFileSync(path.join(inbox, `.${id}.tmp`), JSON.stringify({ id, from: 'tester', to, body, reply_to: null }));
      fs.renameSync(path.join(inbox, `.${id}.tmp`), file + suffix);
      return { file, claimed: `${file}.pushing`, read: path.join(mail, to, 'read', `${id}.json`) };
    },
    // Starts the daemon and waits for its start-up line; `pre` is code to run first in the child.
    async daemon(env = {}, pre = '') {
      const code = `setTimeout(() => process.exit(99), 30000).unref(); ${pre}; require(${JSON.stringify(path.join(__dirname, '..', 'pushd.js'))}).main()`;
      const child = spawn(process.execPath, ['-e', code], {
        env: {
          ...process.env, HOME: tmp, AGENT_MAIL_DIR: mail, CLAUDE_CONFIG_DIR: claude, AGY_BIN: agy,
          CODEX_DAEMON_DIR: path.join(tmp, 'no-codex-daemon'), AGENT_MAIL_WATCH: '', ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const d = { child, out: '', exited: false };
      for (const s of [child.stdout, child.stderr]) s.on('data', (x) => { d.out += x; });
      child.on('close', () => { d.exited = true; });
      t.after(() => { if (!d.exited) child.kill('SIGKILL'); });
      await until(() => `start-up: ${d.out}`, () => d.exited || d.out.includes('pushd watching'));
      if (!d.exited) await wait(200);
      return d;
    },
  };
}
const DIRS = { AGENT_MAIL_WATCH: 'dirs' };

test('a running daemon pushes mail that was waiting and mail that arrives', async (t) => {
  const f = fixture(t);
  const waiting = f.drop('claude', 'early');
  const d = await f.daemon();
  await until(() => `the waiting mail: ${d.out}`, () => fs.existsSync(waiting.read));
  const m = f.drop('claude', 'late');
  await until(() => `the new mail: ${d.out}`, () => fs.existsSync(m.read));
  assert.deepStrictEqual([f.received('early'), f.received('late')], [1, 1]);
});

test('per-folder watching: existing, new and recreated inboxes', async (t) => {
  const f = fixture(t);
  f.dir('claude', 'inbox');
  const d = await f.daemon(DIRS);
  assert.match(d.out, /pushd watching \S+ \(3 folders\)\n/);
  const one = f.drop('claude', 'one');
  await until(() => `mail in an existing inbox: ${d.out}`, () => fs.existsSync(one.read));
  await wait(200);
  const two = f.drop('claude.solo', 'two');
  await until(() => `mail for a new agent folder: ${d.out}`, () => fs.existsSync(two.read));
  await wait(200);
  const three = f.drop('claude.solo', 'three');
  await until(() => `more mail for the new agent folder: ${d.out}`, () => fs.existsSync(three.read));
  await wait(200);
  fs.rmSync(path.join(f.mail, 'claude', 'inbox'), { recursive: true });
  await wait(200);
  f.dir('claude', 'inbox');
  await wait(400); // the scan that follows the new folder is over, so only a new watcher can see the next file
  const four = f.drop('claude', 'four');
  await until(() => `mail in a recreated inbox: ${d.out}`, () => fs.existsSync(four.read));
  assert.deepStrictEqual(['one', 'two', 'three', 'four'].map(f.received), [1, 1, 1, 1]);
});

test('per-folder watching: a new agy session gets the gemini mail that was waiting', async (t) => {
  const f = fixture(t);
  f.dir('gemini'); // no inbox yet
  const named = f.drop('gemini.job', 'for job');
  const d = await f.daemon(DIRS);
  const sessions = f.dir('gemini', 'sessions');
  await wait(500);
  const rec = { pid: process.pid, conversationId: 'conv-1', name: 'job', lsAddress: 'localhost:9', csrfToken: 'tok' };
  fs.writeFileSync(path.join(sessions, 'x.tmp'), JSON.stringify(rec));
  fs.renameSync(path.join(sessions, 'x.tmp'), path.join(sessions, `${process.pid}.json`));
  await until(() => `the waiting mail: ${d.out}`, () => fs.existsSync(named.read));
  assert.match(f.agyCalls(), /send-message\nconv-1\n/);
});

test('per-folder watching: read messages take no watches', async (t) => {
  const f = fixture(t);
  f.dir('claude', 'inbox');
  f.dir('gemini', 'sessions');
  f.dir('notes', 'inbox'); // not an agent the daemon can push to
  const read = f.dir('claude', 'read');
  for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(read, `${i}.json`), '{}');
  const d = await f.daemon(DIRS);
  assert.match(d.out, /\(5 folders\)\n/); // the root, claude, claude/inbox, gemini, gemini/sessions
});

test('per-folder watching: exits 1 when the mailbox is gone or no watch can be added', async (t) => {
  const f = fixture(t);
  f.dir('claude', 'inbox');
  const d = await f.daemon(DIRS);
  fs.rmSync(f.mail, { recursive: true });
  await until(() => `the exit: ${d.out}`, () => d.exited);
  assert.strictEqual(d.child.exitCode, 1);
  assert.match(d.out, /mail is gone/);

  f.dir('claude', 'inbox');
  const full = await f.daemon(DIRS, `require('fs').watch = () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); }`);
  await until(() => `the exit: ${full.out}`, () => full.exited);
  assert.strictEqual(full.child.exitCode, 1);
  assert.match(full.out, /ENOSPC.*fs\.inotify\.max_user_watches.*fs\.inotify\.max_user_instances/);
});

test('a failing recursive watch is reported with its own error', async (t) => {
  const f = fixture(t);
  for (const [code, hint] of [['EMFILE', false], ['ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', true]]) {
    const d = await f.daemon({ AGENT_MAIL_WATCH: 'recursive' }, `require('fs').watch = () => { throw Object.assign(new Error('nope'), { code: '${code}' }); }`);
    await until(() => `the exit: ${d.out}`, () => d.exited);
    assert.strictEqual(d.child.exitCode, 1);
    assert.match(d.out, new RegExp(code));
    assert.strictEqual(/Node 20 or newer/.test(d.out), hint, d.out);
  }
});

test('a claim another daemon may still be working on is left alone until it is stale', async (t) => {
  const f = fixture(t);
  const m = f.drop('claude', 'claimed', '.pushing');
  fs.utimesSync(m.claimed, 1, 1); // sent long ago, claimed just now
  const d = await f.daemon({ AGENT_MAIL_CLAIM_STALE_MS: '2000' });
  assert.ok(fs.existsSync(m.claimed), `the young claim was taken: ${d.out}`);
  assert.strictEqual(f.received('claimed'), 0);
  await until(() => `the stale claim: ${d.out}`, () => fs.existsSync(m.read));
  assert.strictEqual(f.received('claimed'), 1);
  assert.ok(!fs.existsSync(m.claimed));
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`${signal} lets a push in flight finish, so the next daemon does not repeat it`, async (t) => {
    const f = fixture(t);
    f.dir('claude', 'inbox');
    const d = await f.daemon();
    const m = f.drop('claude', 'once');
    await until(() => `the push: ${d.out}`, () => f.received('once'));
    d.child.kill(signal); // the daemon waits 300 ms before it moves the file
    const late = f.drop('claude', 'after the signal');
    await until(() => `the exit: ${d.out}`, () => d.exited);
    assert.strictEqual(d.child.exitCode, 0);
    assert.ok(fs.existsSync(m.read) && !fs.existsSync(m.claimed), d.out);
    assert.ok(fs.existsSync(late.file), 'nothing new is started after the signal');

    const next = await f.daemon({ AGENT_MAIL_CLAIM_STALE_MS: '0' });
    await until(() => `the later mail: ${next.out}`, () => fs.existsSync(late.read));
    assert.deepStrictEqual([f.received('once'), f.received('after the signal')], [1, 1]);
    next.child.kill(signal);
    await until(() => 'the exit of an idle daemon', () => next.exited, 1000);
    assert.strictEqual(next.child.exitCode, 0);
  });
}

test('shutdown waits at most 3 s for a push, and not at all after a second signal', async (t) => {
  const f = fixture(t);
  const sessions = f.dir('gemini', 'sessions');
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, conversationId: 'conv-1' }));
  for (const [signals, min, max] of [[1, 2500, 4500], [2, 0, 1500]]) {
    const m = f.drop('gemini', 'slow');
    // A push that never ends, without leaving a real process behind.
    const d = await f.daemon({}, "require('child_process').execFile = () => {}");
    await until(() => `the claim: ${d.out}`, () => fs.existsSync(m.claimed));
    const start = Date.now();
    for (let i = 0; i < signals; i++) { d.child.kill('SIGTERM'); await wait(100); }
    await until(() => `the exit: ${d.out}`, () => d.exited);
    const took = Date.now() - start;
    assert.ok(took >= min && took < max, `took ${took} ms`);
    assert.strictEqual(d.child.exitCode, 0);
    assert.ok(fs.existsSync(m.claimed)); // for the next daemon to put back
    fs.rmSync(m.claimed);
  }
});

test('a mailbox the daemon creates is private; an existing one keeps its mode', async (t) => {
  const f = fixture(t);
  const mode = () => fs.statSync(f.mail).mode & 0o777;
  await f.daemon();
  assert.strictEqual(mode(), 0o700);
  fs.chmodSync(f.mail, 0o755);
  await f.daemon();
  assert.strictEqual(mode(), 0o755);
});
