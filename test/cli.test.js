const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'cli.js');
const BEGIN = '# >>> agent-intercom (managed) >>>';
const END = '# <<< agent-intercom (managed) <<<';

// A temp HOME plus fakes of every program cli.js starts. PATH holds nothing but the fakes, so no real CLI or
// service manager can be reached. A fake fails when its "name args" match the glob in `fail`.
function sandbox(t, { platform = 'linux', dir = 'home', without = [] } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, dir), bin = path.join(tmp, 'bin'), log = path.join(tmp, 'log'), preload = path.join(tmp, 'platform.js');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(log, '');
  for (const n of ['claude', 'codex', 'agy', 'launchctl', 'systemctl'].filter((x) => !without.includes(x))) {
    fs.writeFileSync(path.join(bin, n), `#!/bin/sh\necho "${n} $*" >> "$FAKE_LOG"\ncase "${n} $*" in $FAKE_FAIL) echo boom >&2; exit 1 ;; esac\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'which'), '#!/bin/sh\n[ -x "${0%/*}/$1" ]\n', { mode: 0o755 });
  fs.writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });`);
  const config = path.join(home, '.codex', 'config.toml');
  return {
    tmp, home, config,
    toml: () => fs.readFileSync(config, 'utf8'),
    calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    run(args, { fail = '', env = {} } = {}) {
      const r = spawnSync(process.execPath, ['-r', preload, CLI, ...args], {
        encoding: 'utf8', cwd: tmp, timeout: 10000, env: { HOME: home, PATH: bin, FAKE_LOG: log, FAKE_FAIL: fail, ...env },
      });
      return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
    },
  };
}
const count = (text, s) => text.split(s).length - 1;
const codexInstall = ['install', '--only', 'codex'];

test('install leaves config.toml alone when it cannot add a valid Codex entry', (t) => {
  for (const [toml, says] of [
    ['[mcp_servers.agent-intercom]\ncommand = "mine"\n', /\[mcp_servers\.agent-intercom\]/],
    ['[mcp_servers."agent-intercom"] # mine\ncommand = "mine"\n', /\[mcp_servers\."agent-intercom"\]/],
    ['[mcp_servers.agent-intercom.env]\nAGENT_NAME = "mine"\n', /\[mcp_servers\.agent-intercom\.env\]/],
    [`model = "x"\n${BEGIN}\n[mcp_servers.agent-intercom]\ncommand = "npx"\n`, /no closing/],
  ]) {
    const s = sandbox(t);
    fs.writeFileSync(s.config, toml);
    const r = s.run([...codexInstall, '--push']);
    assert.strictEqual(s.toml(), toml);
    assert.match(r.out, says);
    assert.doesNotMatch(r.out, /codex: registered/);
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /daemon running/); // later steps still run
  }
});

test('an old agent-mail table or a lone END marker does not block the Codex install', (t) => {
  const s = sandbox(t);
  fs.writeFileSync(s.config, `[mcp_servers.agent-mail]\ncommand = "old"\n${END}\n`);
  const r = s.run(codexInstall);
  assert.match(r.out, /registered as "codex"[^]*old \[mcp_servers\.agent-mail\]/);
  assert.strictEqual(r.code, 0);
  assert.match(s.toml(), /^\[mcp_servers\.agent-mail\]\ncommand = "old"\n/);
  assert.strictEqual(count(s.toml(), '[mcp_servers.agent-intercom]'), 1);
});

test('uninstall says so when the Codex block has no END marker', (t) => {
  const s = sandbox(t), toml = `${BEGIN}\n[mcp_servers.agent-intercom]\ncommand = "npx"\n`;
  fs.writeFileSync(s.config, toml);
  const r = s.run(['uninstall']);
  assert.strictEqual(s.toml(), toml);
  assert.doesNotMatch(r.out, /removed managed block/);
  assert.match(r.out, /no closing/);
  assert.strictEqual(r.code, 1);
});
