const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// Runs `push install` as on Linux, with a fake systemctl that logs its arguments and fails on `failOn`.
function pushInstall(t, failOn = 'none') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'push-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log'), preload = path.join(dir, 'linux.js');
  fs.writeFileSync(path.join(dir, 'systemctl'), `#!/bin/sh\necho "$*" >> "${log}"\n[ "$2" != "${failOn}" ] || { echo boom >&2; exit 1; }\n`, { mode: 0o755 });
  fs.writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'linux' });");
  const r = spawnSync(process.execPath, ['-r', preload, path.join(__dirname, '..', 'cli.js'), 'push', 'install'], {
    encoding: 'utf8', env: { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}` },
  });
  assert.ok(fs.existsSync(path.join(dir, '.config/systemd/user/agent-intercom-pushd.service')), r.stderr);
  return { out: r.stdout, calls: fs.readFileSync(log, 'utf8').trim().split('\n') };
}

test('push install on Linux restarts a daemon that is already running', (t) => {
  const { out, calls } = pushInstall(t);
  assert.deepStrictEqual(calls, ['--user enable agent-intercom-pushd.service', '--user restart agent-intercom-pushd.service']);
  assert.match(out, /daemon running/);
});

test('push install on Linux reports a failed restart', (t) => {
  assert.match(pushInstall(t, 'restart').out, /systemctl failed\nboom/);
});
