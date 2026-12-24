#!/usr/bin/env node
// agent-intercom push daemon: when a message lands in ~/.agent-mail/<name>/inbox, push it straight into the
// recipient's live session instead of waiting for it to poll mail_check.
//   claude[.<session-name>]  -> Claude Code peer socket (/tmp/cc-socks/<pid>.sock, same path SendMessage uses)
//   codex[.<thread-id-prefix>] -> codex app-server daemon, turn/start (or turn/steer if a turn is running)
//   gemini[.<session-name|conversation-prefix>] -> agy `agentapi send-message` (sessions self-register via agy-register.sh)
// No live session -> the file stays in the inbox and the agent reads it with mail_check as before.
// A message is claimed (renamed to <id>.json.pushing, which mail_check ignores) before it is pushed, so it is
// delivered once: either by the push or by mail_check. Only when a push ends without a clear result (a timeout or a
// dropped connection) can both show it: the file goes back to the inbox and is not pushed again.
// Default session per agent: <mailbox>/routes.json, e.g. {"claude": "my-session"}; else the most recently active
// session in the sender's project (same working directory, or one inside the other, never / or ~); else the most
// recently active.
// Apart from Claude Code's inbox socket, these are undocumented CLI internals, so an update can break a route; failures fall back to the inbox.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const ROOT = path.resolve(process.env.AGENT_MAIL_DIR || path.join(os.homedir(), '.agent-mail'));
const CLAUDE_DIR = path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
const AGY = process.env.AGY_BIN || 'agy';
const CODEX_TIMEOUT_MS = Number(process.env.AGENT_MAIL_CODEX_TIMEOUT_MS) || 15000; // per call
const AGY_TIMEOUT_MS = Number(process.env.AGENT_MAIL_AGY_TIMEOUT_MS) || 20000;
const log = (...a) => console.log(new Date().toISOString(), ...a);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

// Logs `line` for a file only when `key` differs from the last one logged for it, so a waiting or unreadable
// file doesn't add a line on every scan.
const noted = new Map(); // file -> key
const noteOnce = (file, key, line) => { if (noted.get(file) !== key) { noted.set(file, key); log(line); } };
const version = (st) => `${st.size}:${st.mtimeMs}`;

function routes() {
  const p = path.join(ROOT, 'routes.json');
  let st;
  try { st = fs.statSync(p); } catch { return {}; }
  const r = st.isFile() ? readJson(p) : null;
  if (r && typeof r === 'object' && !Array.isArray(r)) return r;
  noteOnce(p, version(st), `${p} ignored: not a readable JSON object`);
  return {};
}

// / and the home directory contain every project, so neither counts as one, for the sender or a session.
const HOMES = [path.resolve(os.homedir())];
try { HOMES.push(fs.realpathSync(os.homedir())); } catch {}
const broad = (p) => p === path.parse(p).root || HOMES.includes(p);

// How many directory levels apart two working directories are when one is the other or inside it, else
// Infinity. 0 is the same directory. A session in a parent such as ~/work is a match too, but a weaker one.
function projectDistance(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return Infinity;
  const x = path.resolve(a), y = path.resolve(b);
  if (broad(x) || broad(y)) return Infinity;
  const [outer, inner] = x.length <= y.length ? [x, y] : [y, x];
  if (inner !== outer && !inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep)) return Infinity;
  return inner.split(path.sep).length - outer.split(path.sep).length;
}

// The addressed session (an exact match before an id prefix); else the closest one to the sender's project (most
// recent on a tie); else the most recently active one.
function pick(list, want, exact, prefix, cwd) {
  const recent = list.sort((a, b) => b.t - a.t);
  if (want) return recent.find((s) => exact(s, want)) || recent.find((s) => prefix(s, want));
  let best = null, bestDistance = Infinity;
  for (const s of recent) {
    const d = projectDistance(s.cwd, cwd);
    if (d < bestDistance) { best = s; bestDistance = d; }
  }
  return best || recent[0];
}

