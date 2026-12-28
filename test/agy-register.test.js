const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'agy-register.sh');

// Runs the script under a process named agy (a symlink to node). Stdin is held open, as agy's shell tool does, unless
// `input` is given (hook mode).
function register(t, env, { cwd, args = [], script = SCRIPT, input } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-register-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agy = path.join(dir, 'agy');
  fs.symlinkSync(process.execPath, agy);
  const code = `const c = require('child_process').spawn('/bin/sh', ${JSON.stringify([script, ...args])}, { stdio: ['pipe', 'inherit', 'inherit'] });
    ${input === undefined ? '' : `c.stdin.end(${JSON.stringify(input)});`}
    const k = setTimeout(() => { c.kill('SIGKILL'); process.exit(99); }, 8000);
    c.on('exit', (s) => { clearTimeout(k); process.exit(s); });`;
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('ANTIGRAVITY_') || k.startsWith('AGENT_MAIL_')) delete base[k];
  const r = spawnSync(agy, ['-e', code], { encoding: 'utf8', cwd, env: { ...base, AGENT_MAIL_DIR: dir, ...env } });
  const sessions = path.join(dir, 'gemini', 'sessions');
  const files = fs.existsSync(sessions) ? fs.readdirSync(sessions) : [];
  const done = files.find((f) => f.endsWith('.json'));
  const record = done && JSON.parse(fs.readFileSync(path.join(sessions, done), 'utf8'));
  return { ...r, files, record, name: record?.name };
}

// A temp folder holding an executable python3 that always fails, to put first on PATH.
function brokenPython(t) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nopy-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}

// The text of the step that hook mode injects.
const asked = (r) => JSON.parse(r.stdout).injectSteps[0].systemMessage.systemMessage;

const full = { ANTIGRAVITY_CSRF_TOKEN: 'tok', ANTIGRAVITY_CONVERSATION_ID: 'conv', ANTIGRAVITY_LS_ADDRESS: 'localhost:9' };

test('agy-register.sh registers the agy process above it', (t) => {
  const r = register(t, full);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(r.files, [`${r.pid}.json`]);
});

for (const missing of ['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_LS_ADDRESS']) {
  test(`agy-register.sh fails instead of hanging without ${missing}`, (t) => {
    const r = register(t, { ...full, [missing]: '' });
    assert.strictEqual(r.status, 1, r.stderr);
    assert.match(r.stderr, /is not set/);
    assert.deepStrictEqual(r.files, []);
  });
}

test('agy-register.sh cleans up a given name so mail_send can address it', (t) => {
  assert.strictEqual(register(t, full, { args: ['API Server'] }).name, 'api-server');
  assert.strictEqual(register(t, { ...full, AGENT_MAIL_SESSION_NAME: 'a/b' }).name, 'a-b');
});

test('agy-register.sh names a session after its repository, worktree parent, submodule or directory', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-names-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
  };
  const sub = path.join(root, 'sub'), repo = path.join(root, 'My Repo'), wt = path.join(root, 'wt'), plain = path.join(root, 'plain dir');
  for (const d of [sub, repo, plain]) fs.mkdirSync(d);
  for (const d of [sub, repo]) { git(d, 'init', '-q'); git(d, 'commit', '-q', '--allow-empty', '-m', 'x'); }
  git(repo, 'submodule', '--quiet', 'add', sub, 'vendor/sub');
  git(repo, 'worktree', 'add', '-q', wt);
  assert.strictEqual(register(t, full, { cwd: repo }).name, 'my-repo');
  assert.strictEqual(register(t, full, { cwd: wt }).name, 'my-repo');
  assert.strictEqual(register(t, full, { cwd: path.join(repo, 'vendor', 'sub') }).name, 'sub');
  assert.strictEqual(register(t, full, { cwd: plain }).name, 'plain-dir');
});

test('agy-register.sh does not report a registration when python3 fails', (t) => {
  const r = register(t, { ...full, PATH: brokenPython(t) });
  assert.strictEqual(r.status, 1, r.stdout);
  assert.doesNotMatch(r.stdout, /registered/);
  assert.match(r.stderr, /^agy-register: python3 failed/m);
  assert.deepStrictEqual(r.files, []);
});

