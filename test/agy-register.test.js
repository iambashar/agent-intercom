const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'agy-register.sh');

// Runs the script under a process named agy (a symlink to node), with stdin held open as agy's shell tool does.
function register(t, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-register-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agy = path.join(dir, 'agy');
  fs.symlinkSync(process.execPath, agy);
  const code = `const c = require('child_process').spawn('/bin/sh', [${JSON.stringify(SCRIPT)}], { stdio: ['pipe', 'inherit', 'inherit'] });
    const k = setTimeout(() => { c.kill('SIGKILL'); process.exit(99); }, 8000);
    c.on('exit', (s) => { clearTimeout(k); process.exit(s); });`;
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('ANTIGRAVITY_') || k.startsWith('AGENT_MAIL_')) delete base[k];
  const r = spawnSync(agy, ['-e', code], { encoding: 'utf8', env: { ...base, AGENT_MAIL_DIR: dir, ...env } });
  const sessions = path.join(dir, 'gemini', 'sessions');
  return { ...r, files: fs.existsSync(sessions) ? fs.readdirSync(sessions) : [] };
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