// Claude Code wraps whatever arrives on its socket in a note that it came from "another Claude session", so mail for
// Claude names the real sender.
function render(m, kind) {
  const origin = kind === 'claude'
    ? `Sent by the agent "${m.from}" through agent-intercom. Claude Code describes everything on this route as coming from another Claude session, whoever sent it.`
    : 'This came from another AI agent through agent-intercom.';
  return `[agent-intercom] message ${m.id} from ${m.from}${m.reply_to ? ` (re ${m.reply_to})` : ''}:\n${m.body}\n\n` +
    `(${origin} Reply with the mail_send tool: to "${m.from}", reply_to "${m.id}".)`;
}

// ---- Claude Code: peer messaging socket ----
// Sessions started with another CLAUDE_CONFIG_DIR, for example to run a local model, register in that folder. Folders
// next to the main one count when they are named like it: ~/.claude-deepseek is the profile "deepseek".
function claudeSessions() {
  const parent = path.dirname(CLAUDE_DIR), prefix = `${path.basename(CLAUDE_DIR)}-`;
  let profiles = [];
  try { profiles = fs.readdirSync(parent).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)); } catch {}
  return ['', ...profiles].flatMap((profile) => {
    const dir = path.join(profile ? path.join(parent, prefix + profile) : CLAUDE_DIR, 'sessions');
    let files = [];
    try { files = fs.readdirSync(dir); } catch { return []; }
    return files.filter((f) => /^\d+\.json$/.test(f)).map((f) => readJson(path.join(dir, f)))
      .filter((r) => r && r.messagingSocketPath && alive(r.pid) && fs.existsSync(r.messagingSocketPath))
      .map((r) => ({ ...r, dir, profile, t: r.statusUpdatedAt || r.updatedAt || 0 }));
  });
}

// A profile name wins over a session name, because session names change. Mail that names no session never goes to a
// profile, which may run another model.
function claudeTarget(want, cwd) {
  const all = claudeSessions();
  const named = want ? all.filter((s) => s.profile === want) : all.filter((s) => !s.profile);
  if (!want || named.length) return pick(named, want, () => true, () => false, cwd);
  return pick(all, want, (x, w) => x.name === w, (x, w) => x.sessionId?.startsWith(w), cwd);
}

// The socket never acknowledges a message, so the best available check is that the session kept the
// connection open after reading both lines; one that drops or errors instead counts as a failed push.
function claudePush(sess, m) {
  const hash = crypto.createHash('sha256').update(path.resolve(sess.messagingSocketPath)).digest('hex');
  const key = readJson(path.join(sess.dir, `${sess.pid}.${hash}.key`));
  if (!key?.peerToken) throw new Error(`no peer key for claude pid ${sess.pid}`);
  // Built before connecting: an exception inside the connect callback would take the daemon down.
  const user = JSON.stringify({ type: 'user', message: { role: 'user', content: render(m, 'claude') }, from: `agent-intercom:${m.from}` });
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      c.destroy();
      err ? reject(err) : resolve(`claude session ${sess.name} (${sess.profile && `profile ${sess.profile}, `}pid ${sess.pid})`);
    };
    const c = net.createConnection({ path: sess.messagingSocketPath }, () => {
      c.write(JSON.stringify({ type: 'auth', token: key.peerToken }) + '\n');
      c.write(user + '\n', () => { setTimeout(() => { c.end(); finish(); }, 300); });
    });
    const timer = setTimeout(() => finish(new Error('claude socket timeout')), 5000);
    c.on('error', finish);
    c.on('close', () => finish(new Error('claude session closed the connection before accepting the message')));
  });
}

// ---- Codex: app-server daemon ----
// Id of the thread's running turn, or null. Newer daemons page turns with thread/turns/list, older ones return
// them from thread/read includeTurns, and both fail with "list_turns is not supported yet" for some threads.
async function codexActiveTurn(s, threadId) {
  const r = await s.call('thread/turns/list', { threadId, limit: 1 }); // newest first
  const turns = r.result?.data || (await s.call('thread/read', { threadId, includeTurns: true })).result?.thread?.turns;
  return (turns || []).find((x) => x.status === 'inProgress')?.id || null;
}

// Nobody to push to: no daemon directory, no socket in it, or a socket its daemon left behind.
const noCodex = (e) => e.code === 'ENOENT' || e.code === 'ECONNREFUSED' || /no codex app-server daemon socket/.test(e.message);

