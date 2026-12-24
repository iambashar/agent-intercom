const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Runs `push install` as on Linux, with a fake systemctl that logs its arguments and fails on `failOn`.
function pushInstall(t, failOn = 'none', execPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log'), preload = path.join(dir, 'linux.js');
  fs.writeFileSync(path.join(dir, 'systemctl'), `#!/bin/sh\necho "$*" >> "${log}"\n[ "$2" != "${failOn}" ] || { echo boom >&2; exit 1; }\n`, { mode: 0o755 });
  fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'linux' });" +
    (execPath ? `Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(execPath)} });` : ''));
  const r = spawnSync(process.execPath, ['-r', preload, path.join(__dirname, '..', 'cli.js'), 'push', 'install'], {
    encoding: 'utf8', env: { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}` },
  });
  const unit = path.join(dir, '.config/systemd/user/agent-intercom-pushd.service');
  assert.ok(fs.existsSync(unit), r.stderr);
  return { out: r.stdout, exec: fs.readFileSync(unit, 'utf8').match(/^ExecStart="([^"]+)"/m)[1], calls: fs.readFileSync(log, 'utf8').trim().split('\n') };
}

test('push install on Linux restarts a daemon that is already running', (t) => {
  const { out, calls } = pushInstall(t);
  assert.deepStrictEqual(calls, ['--user enable agent-intercom-pushd.service', '--user restart agent-intercom-pushd.service']);
  assert.match(out, /daemon running/);
});

test('the systemd unit stops only the daemon, so a push in flight can finish', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'systemctl'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'linux.js'), "Object.defineProperty(process, 'platform', { value: 'linux' });");
  spawnSync(process.execPath, ['-r', path.join(dir, 'linux.js'), path.join(__dirname, '..', 'cli.js'), 'push', 'install'], { env: { HOME: dir, PATH: dir } });
  assert.match(fs.readFileSync(path.join(dir, '.config/systemd/user/agent-intercom-pushd.service'), 'utf8'), /\[Service\]\n[^[]*^KillMode=mixed$/m);
});

test('push install on Linux reports a failed restart', (t) => {
  assert.match(pushInstall(t, 'restart').out, /systemctl failed\nboom/);
});

test('push install uses the Homebrew opt link instead of the versioned node path', (t) => {
  const brew = fs.mkdtempSync(path.join(os.tmpdir(), 'brew-'));
  t.after(() => fs.rmSync(brew, { recursive: true, force: true }));
  const cellar = path.join(brew, 'Cellar', 'node@22', '22.1.0');
  fs.mkdirSync(path.join(cellar, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(cellar, 'bin', 'node'), '');
  const versioned = path.join(cellar, 'bin', 'node');
  assert.strictEqual(pushInstall(t, 'none', versioned).exec, versioned); // no opt link: keep what works
  fs.mkdirSync(path.join(brew, 'opt'));
  fs.symlinkSync(cellar, path.join(brew, 'opt', 'node@22'));
  assert.strictEqual(pushInstall(t, 'none', versioned).exec, path.join(brew, 'opt', 'node@22', 'bin', 'node'));
  assert.strictEqual(pushInstall(t, 'none', '/usr/bin/node').exec, '/usr/bin/node');
});

test('push install on macOS tries again while the old daemon is still stopping', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-mac-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log');
  fs.writeFileSync(path.join(dir, 'launchctl'), `#!/bin/sh\necho "$1" >> "${log}"\n[ "$1" != bootstrap ] || [ "$(grep -c bootstrap "${log}")" -ge 2 ] || { echo busy >&2; exit 5; }\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'mac.js'), "Object.defineProperty(process, 'platform', { value: 'darwin' });");
  const r = spawnSync(process.execPath, ['-r', path.join(dir, 'mac.js'), path.join(__dirname, '..', 'cli.js'), 'push', 'install'], {
    encoding: 'utf8', env: { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}` },
  });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /daemon running/);
  assert.deepStrictEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['bootout', 'bootstrap', 'bootstrap']);
});
