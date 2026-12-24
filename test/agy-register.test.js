const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'agy-register.sh');

// Runs the script under a process named agy (a symlink to node), with stdin held open as agy's shell tool does.
function register(t, env, { cwd, args = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-register-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agy = path.join(dir, 'agy');
  fs.symlinkSync(process.execPath, agy);
  const code = `const c = require('child_process').spawn('/bin/sh', ${JSON.stringify([SCRIPT, ...args])}, { stdio: ['pipe', 'inherit', 'inherit'] });
    const k = setTimeout(() => { c.kill('SIGKILL'); process.exit(99); }, 8000);
    c.on('exit', (s) => { clearTimeout(k); process.exit(s); });`;
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('ANTIGRAVITY_') || k.startsWith('AGENT_MAIL_')) delete base[k];
  const r = spawnSync(agy, ['-e', code], { encoding: 'utf8', cwd, env: { ...base, AGENT_MAIL_DIR: dir, ...env } });
  const sessions = path.join(dir, 'gemini', 'sessions');
  const files = fs.existsSync(sessions) ? fs.readdirSync(sessions) : [];
  const name = files.length ? JSON.parse(fs.readFileSync(path.join(sessions, files[0]), 'utf8')).name : undefined;
  return { ...r, files, name };
}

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
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { cwd, encoding: 'utf8' });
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