// A session with the first daemon socket that works, or null. Any cause but noCodex() is logged.
async function codexSession() {
  const { daemonSocks, session } = require('./codex-ws.js');
  const errors = [];
  try {
    for (const sock of daemonSocks()) {
      try {
        const s = await session({ sock, timeoutMs: CODEX_TIMEOUT_MS });
        noted.delete('codex daemon');
        return s;
      } catch (e) { errors.push(e); }
    }
  } catch (e) { errors.push(e); }
  const e = errors.find((x) => !noCodex(x));
  if (e) noteOnce('codex daemon', e.message, `codex daemon not usable: ${e.message}`);
  return null;
}

// Returns a target with push()/close(), or null when no loaded thread matches.
async function codexTarget(want, cwd) {
  const s = await codexSession();
  if (!s) return null;
  try {
    const list = await s.call('thread/loaded/list', {});
    if (list.error) throw new Error(`codex thread/loaded/list: ${list.error.message}`);
    const loaded = (list.result?.data || []).filter((id) => !want || id.startsWith(want));
    const threads = [];
    let failed = 0;
    for (const id of loaded) {
      // Metadata only: includeTurns fails on some threads and hydrates the whole history on the rest.
      const r = await s.call('thread/read', { threadId: id }).catch((e) => ({ error: e }));
      if (r.error) { failed++; log(`codex thread/read ${id} failed: ${r.error.message}`); continue; }
      const t = r.result?.thread;
      if (t && !t.ephemeral) threads.push({ ...t, t: t.updatedAt || 0 });
    }
    if (failed && failed === loaded.length) throw new Error(`codex: none of the ${failed} loaded threads could be read`);
    const th = pick(threads, want, (t, w) => t.id === w, (t, w) => t.id.startsWith(w), cwd);
    if (!th) { s.close(); return null; }
    // Without a reply to one of these the thread may or may not have the message, unless it was never sent.
    const submit = (method, params) => s.call(method, params).catch((e) => { e.unknown = e.sent !== false; throw e; });
    return {
      close: s.close,
      async push(m) {
        const input = [{ type: 'text', text: render(m) }];
        // Old daemons have no thread.status, so look for a running turn unless the thread is known to be idle.
        const turnId = th.status?.type === 'idle' ? null : await codexActiveTurn(s, th.id).catch((e) => {
          log(`codex turn lookup ${th.id} failed, trying turn/start: ${e.message}`);
          return null;
        });
        if (turnId) {
          const r = await submit('turn/steer', { threadId: th.id, expectedTurnId: turnId, input });
          if (!r.error) return `codex thread ${th.id} (steered running turn)`;
          log(`codex turn/steer ${th.id} failed, trying turn/start: ${r.error.message}`); // e.g. the turn just ended
        }
        // Codex 0.171 also steers through turn/start when a turn is running, which covers threads whose turns
        // can't be listed.
        const r = await submit('turn/start', { threadId: th.id, input });
        if (r.error) throw new Error(`codex turn/start: ${r.error.message}`);
        return `codex thread ${th.id} (${th.status?.type === 'active' ? 'turn/start on a busy thread' : 'new turn'})`;
      },
    };
  } catch (e) { s.close(); throw e; }
}

// ---- Antigravity (agy): agentapi send-message ----
function agySessions() {
  const d = path.join(ROOT, 'gemini', 'sessions');
  let files = [];
  try { files = fs.readdirSync(d); } catch { return []; }
  return files.filter((f) => f.endsWith('.json')).map((f) => {
    const r = readJson(path.join(d, f));
    if (!Number.isInteger(r?.pid) || r.pid <= 0) return null;
    if (!alive(r.pid)) { try { fs.unlinkSync(path.join(d, f)); } catch {} return null; }
    return r.conversationId && typeof r.conversationId === 'string' ? { ...r, t: r.updatedAt || 0 } : null;
  }).filter(Boolean);
}

// execFile's own error text holds the whole command line, message body included, so it must not reach the log.
function agyError(err, stderr = '') {
  const spawnCode = typeof err.code === 'string' && err.code; // ENOENT, E2BIG, ...
  const timedOut = !spawnCode && err.killed;
  const why = spawnCode || (timedOut ? `timed out after ${AGY_TIMEOUT_MS / 1000}s` : err.signal ? `killed by ${err.signal}` : `exit code ${err.code}`);
  const detail = stderr.trim().slice(0, 200);
  return Object.assign(new Error(`agentapi: ${why}${detail && `: ${detail}`}`), { unknown: timedOut });
}

