#!/usr/bin/env node
// agent-intercom CLI: install/uninstall the MCP server into Claude Code, Codex and Antigravity (agy),
// run or install the push daemon, watch an inbox.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(process.env.AGENT_MAIL_DIR || path.join(os.homedir(), '.agent-mail'));
const CODEX_CONFIG = path.join(os.homedir(), '.codex', 'config.toml');
const AGY_HOOKS = path.join(os.homedir(), '.gemini', 'config', 'hooks.json');
const HOOK_NAME = 'agent-intercom-register';
const PUSH_LABEL = 'dev.agent-intercom.pushd';
const LAUNCHD_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${PUSH_LABEL}.plist`);
const SYSTEMD_UNIT = path.join(os.homedir(), '.config', 'systemd', 'user', 'agent-intercom-pushd.service');
const BEGIN = '# >>> agent-intercom (managed) >>>';
const END = '# <<< agent-intercom (managed) <<<';
const [cmd, ...rest] = process.argv.slice(2);
const NAME = /^[\w-]+(\.[\w-]+)*$/; // the same rule as server.js
const USAGE = `agent-intercom <command>

  install [--only claude|codex|gemini] [--claude-name N] [--codex-name N] [--gemini-name N] [--local] [--push]
  uninstall        remove the MCP entries, the agy hook and the push daemon
  push install     run the push daemon as a login service (launchd / systemd --user)
  push uninstall
  push run         run the push daemon in the foreground
  status
  watch <name>     print a line per new message (for Claude Code's Monitor)
  serve            run the MCP server on stdio (what the clients launch)
  --version        print the version`;

const die = (msg) => { console.error(msg); process.exit(1); };

// Checks every install option before any step runs, so that a typo changes nothing.
function installOptions(args) {
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const eq = args[i].startsWith('--') ? args[i].indexOf('=') : -1;
    const name = eq < 0 ? args[i] : args[i].slice(0, eq);
    if (eq < 0 && (name === '--local' || name === '--push')) { opts[name] = true; continue; }
    if (!['--only', '--claude-name', '--codex-name', '--gemini-name'].includes(name)) die(`install: unknown option "${args[i]}" (see agent-intercom --help)`);
    const value = eq < 0 ? args[++i] : args[i].slice(eq + 1);
    if (name === '--only') {
      if (!['claude', 'codex', 'gemini'].includes(value)) die(`install: --only needs claude, codex or gemini${value ? `, not "${value}"` : ''}`);
    } else if (!value) die(`install: ${name} needs a name after it`);
    else if (value.startsWith('-') || !NAME.test(value)) {
      const clean = value.replace(/[^\w.-]/g, '');
      const hint = clean !== value && NAME.test(clean) && !clean.startsWith('-') ? `; try "${clean}"` : '';
      die(`install: ${name} cannot be "${value}": use letters, digits, _ and -, with optional .session suffixes${hint}`);
    }
    opts[name] = value;
  }
  return opts;
}
const help = rest.includes('-h') || rest.includes('--help');
// The same rule as server.js: no shell expands "~" in an MCP entry, a plist or a unit.
if (!help && ['install', 'push', 'status', 'watch'].includes(cmd) && (process.env.AGENT_MAIL_DIR || '').startsWith('~')) {
  die(`agent-intercom: AGENT_MAIL_DIR is "${process.env.AGENT_MAIL_DIR}", but "~" is not expanded here; use an absolute path`);
}
const opts = cmd === 'install' && !help ? installOptions(rest) : {};

// `npx agent-intercom serve` is the stable command; --local pins this checkout instead.
function serverCommand() {
  return opts['--local']
    ? { command: 'node', args: [path.join(__dirname, 'server.js')] }
    : { command: 'npx', args: ['-y', 'agent-intercom', 'serve'] };
}

// Reports a failed step and lets the remaining ones run.
const fail = (msg) => { console.log(msg); process.exitCode = 1; };

// Mail is private; an existing folder keeps its mode.
const makeRoot = () => fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });

const why = (r) => r.error?.message || r.stderr;

// Not every Linux image has `which`.
const has = (bin) => (process.env.PATH || '').split(path.delimiter).some((dir) => {
  const p = path.join(dir, bin);
  try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; }
});

// pushd.js only handles these names, and picks the kind of session from the name.
function notePush(kind, name) {
  if (opts['--push'] && name !== kind && !name.startsWith(`${kind}.`)) {
    console.log(`${kind}: note: live push will not reach "${name}" (only "${kind}" and "${kind}.<session>"); it reads its mail with mail_check`);
  }
}

function installClaude(name) {
  if (!has('claude')) return console.log('claude: CLI not found, skipped');
  const { command, args } = serverCommand();
  spawnSync('claude', ['mcp', 'remove', '-s', 'user', 'agent-intercom'], { stdio: 'ignore' });
  const r = spawnSync('claude', ['mcp', 'add', '-s', 'user', 'agent-intercom', '-e', `AGENT_NAME=${name}`, '--', command, ...args], { encoding: 'utf8' });
  if (r.status !== 0) return fail(`claude: failed; any previous entry was already removed, so fix this and run install again\n${why(r)}`);
  console.log(`claude: registered as "${name}" (user scope). Restart Claude Code.`);
  notePush('claude', name);
}

const OURS = /^\s*\[\s*["']?mcp_servers["']?\s*\.\s*(?:agent-intercom|"agent-intercom"|'agent-intercom')\s*(?:\.\s*(.+?)\s*)?\]\s*(?:#.*)?$/;
// The two tables install writes: the server itself (no sub-key) and its env.
const written = (sub) => sub === undefined || /^["']?env["']?$/.test(sub);
const isWritten = (line) => { const m = line.match(OURS); return !!m && written(m[1]); };

// The first line of a hand-written entry, if any: its own table, or keys under [mcp_servers] or at the top of the file
// (agent-intercom = { ... }, agent-intercom.command = ...). Adding our table next to any of these is invalid TOML.
function handWritten(text) {
  let table = '';
  for (const line of text.split('\n')) {
    const l = line.trim(), bare = l.replace(/["'\s]/g, '');
    if (isWritten(line)) return l;
    if (/^\[.*\]\s*(#.*)?$/.test(l)) table = bare.replace(/#.*/, '');
    else if (table === '[mcp_servers]' ? /^agent-intercom[.=]/.test(bare) : !table && /^mcp_servers\.agent-intercom[.=]/.test(bare)) return l;
  }
}

const unclosed = (text) => { const l = text.split('\n').map((x) => x.trim()); return l.lastIndexOf(BEGIN) > l.lastIndexOf(END); };
const UNCLOSED = `codex: ${CODEX_CONFIG} has "${BEGIN}" but no closing "${END}" after it. Left unchanged: delete that line and the [mcp_servers.agent-intercom] tables below it, then run this again.`;

// Removes the marker lines and, between them, our tables for which drop(sub-key) holds. Everything else stays: Codex
// rewrites this file and can put new tables, or the user's comments, before our END line.
function stripBlock(text, drop, everywhere = false) {
  let inside = false, dropping = false;
  return text.split('\n').filter((line) => {
    const l = line.trim();
    if (l === BEGIN || (l === END && inside)) { inside = l === BEGIN; dropping = false; return false; }
    if (/^\[.*\]\s*(#.*)?$/.test(l)) { const m = line.match(OURS); dropping = !!m && (inside || everywhere) && drop(m[1]); }
    return !dropping || l.startsWith('#');
  }).join('\n');
}

function writeCodex(cur, next) {
  if (next === cur) return;
  if (cur) fs.copyFileSync(CODEX_CONFIG, `${CODEX_CONFIG}.bak-agentmail`);
  fs.writeFileSync(CODEX_CONFIG, next);
}

function installCodex(name) {
  if (!fs.existsSync(path.dirname(CODEX_CONFIG))) return console.log('codex: ~/.codex not found, skipped');
  const { command, args } = serverCommand();
  const cur = fs.existsSync(CODEX_CONFIG) ? fs.readFileSync(CODEX_CONFIG, 'utf8') : '';
  if (unclosed(cur)) return fail(UNCLOSED);
  const others = stripBlock(cur, written);
  const mine = handWritten(others);
  if (mine) return fail(`codex: ${CODEX_CONFIG} already has a hand-written ${mine}. Left unchanged: remove that agent-intercom entry and run install again, or keep yours.`);
  const block = [
    BEGIN,
    '[mcp_servers.agent-intercom]',
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
    'tool_timeout_sec = 330',
    '',
    '[mcp_servers.agent-intercom.env]',
    `AGENT_NAME = ${JSON.stringify(name)}`,
    END,
    '',
  ].join('\n');
  writeCodex(cur, others.replace(/\s*$/, '\n\n') + block);
  console.log(`codex: registered as "${name}" in ${CODEX_CONFIG}. Restart Codex.`);
  notePush('codex', name);
  if (/^\s*\[\s*mcp_servers\s*\.\s*["']?agent-mail["']?\s*\]/m.test(cur)) console.log('codex: the old [mcp_servers.agent-mail] entry is still there too; you can remove it by hand');
}

// null when the file holds something other than a JSON object, which must be left as it is.
function readHooks() {
  const text = fs.existsSync(AGY_HOOKS) ? fs.readFileSync(AGY_HOOKS, 'utf8') : '';
  if (!text.trim()) return {};
  try {
    const hooks = JSON.parse(text);
    if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) return hooks;
  } catch {}
  return null;
}

function installGemini(name) {
  if (!has('agy')) return console.log('gemini: agy (Antigravity CLI) not found, skipped');
  const { command, args } = serverCommand();
  spawnSync('agy', ['mcp', 'remove', 'agent-intercom'], { stdio: 'ignore' });
  const r = spawnSync('agy', ['mcp', 'add', '-e', `AGENT_NAME=${name}`, 'agent-intercom', '--', command, ...args], { encoding: 'utf8' });
  if (r.status !== 0) return fail(`gemini: failed; any previous entry was already removed, so fix this and run install again\n${why(r)}`);
  // The hook lets each live agy session register itself so the push daemon can reach it. It is copied into the
  // mailbox because __dirname may be npx's cache, which npm can delete at any time.
  makeRoot();
  const script = path.join(ROOT, 'bin', 'agy-register.sh');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'agy-register.sh'), script);
  fs.chmodSync(script, 0o755);
  const hooks = readHooks();
  if (!hooks) return fail(`gemini: ${AGY_HOOKS} is not a JSON object and was left unchanged. The MCP entry was registered as "${name}" but the session hook was not: fix the file and run install again.`);
  const hook = [{ type: 'command', command: script, timeout: 10 }];
  hooks[HOOK_NAME] = { SessionStart: hook, PreInvocation: hook };
  fs.mkdirSync(path.dirname(AGY_HOOKS), { recursive: true });
  fs.writeFileSync(AGY_HOOKS, JSON.stringify(hooks, null, 2) + '\n');
  console.log(`gemini: registered as "${name}" in agy, session hook in ${AGY_HOOKS}. Restart agy.`);
  notePush('gemini', name);
}

function uninstallGemini() {
  if (has('agy')) spawnSync('agy', ['mcp', 'remove', 'agent-intercom'], { stdio: 'inherit' });
  const hooks = readHooks();
  if (!hooks) return fail(`gemini: ${AGY_HOOKS} is not a JSON object and was left unchanged. If it has an ${HOOK_NAME} hook, that could not be removed: delete it by hand.`);
  if (!(HOOK_NAME in hooks)) return;
  delete hooks[HOOK_NAME];
  fs.writeFileSync(AGY_HOOKS, JSON.stringify(hooks, null, 2) + '\n');
  console.log('gemini: removed session hook');
}

// Homebrew's node resolves to a versioned Cellar path that the next upgrade deletes; its opt link always points to
// the installed version.
function stableNode() {
  const m = process.execPath.match(/^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/);
  const link = m && `${m[1]}/opt/${m[2]}/bin/node`;
  return link && fs.existsSync(link) ? link : process.execPath;
}

const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// Quotes a word for a systemd unit, where % starts a specifier. ExecStart arguments also need $ doubled.
const unitQuote = (s) => `"${s.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}"`;

// The push daemon has to outlive npx's cache, so it runs from a stable checkout or global install.
function pushInstall() {
  if (__dirname.includes(`${path.sep}_npx${path.sep}`)) {
    console.error('push: run this from a global install (npm i -g agent-intercom) or a git checkout, not npx');
    process.exit(1);
  }
  const node = stableNode();
  const script = path.join(__dirname, 'pushd.js');
  const envPath = [path.dirname(node), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
  // A login service does not see the shell's environment, so pass on what pushd.js reads.
  const env = { PATH: envPath };
  for (const k of ['AGENT_MAIL_DIR', 'CLAUDE_CONFIG_DIR']) if (process.env[k]) env[k] = path.resolve(process.env[k]);
  if (process.platform === 'darwin') {
    const log = path.join(os.homedir(), 'Library', 'Logs', 'agent-intercom-pushd.log');
    fs.mkdirSync(path.dirname(LAUNCHD_PLIST), { recursive: true });
    fs.writeFileSync(LAUNCHD_PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${PUSH_LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')}</dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
    const uid = process.getuid();
    spawnSync('launchctl', ['bootout', `gui/${uid}`, LAUNCHD_PLIST], { stdio: 'ignore' });
    // bootstrap fails while the old daemon is still stopping, which can take 3 s if a push is in flight.
    let r;
    for (let i = 0; i < 6; i++) {
      if (i) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      r = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, LAUNCHD_PLIST], { encoding: 'utf8' });
      if (r.status === 0) break;
    }
    if (r.status !== 0) return fail(`push: launchctl failed\n${why(r)}`);
    console.log(`push: daemon running (launchd ${PUSH_LABEL}), watching ${path.resolve(ROOT)}, log ${log}`);
  } else if (process.platform === 'linux') {
    if (!has('systemctl')) return fail('push: there is no systemd here (systemctl not found), nothing was installed; run "agent-intercom push run" under another supervisor');
    fs.mkdirSync(path.dirname(SYSTEMD_UNIT), { recursive: true });
    // KillMode=mixed: a stop signals only the daemon, not an agy child in the middle of a push, so that push can finish.
    fs.writeFileSync(SYSTEMD_UNIT, `[Unit]
Description=agent-intercom push daemon

[Service]
ExecStart=${unitQuote(node)} ${unitQuote(script).replace(/\$/g, '$$$$')}
${Object.entries(env).map(([k, v]) => `Environment=${unitQuote(`${k}=${v}`)}`).join('\n')}
Restart=always
KillMode=mixed

[Install]
WantedBy=default.target
`);
    // enable --now leaves a running daemon on the old code, so restart it; restart also starts a stopped one.
    let r = spawnSync('systemctl', ['--user', 'enable', 'agent-intercom-pushd.service'], { encoding: 'utf8' });
    if (r.status === 0) r = spawnSync('systemctl', ['--user', 'restart', 'agent-intercom-pushd.service'], { encoding: 'utf8' });
    if (r.status !== 0) return fail(`push: systemctl failed\n${why(r)}`);
    console.log(`push: daemon running (systemd --user agent-intercom-pushd), watching ${path.resolve(ROOT)}, log journalctl --user -u agent-intercom-pushd`);
  } else fail(`push: no service manager support for ${process.platform}; run "agent-intercom push run" yourself`);
}

function pushUninstall() {
  if (fs.existsSync(LAUNCHD_PLIST)) {
    spawnSync('launchctl', ['bootout', `gui/${process.getuid()}`, LAUNCHD_PLIST], { stdio: 'ignore' });
    fs.unlinkSync(LAUNCHD_PLIST);
    console.log('push: launchd daemon removed');
  }
  if (fs.existsSync(SYSTEMD_UNIT)) {
    const r = spawnSync('systemctl', ['--user', 'disable', '--now', 'agent-intercom-pushd.service'], { encoding: 'utf8' });
    fs.unlinkSync(SYSTEMD_UNIT);
    console.log(`push: systemd unit removed${r.status === 0 ? '' : `, but systemctl could not stop it and the daemon may still be running\n${why(r)}`}`);
  }
}

function uninstall() {
  if (has('claude')) spawnSync('claude', ['mcp', 'remove', '-s', 'user', 'agent-intercom'], { stdio: 'inherit' });
  if (fs.existsSync(CODEX_CONFIG)) {
    const cur = fs.readFileSync(CODEX_CONFIG, 'utf8');
    if (unclosed(cur)) fail(UNCLOSED);
    else if (cur.includes(BEGIN)) {
      let next = stripBlock(cur, () => true);
      // A reinstall moves per-tool settings out of the block. Without a server table they would be an invalid entry.
      if (!next.split('\n').some(isWritten)) next = stripBlock(next, () => true, true);
      writeCodex(cur, next);
      console.log('codex: removed managed block');
    } else console.log('codex: no managed block found (remove [mcp_servers.agent-intercom] by hand if you added it yourself)');
  }
  uninstallGemini();
  pushUninstall();
}

function status() {
  if (!fs.existsSync(ROOT)) return console.log(`no mailbox yet at ${ROOT}`);
  for (const d of fs.readdirSync(ROOT, { withFileTypes: true }).filter((x) => fs.existsSync(path.join(ROOT, x.name, 'inbox')))) {
    const n = (s) => (fs.existsSync(path.join(ROOT, d.name, s)) ? fs.readdirSync(path.join(ROOT, d.name, s)).filter((f) => f.endsWith('.json')).length : 0);
    console.log(`${d.name}: ${n('inbox')} unread, ${n('read')} read`);
  }
}

// Prints one line per new message and does NOT consume it, so it is safe to run
// under Claude Code's Monitor tool: each line wakes the session, which then calls mail_check.
function watch(name) {
  const inbox = path.join(ROOT, name, 'inbox');
  makeRoot();
  fs.mkdirSync(inbox, { recursive: true });
  const seen = new Set();
  const tick = () => {
    for (const f of fs.readdirSync(inbox).filter((x) => x.endsWith('.json')).sort()) {
      if (seen.has(f)) continue;
      seen.add(f);
      try {
        const m = JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8'));
        console.log(`new mail for ${name} from ${m.from}: ${m.body.replace(/\s+/g, ' ').slice(0, 120)}`);
      } catch {}
    }
  };
  tick();
  setInterval(tick, 1000);
}

switch (help ? '--help' : cmd) {
  case 'serve':
    require('./server.js');
    break;
  case 'install': {
    const only = opts['--only'];
    if (!only || only === 'claude') installClaude(opts['--claude-name'] || 'claude');
    if (!only || only === 'codex') installCodex(opts['--codex-name'] || 'codex');
    if (!only || only === 'gemini') installGemini(opts['--gemini-name'] || 'gemini');
    if (opts['--push']) pushInstall();
    if (!process.exitCode) console.log('\nWorks for you? A star helps others find it: https://github.com/iambashar/agent-intercom');
    break;
  }
  case 'push':
    if (rest[0] === 'install') pushInstall();
    else if (rest[0] === 'uninstall') pushUninstall();
    else if (rest[0] === 'run') require('./pushd.js').main();
    else { console.error('usage: agent-intercom push install|uninstall|run'); process.exit(1); }
    break;
  case 'uninstall':
    uninstall();
    break;
  case 'status':
    status();
    break;
  case 'watch':
    if (!NAME.test(rest[0] || '')) die(`usage: agent-intercom watch <name>${rest[0] ? ` ("${rest[0]}" is not a valid name: use letters, digits, _ and -, with optional .session suffixes)` : ''}`);
    watch(rest[0]);
    break;
  case '-v':
  case '--version':
    console.log(require('./package.json').version);
    break;
  case undefined:
  case '-h':
  case '--help':
    console.log(USAGE);
    break;
  default:
    die(USAGE);
}
