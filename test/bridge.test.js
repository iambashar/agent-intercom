const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BRIDGE = path.join(__dirname, '..', 'bridge.sh');
const skip = spawnSync('rsync', ['--version']).error ? 'rsync is not installed' : false;

// A "local" and a "remote" home, and a fake ssh that runs the remote command in the remote home.
// While the file `down` exists it fails like an unreachable host; while `nomkdir` exists it refuses mkdir, like a
// key that is only allowed to run rsync.
function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-bridge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
  const p = (...a) => path.join(tmp, ...a);
  for (const d of ['bin', 'local', 'remote']) fs.mkdirSync(p(d));
  fs.writeFileSync(p('bin', 'ssh'), `#!/bin/sh
echo "$*" >> "$FAKE_SSH_DIR/ssh.log"
[ -e "$FAKE_SSH_DIR/down" ] && exit 255
case "$*" in *mkdir*) [ -e "$FAKE_SSH_DIR/nomkdir" ] && exit 1 ;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-l|-p) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift
HOME="$FAKE_SSH_DIR/remote"
export HOME
cd "$HOME" && exec sh -c "$*"
`, { mode: 0o755 });
  const env = { PATH: `${p('bin')}${path.delimiter}${process.env.PATH}`, HOME: p('local'), AGENT_MAIL_DIR: p('local', 'mail'), FAKE_SSH_DIR: tmp, BRIDGE_HOST: 'fakehost', REMOTE_AGENTS: 'claude-gpu' };
  // Never start the bridge unless ssh is the fake.
  assert.strictEqual(spawnSync('/bin/bash', ['-c', 'command -v ssh'], { env, encoding: 'utf8' }).stdout.trim(), p('bin', 'ssh'));
  const box = (side) => (side === 'local' ? p('local', 'mail') : p('remote', '.agent-mail'));
  const drop = (side, name, id) => {
    fs.mkdirSync(path.join(box(side), name, 'inbox'), { recursive: true });
    fs.writeFileSync(path.join(box(side), name, 'inbox', `${id}.json`), JSON.stringify({ id }));
  };
  const has = (side, name, id) => fs.existsSync(path.join(box(side), name, 'inbox', `${id}.json`));
  const once = (extra = {}) => spawnSync('/bin/bash', [BRIDGE, 'once'], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 20000 });
  return { p, env, box, drop, has, once };
}

test('once moves mail both ways, leaves the rest alone, and exits 0 when idle', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'claude-gpu', '1');
  b.drop('remote', 'claude', '2');
  b.drop('remote', 'someone', '3');
  fs.mkdirSync(path.join(b.box('remote'), 'claude', 'read'));
  fs.writeFileSync(path.join(b.box('remote'), 'claude', 'read', '4.json'), '{}');
  fs.writeFileSync(path.join(b.box('remote'), 'claude', 'alive'), '5');
  const r = b.once();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(b.has('remote', 'claude-gpu', '1') && !b.has('local', 'claude-gpu', '1'));
  assert.ok(b.has('local', 'claude', '2') && !b.has('remote', 'claude', '2'));
  assert.ok(b.has('remote', 'someone', '3') && !fs.existsSync(path.join(b.box('local'), 'someone')));
  assert.ok(fs.existsSync(path.join(b.box('remote'), 'claude', 'read', '4.json')));
  assert.strictEqual(fs.readFileSync(path.join(b.box('remote'), 'claude', 'alive'), 'utf8'), '5');
  assert.strictEqual(b.once().status, 0);
});

test('mail to session addresses is bridged in both directions', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'claude-gpu.train', '1');
  b.drop('local', 'claude.here', '2');
  b.drop('remote', 'claude.api', '3');
  b.drop('remote', 'claude-gpu.train', '4');
  b.drop('remote', 'claude.bad name', '5');
  b.drop('remote', 'claude.$(touch pwned)', '6');
  b.drop('remote', 'claudex.api', '7');
  const r = b.once();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(b.has('remote', 'claude-gpu.train', '1') && !b.has('local', 'claude-gpu.train', '1'));
  assert.ok(b.has('local', 'claude.here', '2'));
  assert.ok(b.has('local', 'claude.api', '3') && !b.has('remote', 'claude.api', '3'));
  assert.ok(b.has('remote', 'claude-gpu.train', '4'));
  assert.ok(b.has('remote', 'claude.bad name', '5') && b.has('remote', 'claude.$(touch pwned)', '6') && b.has('remote', 'claudex.api', '7'));
  assert.deepStrictEqual(fs.readdirSync(b.box('local')).sort(), ['claude', 'claude-gpu', 'claude-gpu.train', 'claude.api', 'claude.here', 'codex', 'gemini']);
  assert.ok(!fs.existsSync(b.p('remote', 'pwned')));
});

test('a remote agent with a dotted name keeps its mail, and so do its sessions', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'claude.gpu', '1');
  b.drop('local', 'claude.gpu.train', '2');
  b.drop('remote', 'claude.api', '3');
  for (let i = 0; i < 2; i++) assert.strictEqual(b.once({ REMOTE_AGENTS: 'claude.gpu' }).status, 0);
  assert.ok(b.has('remote', 'claude.gpu', '1') && b.has('remote', 'claude.gpu.train', '2'));
  assert.ok(b.has('local', 'claude.api', '3'));
});