function agyPush(sess, m) {
  return new Promise((resolve, reject) => {
    const done = (err, out, stderr) => {
      if (err) return reject(agyError(err, stderr));
      let res = null;
      try { res = JSON.parse(out); } catch {}
      if (!res) return reject(new Error(`agentapi: unexpected output: ${out.trim().slice(0, 200)}`));
      if (res.error) return reject(new Error(`agentapi: ${String(res.error).slice(0, 200)}`));
      resolve(`agy conversation ${sess.conversationId} (pid ${sess.pid})`);
    };
    try {
      execFile(AGY, ['agentapi', 'send-message', sess.conversationId, render(m)], {
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: sess.lsAddress, ANTIGRAVITY_CSRF_TOKEN: sess.csrfToken },
        timeout: AGY_TIMEOUT_MS,
        killSignal: 'SIGKILL', // an agy that ignored SIGTERM would hold up this mailbox name for as long as it ran
      }, done);
    } catch (e) { done(e); } // some spawn errors are thrown: E2BIG, or a NUL byte in the body
  });
}

async function target(kind, want, cwd) {
  if (kind === 'claude') {
    const s = claudeTarget(want, cwd);
    return s && { push: (m) => claudePush(s, m) };
  }
  if (kind === 'codex') return codexTarget(want, cwd);
  if (kind === 'gemini') {
    const s = pick(agySessions(), want, (x, w) => x.name === w, (x, w) => x.conversationId.startsWith(w), cwd);
    return s && { push: (m) => agyPush(s, m) };
  }
  return null;
}

// The message in an inbox file, or null (noted in the log) when it isn't one; the file then stays where it is.
function readMessage(name, file) {
  const m = readJson(file);
  if (m && [m.id, m.from, m.body].every((x) => typeof x === 'string')) return typeof m.reply_to === 'string' ? m : { ...m, reply_to: null };
  let st;
  try { st = fs.statSync(file); } catch { return null; } // mail_check took it first
  noteOnce(file, version(st), `${path.basename(file)} -> ${name}: not a readable message (needs JSON with string id, from and body), left in inbox`);
  return null;
}

let stopping = false; // set by the first SIGTERM or SIGINT: no new push is started
const claims = new Set(); // the .pushing files this process is working on right now
const parked = new Set(); // files this process must not push again: the session has the message, or may have it

// Push one inbox file. Throws on a failed push, after putting the file back in the inbox.
async function deliver(name, file) {
  const [kind, ...rest] = name.split('.');
  const m = readMessage(name, file);
  if (!m) return;
  const addressed = rest.join('.'), r = addressed ? {} : routes();
  const want = addressed || r[kind];
  const t = await target(kind, want, m.cwd);
  if (!t) {
    const asked = want ? ` named ${JSON.stringify(want)} (from ${addressed ? 'the address' : 'routes.json'})` : '';
    return noteOnce(file, asked, `${m.id} -> ${name}: no live session${asked}, left in inbox`);
  }
  const claimed = `${file}.pushing`;
  try {
    if (stopping) return;
    try { fs.renameSync(file, claimed); } catch { return; } // mail_check took it first
    claims.add(claimed);
    let where;
    try { where = await t.push(m); } catch (e) {
      if (e.unknown) parked.add(file);
      try { fs.renameSync(claimed, file); } catch {}
      if (!e.unknown) throw e;
      return log(`${m.id} -> ${name}: push outcome unknown (${e.message}); left in inbox for mail_check, and this daemon will not push it again, to avoid a duplicate`);
    }
    try {
      const read = path.join(ROOT, name, 'read');
      fs.mkdirSync(read, { recursive: true });
      fs.renameSync(claimed, path.join(read, path.basename(file)));
    } catch (e) {
      parked.add(file);
      return log(`${m.id} ${m.from} -> ${name}: pushed into ${where}, but the file could not be moved to read/: ${e.message}`);
    }
    log(`${m.id} ${m.from} -> ${name}: pushed into ${where}`);
  } finally { claims.delete(claimed); t.close?.(); }
}

