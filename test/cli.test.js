const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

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
  fs.writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });`);
  const config = path.join(home, '.codex', 'config.toml');
  return {
    tmp, home, bin, config,
    toml: () => fs.readFileSync(config, 'utf8'),
    calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    run(args, { fail = '', env = {}, cli = CLI } = {}) {
      const r = spawnSync(process.execPath, ['-r', preload, cli, ...args], {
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
    ['[mcp_servers]\nagent-intercom = { command = "mine" }\n', /agent-intercom = \{/],
    ['[mcp_servers]\n"agent-intercom".command = "mine"\n', /"agent-intercom"\.command/],
    ['mcp_servers.agent-intercom.command = "mine"\n', /mcp_servers\.agent-intercom\.command/],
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
  fs.writeFileSync(s.config, `[mcp_servers.agent-mail]\ncommand = "old"\n${END}\n[notes]\nagent-intercom = "not a server"\n`);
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

test('reinstall and uninstall keep tables Codex wrote inside the managed block', (t) => {
  const s = sandbox(t), bak = `${s.config}.bak-agentmail`;
  const others = '[projects."/me/app"]\ntrust_level = "trusted"\n\n# my server\n[mcp_servers.github]\ncommand = "gh"\n';
  const tool = '[mcp_servers.agent-intercom.tools.mail_send]\napproval_mode = "approve"\n';
  fs.writeFileSync(s.config, 'model = "x"\n');
  s.run(codexInstall);
  const grown = s.toml().replace(END, `\n${tool}\n${others}${END}`);
  fs.writeFileSync(s.config, grown);

  s.run([...codexInstall, '--codex-name', 'codex.two']);
  assert.ok(s.toml().includes(others) && s.toml().includes(tool), s.toml());
  assert.match(s.toml(), /AGENT_NAME = "codex\.two"/);
  for (const once of [BEGIN, END, '[mcp_servers.agent-intercom]', '[mcp_servers.agent-intercom.env]']) assert.strictEqual(count(s.toml(), once), 1, once);
  assert.strictEqual(fs.readFileSync(bak, 'utf8'), grown);

  const installed = s.toml();
  s.run([...codexInstall, '--codex-name', 'codex.two']); // nothing changes, so the earlier backup stays
  assert.strictEqual(s.toml(), installed);
  assert.strictEqual(fs.readFileSync(bak, 'utf8'), grown);

  assert.match(s.run(['uninstall']).out, /removed managed block/);
  assert.ok(s.toml().startsWith('model = "x"\n') && s.toml().includes(others), s.toml());
  assert.doesNotMatch(s.toml(), /agent-intercom/);
  assert.strictEqual(fs.readFileSync(bak, 'utf8'), installed);
});

test('uninstall removes per-tool Codex settings from inside the managed block', (t) => {
  const s = sandbox(t);
  s.run(codexInstall);
  fs.writeFileSync(s.config, s.toml().replace(END, `[mcp_servers."agent-intercom".tools.mail_send]\napproval_mode = "approve"\n[a]\nb = 1\n${END}`));
  s.run(['uninstall']);
  assert.strictEqual(s.toml().trim(), '[a]\nb = 1');
});

test('repeated install and uninstall do not grow config.toml', (t) => {
  const s = sandbox(t), seen = new Set();
  fs.writeFileSync(s.config, 'model = "x"\n');
  for (let i = 0; i < 5; i++) {
    s.run(codexInstall);
    s.run(['uninstall']);
    seen.add(s.toml());
  }
  assert.strictEqual(seen.size, 1);
  assert.strictEqual(s.toml().trim(), 'model = "x"');
});

test('install rejects a bad agent name before changing anything', (t) => {
  const s = sandbox(t);
  fs.writeFileSync(s.config, 'model = "x"\n');
  for (const [args, says] of [
    [['--codex-name'], /--codex-name needs a name/],
    [['--claude-name'], /--claude-name needs a name/],
    [['--codex-name', '--push'], /--codex-name.*"--push"/],
    [['--gemini-name='], /--gemini-name needs a name/],
    [['--claude-name', '..'], /--claude-name.*"\.\."/],
    [['--claude-name', '-x'], /--claude-name.*"-x"/],
    [['--claude-name=a/../b'], /--claude-name/],
    [['--only', 'codex', '--claude-name', 'my agent'], /"my agent".*try "myagent"/],
  ]) {
    const r = s.run(['install', ...args]);
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, says);
    assert.strictEqual(r.err.trim().split('\n').length, 1);
    assert.deepStrictEqual(s.calls(), []);
    assert.strictEqual(s.toml(), 'model = "x"\n');
  }
});

test('unknown input and --help run nothing', (t) => {
  const s = sandbox(t);
  for (const [args, code, says] of [
    [['install', '--only', 'cluade'], 1, /--only.*"cluade"/],
    [['install', '--only'], 1, /--only/],
    [['install', '--only', '--push'], 1, /--only.*"--push"/],
    [['install', '--psuh'], 1, /"--psuh"/],
    [['install', '--push=yes'], 1, /"--push=yes"/],
    [['install', 'claude'], 1, /"claude"/],
    [['install', '--help'], 0, /agent-intercom <command>/],
    [['install', '--only', 'claude', '-h'], 0, /agent-intercom <command>/],
    [['uninstall', '--help'], 0, /agent-intercom <command>/],
    [['push', 'install', '--help'], 0, /agent-intercom <command>/],
    [['--help'], 0, /agent-intercom <command>/],
    [[], 0, /agent-intercom <command>/],
    [['instal'], 1, /agent-intercom <command>/],
  ]) {
    const r = s.run(args);
    assert.strictEqual(r.code, code, args.join(' '));
    assert.match(code ? r.err : r.out, says);
    assert.strictEqual(code ? r.out : r.err, '');
    assert.deepStrictEqual(s.calls(), []);
    assert.ok(!fs.existsSync(s.config));
  }
});

test('install accepts --option value and --option=value', (t) => {
  for (const args of [['--only', 'claude', '--claude-name', 'claude.work'], ['--only=claude', '--claude-name=claude.work']]) {
    const s = sandbox(t);
    assert.strictEqual(s.run(['install', ...args]).code, 0);
    assert.deepStrictEqual(s.calls(), [
      'claude mcp remove -s user agent-intercom',
      'claude mcp add -s user agent-intercom -e AGENT_NAME=claude.work -- npx -y agent-intercom serve',
    ]);
  }
});

const unit = (s) => path.join(s.home, '.config/systemd/user/agent-intercom-pushd.service');
const plist = (s) => path.join(s.home, 'Library/LaunchAgents/dev.agent-intercom.pushd.plist');
const hooksFile = (s, text) => {
  const f = path.join(s.home, '.gemini/config/hooks.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
};

test('a broken agy hooks.json is left alone and does not stop the other steps', (t) => {
  for (const text of ['{ // mine\n}', 'null', '[]']) {
    const s = sandbox(t), f = hooksFile(s, text);
    let r = s.run(['install', '--only', 'gemini', '--push']);
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /hooks\.json.*left unchanged.*MCP entry was registered.*hook was not/);
    assert.ok(fs.existsSync(unit(s)));
    r = s.run(['uninstall']);
    assert.strictEqual(r.code, 1);
    assert.match(r.out, /hooks\.json.*left unchanged.*could not be removed/);
    assert.ok(!fs.existsSync(unit(s)));
    assert.strictEqual(fs.readFileSync(f, 'utf8'), text);
  }
});

test('an empty agy hooks.json counts as no hooks, and other hooks are kept', (t) => {
  const s = sandbox(t), f = hooksFile(s, ' \n');
  assert.strictEqual(s.run(['install', '--only', 'gemini']).code, 0);
  const hooks = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepStrictEqual(Object.keys(hooks), ['agent-intercom-register']);
  fs.writeFileSync(f, JSON.stringify({ mine: {}, ...hooks }));
  assert.strictEqual(s.run(['uninstall']).code, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { mine: {} });
});

test('each failed step is reported, exits 1 and drops the closing line', (t) => {
  for (const [platform, glob, says] of [
    ['linux', 'claude mcp add*', /claude: failed.*previous entry.*removed.*\nboom/],
    ['linux', 'agy mcp add*', /gemini: failed.*previous entry.*removed.*\nboom/],
    ['linux', 'systemctl --user enable*', /systemctl failed\nboom/],
    ['linux', 'systemctl --user restart*', /systemctl failed\nboom/],
    ['darwin', 'launchctl bootstrap*', /launchctl failed\nboom/],
  ]) {
    const r = sandbox(t, { platform }).run(['install', '--push'], { fail: glob });
    assert.match(r.out, says);
    assert.strictEqual(r.code, 1, glob);
    assert.doesNotMatch(r.out, /Works for you/);
  }
});

test('steps that fail when nothing was installed before do not count as failures', (t) => {
  for (const [platform, glob] of [['linux', '*mcp remove*'], ['darwin', 'launchctl bootout*']]) {
    const r = sandbox(t, { platform }).run(['install', '--push'], { fail: glob });
    assert.strictEqual(r.code, 0, r.all);
    assert.match(r.out, /Works for you/);
  }
});

test('push install without systemctl writes no unit and says what to do', (t) => {
  const s = sandbox(t, { without: ['systemctl'] }), r = s.run(['push', 'install']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /no systemd.*agent-intercom push run/);
  assert.doesNotMatch(r.all, /undefined/);
  assert.ok(!fs.existsSync(unit(s)));
});

test('push uninstall says when systemctl could not stop the daemon', (t) => {
  const s = sandbox(t);
  s.run(['push', 'install']);
  assert.match(s.run(['push', 'uninstall'], { fail: 'systemctl*disable*' }).out, /may still be running\nboom/);
  assert.ok(!fs.existsSync(unit(s)));
});

test('the push service gets AGENT_MAIL_DIR and CLAUDE_CONFIG_DIR when they are set', (t) => {
  for (const platform of ['linux', 'darwin']) {
    const s = sandbox(t, { platform }), file = platform === 'linux' ? unit(s) : plist(s);
    let r = s.run(['push', 'install']);
    assert.ok(r.out.includes(`watching ${path.join(s.home, '.agent-mail')}, log `), r.out);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /AGENT_MAIL_DIR|CLAUDE_CONFIG_DIR/);
    r = s.run(['push', 'install'], { env: { AGENT_MAIL_DIR: 'mail', CLAUDE_CONFIG_DIR: '/cc' } });
    assert.ok(r.out.includes(`watching ${path.join(s.tmp, 'mail')}, log `), r.out);
    const text = fs.readFileSync(file, 'utf8').replace(/["\n]/g, '');
    for (const [k, v] of [['AGENT_MAIL_DIR', path.join(s.tmp, 'mail')], ['CLAUDE_CONFIG_DIR', '/cc']]) {
      assert.ok(text.includes(platform === 'linux' ? `Environment=${k}=${v}` : `<key>${k}</key><string>${v}</string>`), text);
    }
  }
});

test('service files escape special characters in paths', (t) => {
  const dir = 'a & b <c> 100% $x "q" \\', env = (s) => ({ AGENT_MAIL_DIR: path.join(s.home, 'mail') });
  let s = sandbox(t, { dir, platform: 'darwin' });
  assert.strictEqual(s.run(['push', 'install'], { env: env(s) }).code, 0);
  const xml = `${s.tmp}/a &amp; b &lt;c&gt; 100% $x "q" \\`, text = fs.readFileSync(plist(s), 'utf8');
  assert.ok(text.includes(`<key>AGENT_MAIL_DIR</key><string>${xml}/mail</string>`), text);
  assert.ok(text.includes(`  <key>StandardOutPath</key><string>${xml}/Library/Logs/agent-intercom-pushd.log</string>\n`), text);
  if (fs.existsSync('/usr/bin/plutil')) assert.strictEqual(spawnSync('/usr/bin/plutil', ['-lint', plist(s)]).status, 0);

  s = sandbox(t, { dir });
  assert.strictEqual(s.run(['push', 'install'], { env: env(s) }).code, 0);
  assert.ok(fs.readFileSync(unit(s), 'utf8').includes(`\nEnvironment="AGENT_MAIL_DIR=${s.tmp}/a & b <c> 100%% $x \\"q\\" \\\\/mail"\n`));

  // The same through the script path: run a copy of cli.js from a folder with such a name.
  const copy = path.join(s.home, 'cli.js');
  fs.copyFileSync(CLI, copy);
  assert.strictEqual(s.run(['push', 'install'], { cli: copy }).code, 0);
  assert.ok(fs.readFileSync(unit(s), 'utf8').includes(`" "${s.tmp}/a & b <c> 100%% $$x \\"q\\" \\\\/pushd.js"\n`));
});