test('symlinks, FIFOs and folder modes are not copied from the remote', { skip }, (t) => {
  const b = setup(t);
  b.drop('remote', 'claude', 'good');
  const from = path.join(b.box('remote'), 'claude', 'inbox');
  fs.symlinkSync('/etc/hosts', path.join(from, 'link.json'));
  spawnSync('mkfifo', [path.join(from, 'fifo.json')]);
  fs.chmodSync(from, 0o777);
  const to = path.join(b.box('local'), 'claude', 'inbox');
  fs.mkdirSync(to, { recursive: true });
  fs.chmodSync(to, 0o700);
  const r = b.once();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.deepStrictEqual(fs.readdirSync(to), ['good.json']);
  assert.strictEqual(fs.statSync(to).mode & 0o777, 0o700);
});

test('a default local agent named in REMOTE_AGENTS is treated as remote', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'codex', '1');
  assert.strictEqual(b.once({ REMOTE_AGENTS: 'codex' }).status, 0);
  assert.ok(b.has('remote', 'codex', '1') && !b.has('local', 'codex', '1'));
});

test('a name in both REMOTE_AGENTS and LOCAL_AGENTS is an error', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'codex', '1');
  const r = b.once({ REMOTE_AGENTS: 'codex', LOCAL_AGENTS: 'claude codex' });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /'codex'/);
  assert.ok(b.has('local', 'codex', '1') && !fs.existsSync(b.p('ssh.log')));
});

test('once exits 1 when the host is unreachable or a transfer fails', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'claude-gpu', '1');
  fs.writeFileSync(b.p('down'), '');
  const r = b.once();
  assert.strictEqual(r.status, 1);
  assert.strictEqual(fs.readFileSync(b.p('ssh.log'), 'utf8').trim().split('\n').length, 1); // no transfers after the failed setup
  fs.rmSync(b.p('down'));
  fs.writeFileSync(b.p('bin', 'rsync'), '#!/bin/sh\nexit 12\n', { mode: 0o755 }); // host reachable, transfers fail
  assert.strictEqual(b.once().status, 1);
  assert.ok(b.has('local', 'claude-gpu', '1'));
  fs.rmSync(b.p('bin', 'rsync'));
  assert.strictEqual(b.once().status, 0);
  assert.ok(b.has('remote', 'claude-gpu', '1'));
});

test('mail still moves when the remote folders cannot be created', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'claude-gpu', '1');
  b.drop('remote', 'claude', '2');
  // With such a key the folders must already be there, as they are once every agent has started.
  for (const a of ['claude-gpu', 'codex', 'gemini']) fs.mkdirSync(path.join(b.box('remote'), a, 'inbox'), { recursive: true });
  fs.writeFileSync(b.p('nomkdir'), '');
  const r = b.once();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /could not create the mailbox folders on fakehost/);
  assert.ok(b.has('remote', 'claude-gpu', '1') && b.has('local', 'claude', '2'));
});

test('agent lists separated by tabs or newlines work like ones separated by spaces', { skip }, (t) => {
  const b = setup(t);
  b.drop('local', 'codex', '1');
  assert.strictEqual(b.once({ REMOTE_AGENTS: 'codex\tclaude-gpu' }).status, 0);
  assert.ok(b.has('remote', 'codex', '1') && !b.has('local', 'codex', '1'));
  assert.strictEqual(b.once({ REMOTE_AGENTS: 'codex\nclaude-gpu', LOCAL_AGENTS: 'claude\tcodex' }).status, 1);
});

test('the loop delivers waiting mail once an unreachable host is back', { skip }, async (t) => {
  const b = setup(t);
  b.drop('local', 'claude-gpu', '1');
  b.drop('remote', 'claude', '2');
  fs.writeFileSync(b.p('down'), '');
  const until = async (ms, f) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await new Promise((r) => setTimeout(r, 50)); return f(); };
  const child = spawn('/bin/bash', [BRIDGE], { env: { ...b.env, BRIDGE_INTERVAL: '1' }, stdio: 'ignore', detached: true });
  try {
    assert.ok(await until(5000, () => fs.existsSync(b.p('ssh.log'))));
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(b.p('down'));
    assert.ok(await until(10000, () => b.has('remote', 'claude-gpu', '1') && b.has('local', 'claude', '2')));
    assert.ok(fs.existsSync(path.join(b.box('remote'), 'gemini', 'inbox')), 'remote folders were not created');
  } finally { // before setup's cleanup, which would delete the folder under a running bridge
    // The whole group: an rsync that outlives the bridge would still be writing there.
    const gone = new Promise((r) => { if (child.exitCode !== null) r(); else child.on('exit', r); });
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await gone;
  }
});

test('an invalid BRIDGE_INTERVAL stops the loop', { skip }, (t) => {
  const b = setup(t);
  const r = spawnSync('/bin/bash', [BRIDGE], { env: { ...b.env, BRIDGE_INTERVAL: 'abc' }, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' });
  assert.strictEqual(r.status, 1);
});

test('a mailbox root made by the bridge is private on both sides, an existing one keeps its mode', { skip }, (t) => {
  const b = setup(t);
  assert.strictEqual(b.once().status, 0);
  assert.strictEqual(fs.statSync(b.box('local')).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(b.box('remote')).mode & 0o077, 0, 'the remote root too');
  fs.chmodSync(b.box('local'), 0o750);
  assert.strictEqual(b.once().status, 0);
  assert.strictEqual(fs.statSync(b.box('local')).mode & 0o777, 0o750);
});