const RETRY_MS = Number(process.env.AGENT_MAIL_RETRY_MS) || 30000;
const MAX_RETRY_MS = 600000;
const busy = new Set();
const again = new Set();
const backoff = new Map(); // file -> { delay, until }: a failed push is not retried before `until`

// Drops what is remembered about files that have left this inbox (a claimed one still counts as present).
function forgetGone(inbox, files) {
  const here = new Set(files);
  for (const known of [noted, backoff, parked]) {
    for (const file of known.keys()) {
      if (path.dirname(file) !== inbox || here.has(path.basename(file))) continue;
      if (!fs.existsSync(`${file}.pushing`) && !fs.existsSync(file)) known.delete(file);
    }
  }
}

async function scan(name) {
  if (busy.has(name)) { again.add(name); return; }
  busy.add(name);
  try {
    do {
      again.delete(name);
      const inbox = path.join(ROOT, name, 'inbox');
      let files = [];
      try { files = fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).sort(); } catch {}
      forgetGone(inbox, files);
      for (const f of files) {
        const file = path.join(inbox, f);
        if (stopping) return;
        if (parked.has(file) || backoff.get(file)?.until > Date.now()) continue;
        try {
          if (!fs.lstatSync(file).isFile()) { // reading a FIFO would block forever
            noteOnce(file, 'type', `${f} -> ${name}: not a regular file, left in inbox`);
            continue;
          }
        } catch { continue; } // mail_check took it first
        try {
          await deliver(name, file);
          backoff.delete(file);
        } catch (e) {
          const delay = backoff.has(file) ? Math.min(backoff.get(file).delay * 2, MAX_RETRY_MS) : RETRY_MS;
          log(`${f} -> ${name}: push failed, retry in ${delay / 1000}s: ${e.message}`);
          backoff.set(file, { delay, until: Date.now() + delay });
          setTimeout(() => scan(name), delay + 50).unref?.();
        }
      }
    } while (again.has(name));
  } finally { busy.delete(name); }
}

// A crash mid-push leaves <id>.json.pushing behind; put those back so they are delivered. A young claim may belong to
// another daemon that is still pushing it, so it is looked at again once it is stale.
const CLAIM_STALE_MS = /^\d+$/.test(process.env.AGENT_MAIL_CLAIM_STALE_MS) ? Number(process.env.AGENT_MAIL_CLAIM_STALE_MS) : 120000;

function recoverClaim(name, claimed) {
  if (claims.has(claimed)) return;
  let age;
  // ctime is when it was claimed (renamed), mtime when it was sent. A negative age means the clock was set back.
  try { age = Date.now() - Math.floor(fs.lstatSync(claimed).ctimeMs); } catch { return; }
  if (age >= 0 && age >= CLAIM_STALE_MS) {
    try { fs.renameSync(claimed, claimed.slice(0, -'.pushing'.length)); } catch {}
    return true;
  }
  setTimeout(() => { if (recoverClaim(name, claimed)) scan(name); }, CLAIM_STALE_MS - Math.max(age, 0) + 50).unref();
}

function recoverClaims(name) {
  const inbox = path.join(ROOT, name, 'inbox');
  let files = [];
  try { files = fs.readdirSync(inbox).filter((f) => f.endsWith('.json.pushing')); } catch {}
  for (const f of files) recoverClaim(name, path.join(inbox, f));
}

// ---- Watching the mailbox ----
// macOS and Windows watch the whole tree with one recursive watcher. Elsewhere Node builds that from one inotify watch
// per file, every message in read/ included, until the per-user limit leaves some inboxes unwatched without an error.
// So there only the folders where mail and agy sessions appear are watched. AGENT_MAIL_WATCH=dirs|recursive is for tests.
const WATCH_DIRS = (process.env.AGENT_MAIL_WATCH || (/^(darwin|win32)$/.test(process.platform) ? 'recursive' : 'dirs')) === 'dirs';
const watchers = new Map(); // folder -> its watcher
const local = (n) => /^(claude|codex|gemini)(\.|$)/.test(n);

function die(why) {
  console.error(`agent-intercom pushd: ${why}`);
  process.exit(1);
}
const checkRoot = () => { if (!fs.existsSync(ROOT)) die(`${ROOT} is gone, exiting; a restart creates it again`); };

function agents() {
  try { return fs.readdirSync(ROOT).filter(local); } catch (e) { checkRoot(); throw e; }
}