test('CLIs are found without the which program, and only executable files count', (t) => {
  const s = sandbox(t, { without: ['agy'] });
  assert.match(s.run(['install']).out, /claude: registered[^]*agy .*not found, skipped/);
  fs.mkdirSync(path.join(s.bin, 'agy'));
  assert.match(s.run(['install']).out, /agy .*not found, skipped/);
  fs.rmdirSync(path.join(s.bin, 'agy'));
  fs.writeFileSync(path.join(s.bin, 'agy'), '', { mode: 0o644 });
  assert.match(s.run(['install']).out, /agy .*not found, skipped/);
  fs.rmSync(path.join(s.bin, 'agy'));
  fs.symlinkSync('claude', path.join(s.bin, 'agy'));
  assert.match(s.run(['install']).out, /gemini: registered/);
});

test('install --push notes a name that live push does not reach', (t) => {
  const s = sandbox(t), note = /live push will not reach "([^"]+)"/g;
  const noted = (...args) => [...s.run(['install', ...args]).out.matchAll(note)].map((m) => m[1]);
  assert.deepStrictEqual(noted('--push', '--claude-name', 'claude-api', '--codex-name', 'claude', '--gemini-name', 'gem'), ['claude-api', 'claude', 'gem']);
  assert.deepStrictEqual(noted('--push', '--claude-name', 'claude.work'), []);
  assert.deepStrictEqual(noted('--claude-name', 'claude-api'), []);
  assert.deepStrictEqual(noted('--push', '--only', 'codex', '--claude-name', 'claude-api'), []);
  assert.strictEqual(s.run(['install', '--push', '--claude-name', 'claude-api']).code, 0);
});