test('agy-register.sh does not report a registration when the sessions folder is not writable', { skip: process.getuid?.() === 0 && 'root can write anywhere' }, (t) => {
  const mail = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ro-'));
  const sessions = path.join(mail, 'gemini', 'sessions');
  t.after(() => { fs.chmodSync(sessions, 0o700); fs.rmSync(mail, { recursive: true, force: true }); });
  fs.mkdirSync(sessions, { recursive: true });
  fs.chmodSync(sessions, 0o500);
  const r = register(t, { ...full, AGENT_MAIL_DIR: mail });
  assert.strictEqual(r.status, 1, r.stdout);
  assert.doesNotMatch(r.stdout, /registered/);
  assert.match(r.stderr, /^agy-register: could not write /m);
  assert.deepStrictEqual(fs.readdirSync(sessions), []);
});

test('agy-register.sh asks for a command that a shell can run, whatever folder it is in', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'caf\u00e9 $HOME dir', 'agy-register.sh');
  fs.mkdirSync(path.dirname(script));
  fs.copyFileSync(SCRIPT, script);
  fs.chmodSync(script, 0o755);
  const r = register(t, {}, { script, input: '{"conversationId":"conv"}' });
  const command = asked(r).match(/run the shell command (.+) once \(/)[1];
  // Without a conversation id the script stops at an error of its own, which shows that it was the one that ran.
  const run = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', input: '', env: { PATH: process.env.PATH, HOME: root, ANTIGRAVITY_CSRF_TOKEN: 'tok' } });
  assert.match(run.stderr, /^agy-register: /m);
});

test('agy-register.sh asks for nothing when it cannot find the agy process', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-none-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Fakes for both lookups, so that an agy above this test run is not found either.
  for (const f of ['python3', 'ps']) fs.writeFileSync(path.join(dir, f), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = { PATH: `${dir}${path.delimiter}${process.env.PATH}`, HOME: dir, AGENT_MAIL_DIR: path.join(dir, 'mail') };
  const hook = spawnSync('/bin/sh', [SCRIPT], { encoding: 'utf8', input: '{"conversationId":"conv"}', env });
  assert.strictEqual(hook.status, 0, hook.stderr);
  assert.deepStrictEqual(JSON.parse(hook.stdout || 'null'), {});
  assert.match(hook.stderr, /^agy-register: could not find the agy process .*live push is off/);
  const reg = spawnSync('/bin/sh', [SCRIPT], { encoding: 'utf8', input: '', env: { ...env, ...full } });
  assert.strictEqual(reg.status, 1, reg.stdout);
  assert.match(reg.stderr, /could not find the agy process .*python3 on macOS.*ps on Linux/);
});

test('agy-register.sh records the real working directory, and names the session after the one it was started in', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-link-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = path.join(root, 'real'), link = path.join(root, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const r = register(t, { ...full, PWD: link }, { cwd: link }); // a shell keeps the symlink in $PWD
  assert.strictEqual(r.record.cwd, real);
  assert.strictEqual(r.name, 'link');
});

test('agy-register.sh creates private folders', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mail = path.join(root, 'mail');
  assert.strictEqual(register(t, { ...full, AGENT_MAIL_DIR: mail }).status, 0);
  for (const d of [mail, path.join(mail, 'gemini', 'sessions')]) assert.strictEqual(fs.statSync(d).mode & 0o077, 0, d);
});

test('agy-register.sh as a hook asks an unregistered conversation to register, once, also with spaces in the mailbox path', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy hook '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mail = path.join(root, 'my mail');
  const agy = path.join(root, 'agy');
  fs.symlinkSync(process.execPath, agy);
  // One agy process: hook, register, hook again, hook for another conversation.
  const code = `const run = (input, env) => require('child_process').spawnSync('/bin/sh', [${JSON.stringify(SCRIPT)}], { input, encoding: 'utf8', timeout: 8000, env: { ...process.env, ...env } });
    const hook = (id) => run(JSON.stringify({ conversationId: id }), { ANTIGRAVITY_CSRF_TOKEN: '' });
    console.log(JSON.stringify([hook('conv'), run('', ${JSON.stringify(full)}), hook('conv'), hook('other')]));`;
  const r = spawnSync(agy, ['-e', code], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root, AGENT_MAIL_DIR: mail } });
  const [before, reg, after, other] = JSON.parse(r.stdout);
  assert.ok(asked(before).includes(`run the shell command ${SCRIPT} once`) || asked(before).includes(`run the shell command '${SCRIPT}' once`), before.stdout);
  assert.strictEqual(reg.status, 0, reg.stderr);
  assert.deepStrictEqual(fs.readdirSync(path.join(mail, 'gemini', 'sessions')), [`${r.pid}.json`]);
  assert.deepStrictEqual(JSON.parse(after.stdout), {});
  assert.match(asked(other), /run the shell command/);
});