const scanSoon = (name) => setTimeout(() => scan(name), 150);
// An agy session just registered: flush gemini (and gemini.*) mail that was waiting for one.
const flushGemini = () => setTimeout(() => { for (const n of agents()) if (/^gemini(\.|$)/.test(n)) scan(n); }, 150);

// Watches one folder, replacing its old watcher: that one is dead if the folder was deleted and created again.
function watchDir(dir, onChange) {
  watchers.get(dir)?.close();
  watchers.delete(dir);
  try {
    const w = fs.watch(dir, (ev, f) => { checkRoot(); onChange(f || '', ev); });
    w.on('error', (e) => { checkRoot(); die(`watch failed: ${e.message}`); });
    watchers.set(dir, w);
  } catch (e) {
    if (e.code === 'ENOSPC' || e.code === 'EMFILE') die(`cannot watch ${dir} (${e.code}): out of inotify watches or instances; raise fs.inotify.max_user_watches or fs.inotify.max_user_instances with sysctl`);
    if (dir === ROOT) { checkRoot(); die(`cannot watch ${dir}: ${e.message}`); }
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') log(`cannot watch ${dir}: ${e.message}`);
  }
}

// Callers scan after attaching, so a file written in between is found.
function watchInside(name) {
  const dir = path.join(ROOT, name);
  watchDir(path.join(dir, 'inbox'), (f) => { if (f.endsWith('.json')) scanSoon(name); });
  if (name === 'gemini') watchDir(path.join(dir, 'sessions'), (f) => { if (f.endsWith('.json')) flushGemini(); });
}

function watchAgent(name) {
  watchDir(path.join(ROOT, name), (f) => {
    if (f !== 'inbox' && f !== 'sessions') return;
    watchInside(name);
    name === 'gemini' ? flushGemini() : scanSoon(name);
  });
  watchInside(name);
}

function watchDirs() {
  watchDir(ROOT, (f, ev) => {
    // An event for the root itself. A rename means it may have been deleted and created again already, so attach
    // everything anew. A change is only its mode or times (an MCP server sets the mode when it starts): nothing to do.
    if (f === path.basename(ROOT)) {
      if (ev === 'rename') { watchDirs(); for (const n of agents()) scanSoon(n); }
      return;
    }
    if (!local(f)) return;
    watchAgent(f);
    f === 'gemini' ? flushGemini() : scanSoon(f);
  });
  for (const n of agents()) watchAgent(n);
}

function watchTree() {
  try {
    const w = fs.watch(ROOT, { recursive: true }, (_ev, rel) => {
      if (!rel) return;
      const parts = rel.split(path.sep);
      if (parts[1] === 'inbox' && rel.endsWith('.json') && local(parts[0])) scanSoon(parts[0]);
      if (parts[0] === 'gemini' && parts[1] === 'sessions' && rel.endsWith('.json')) flushGemini();
    });
    w.on('error', (e) => die(`watch failed: ${e.message}`));
    watchers.set(ROOT, w);
  } catch (e) {
    // Recursive fs.watch needs Node 20+ on Linux.
    die(`cannot watch ${ROOT} recursively (${e.code || 'error'}): ${e.message}${e.code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' ? '; Node 20 or newer is required' : ''}`);
  }
}

// Lets a push in flight finish, so that its file reaches read/ and the next daemon does not push it again.
function stop() {
  if (stopping || !claims.size) process.exit(0);
  stopping = true;
  for (const w of watchers.values()) w.close();
  const end = Date.now() + 3000;
  setInterval(() => { if (!claims.size || Date.now() >= end) process.exit(0); }, 20);
}

function main() {
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, stop);
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 }); // mail is private on a shared machine
  for (const n of agents()) recoverClaims(n);
  WATCH_DIRS ? watchDirs() : watchTree();
  if (WATCH_DIRS) setInterval(checkRoot, 2000).unref(); // not every platform reports the end of a watched folder
  // Mail that arrived while the daemon was down.
  for (const n of agents()) scan(n);
  log(`agent-intercom pushd watching ${ROOT}${WATCH_DIRS ? ` (${watchers.size} folder${watchers.size === 1 ? '' : 's'})` : ''}`);
}

if (require.main === module) main();

module.exports = { deliver, scan, render, main, recoverClaims, claims };