test('watch rejects an invalid name and creates a private mailbox for a new one', async (t) => {
  const s = sandbox(t), root = path.join(s.home, 'mail', 'box');
  const r = s.run(['watch', '../../x'], { env: { AGENT_MAIL_DIR: root } });
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /usage: agent-intercom watch <name>/);
  assert.ok(!fs.existsSync(path.join(s.home, 'mail')) && !fs.existsSync(path.join(s.home, 'x')));

  const child = spawn(process.execPath, [CLI, 'watch', 'new.one'], { stdio: 'ignore', env: { HOME: s.home, PATH: s.bin, AGENT_MAIL_DIR: root } });
  t.after(() => child.kill());
  const inbox = path.join(root, 'new.one', 'inbox');
  for (let i = 0; i < 100 && !fs.existsSync(inbox); i++) await new Promise((ok) => setTimeout(ok, 50));
  assert.ok(fs.existsSync(inbox));
  assert.strictEqual(fs.statSync(root).mode & 0o777, 0o700);
});

test('install creates the mailbox with mode 0700 and leaves an existing one alone', (t) => {
  const s = sandbox(t), root = path.join(s.home, '.agent-mail'), mode = () => fs.statSync(root).mode & 0o777;
  s.run(['install', '--only', 'gemini']);
  assert.strictEqual(mode(), 0o700);
  fs.chmodSync(root, 0o755);
  s.run(['install', '--only', 'gemini']);
  assert.strictEqual(mode(), 0o755);
});

test('an AGENT_MAIL_DIR starting with ~ is refused, and a relative one is made absolute', (t) => {
  const s = sandbox(t);
  for (const args of [['install', '--only', 'gemini', '--push'], ['push', 'install'], ['watch', 'claude'], ['status']]) {
    const r = s.run(args, { env: { AGENT_MAIL_DIR: '~/mail' } });
    assert.strictEqual(r.code, 1, args.join(' '));
    assert.match(r.err, /AGENT_MAIL_DIR is "~\/mail", but "~" is not expanded/);
  }
  assert.deepStrictEqual(s.calls(), []);
  assert.ok(!fs.existsSync(path.join(s.tmp, '~')));
  assert.strictEqual(s.run(['install', '--only', 'gemini'], { env: { AGENT_MAIL_DIR: 'rel' } }).code, 0);
  const hook = JSON.parse(fs.readFileSync(path.join(s.home, '.gemini/config/hooks.json'), 'utf8'))['agent-intercom-register'].SessionStart[0].command;
  assert.strictEqual(hook, path.join(s.tmp, 'rel', 'bin', 'agy-register.sh'));
});

test('status lists only agents, and --version prints the version', (t) => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.home, '.agent-mail', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(s.home, '.agent-mail', 'claude', 'inbox'), { recursive: true });
  assert.strictEqual(s.run(['status']).out, 'claude: 0 unread, 0 read\n');
  for (const f of ['--version', '-v']) assert.strictEqual(s.run([f]).out, `${require('../package.json').version}\n`);
});
