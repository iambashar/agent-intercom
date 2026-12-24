// server.js on its own: edge cases of the three tools, with one MCP stdio process per agent.
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-intercom-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// HOME is always a temp dir, so not even the default mailbox can be the real one.
function client(t, name, dir, { home = dir } = {}) {
  const env = { PATH: process.env.PATH, HOME: home, AGENT_NAME: name };
  if (dir) env.AGENT_MAIL_DIR = dir;
  const p = spawn(process.execPath, [SERVER], { env });
  t.after(() => p.kill());
  const seen = [];
  const waiting = new Map();
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      seen.push(msg);
      waiting.get(msg.id)?.(msg);
    }
  });
  p.stdin.on('error', () => {});
  let n = 0;
  const raw = (line) => p.stdin.write(line + '\n');
  const rpc = (method, params, id = ++n) => new Promise((res) => {
    waiting.set(id, res);
    raw(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
  const call = async (tool, args = {}, id) => {
    const { result } = await rpc('tools/call', { name: tool, arguments: args }, id);
    return { text: result.content[0].text, isError: !!result.isError };
  };
  return { rpc, raw, call, seen };
}

test('a cancelled mail_check leaves later mail for the next one', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  const b = client(t, 'b', dir);
  await a.rpc('ping');
  a.call('mail_check', { wait_seconds: 5 }, 'X');
  await sleep(50);
  for (const requestId of ['unknown', 'X']) a.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }));
  await a.rpc('ping');
  await b.call('mail_send', { to: 'a', body: 'still here' });
  await sleep(500); // longer than one poll of the cancelled wait
  assert.match((await a.call('mail_check')).text, /still here/);
  assert.ok(!a.seen.some((m) => m.id === 'X'), 'no response for the cancelled request');
});

test('a waiting mail_check takes a new message before the push daemon can claim it', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  const inbox = path.join(dir, 'a', 'inbox');
  // The wait polls every 400 ms, so only the inbox watcher can beat a claim made 200 ms after the message lands.
  // Winning one round of three is enough: polling alone never does, and a loaded machine may be late once.
  let won = false;
  for (let i = 1; i <= 3 && !won; i++) {
    const file = path.join(inbox, `${i}-x.json`);
    const got = a.call('mail_check', { wait_seconds: 5 });
    await sleep(50);
    fs.writeFileSync(path.join(inbox, '.new.tmp'), JSON.stringify({ id: `${i}-x`, from: 'b', body: `round ${i}` }));
    fs.renameSync(path.join(inbox, '.new.tmp'), file);
    await sleep(200);
    try { fs.renameSync(file, `${file}.pushing`); fs.renameSync(`${file}.pushing`, file); } catch (e) { assert.strictEqual(e.code, 'ENOENT'); won = true; }
    assert.match((await got).text, new RegExp(`round ${i}`));
  }
  assert.ok(won, 'the daemon could claim the message in every round');
});

test('one bad inbox entry neither hides nor blocks the good messages', { timeout: 10000 }, async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  const inbox = path.join(dir, 'a', 'inbox');
  const put = (f, s) => fs.writeFileSync(path.join(inbox, f), s);
  put('1-null.json', 'null');
  put('2-broken.json', '{"id": "2-bro');
  put('3-body.json', JSON.stringify({ id: '3-body', from: 'b', body: { text: 'hi' } }));
  put('4-good.json', JSON.stringify({ id: '4-good', from: 'b', body: 'good body', reply_to: { x: 1 }, sent: 5 }));
  const fifo = spawnSync('mkfifo', [path.join(inbox, '0-fifo.json')]).status === 0;
  const answer = await Promise.race([a.call('mail_check'), sleep(3000)]);
  assert.ok(answer, 'mail_check answered');
  const parts = answer.text.split('\n\n---\n\n');
  const kept = (f) => `[unreadable message, kept at ${path.join(dir, 'a', 'read', f)}]`;
  assert.deepStrictEqual(parts, [kept('1-null.json'), kept('2-broken.json'), kept('3-body.json'), '[4-good] from b:\ngood body']);
  for (const f of ['1-null.json', '2-broken.json', '3-body.json']) assert.ok(fs.existsSync(path.join(dir, 'a', 'read', f)), f);
  assert.deepStrictEqual(fs.readdirSync(inbox), fifo ? ['0-fifo.json'] : []);
});

test('mail_send refuses bad input and writes nothing', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  for (const [args, why] of [
    [{ to: 'co dex', body: 'x' }, /invalid recipient "co dex": names use .*call mail_peers/],
    [{ to: 'claude.my session', body: 'x' }, /invalid recipient/],
    [{ to: '@codex', body: 'x' }, /invalid recipient/],
    [{ to: ['codex'], body: 'x' }, /invalid recipient/],
    [{ body: 'x' }, /invalid recipient/],
    [{ to: 'codex', body: { text: 'x' } }, /body must be/],
    [{ to: 'codex', body: 5 }, /body must be/],
    [{ to: 'codex', body: '' }, /body must be/],
    [{ to: 'codex', body: 'x', reply_to: 5 }, /reply_to must be/],
  ]) {
    const r = await a.call('mail_send', args);
    assert.ok(r.isError, JSON.stringify(args));
    assert.match(r.text, why);
  }
  assert.deepStrictEqual(fs.readdirSync(dir), ['a']);
  for (const reply_to of [undefined, null, '', '1-abc']) assert.match((await a.call('mail_send', { to: ' codex\n', body: 'x', reply_to })).text, /^sent \S+ to codex/);
});

test('mail_send says how a session address is delivered', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  const note = async (to) => (await a.call('mail_send', { to, body: 'x' })).text.replace(/^sent \S+ to \S+/, '');
  assert.strictEqual(await note('claude.api'), ' (session address: delivered by live push only if a session named "api" is open now; mail_check as "claude" does not read it)');
  assert.strictEqual(await note('codex'), ' (no agent named "codex" has started yet; it will see this when it does)');
  assert.match(await note('helper.api'), /no agent named "helper\.api" has started yet/);
  fs.writeFileSync(path.join(dir, 'claude.api', 'alive'), String(Date.now()));
  assert.strictEqual(await note('claude.api'), '');
  assert.strictEqual(await note('a'), '');
});

test('the mailbox root is private, but a custom folder that exists keeps its mode', async (t) => {
  const old = process.umask(0o022);
  t.after(() => process.umask(old));
  const mode = (d) => (fs.statSync(d).mode & 0o777).toString(8);
  const fresh = path.join(tmp(t), 'mail');
  await client(t, 'a', fresh).rpc('ping');
  assert.strictEqual(mode(fresh), '700');

  const home = tmp(t);
  fs.mkdirSync(path.join(home, '.agent-mail'), { mode: 0o755 });
  await client(t, 'a', null, { home }).rpc('ping');
  assert.strictEqual(mode(path.join(home, '.agent-mail')), '700');

  const shared = tmp(t);
  fs.chmodSync(shared, 0o755);
  await client(t, 'a', shared).rpc('ping');
  assert.strictEqual(mode(shared), '755');
});

test('mail_check works again after its folders were deleted', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  const b = client(t, 'b', dir);
  await Promise.all([a.rpc('ping'), b.rpc('ping')]);
  fs.rmSync(path.join(dir, 'a', 'read'), { recursive: true });
  await b.call('mail_send', { to: 'a', body: 'after read' });
  assert.match((await a.call('mail_check')).text, /after read/);
  fs.rmSync(path.join(dir, 'a'), { recursive: true });
  assert.strictEqual((await a.call('mail_check')).text, 'no new messages');
});

test('an unusable AGENT_MAIL_DIR is reported in one line', (t) => {
  const cwd = tmp(t);
  fs.writeFileSync(path.join(cwd, 'file'), '');
  const start = (dir) => spawnSync(process.execPath, [SERVER], { cwd, input: '', encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: cwd, AGENT_NAME: 'a', AGENT_MAIL_DIR: dir } });

  const tilde = start('~/x');
  assert.strictEqual(tilde.status, 1);
  assert.match(tilde.stderr, /^agent-intercom: .*"~" is not expanded.*absolute path.*\n$/);
  const under = start(path.join(cwd, 'file', 'mail'));
  assert.strictEqual(under.status, 1);
  assert.match(under.stderr, /^agent-intercom: cannot use mailbox .*file\/mail: ENOTDIR.*\n$/);
  assert.deepStrictEqual(fs.readdirSync(cwd), ['file']);

  const relative = start('mail');
  assert.strictEqual(relative.status, 0);
  assert.match(relative.stderr, /^agent-intercom: .*"mail" is relative.*\n$/);
  assert.ok(fs.existsSync(path.join(cwd, 'mail', 'a', 'inbox')));
  assert.strictEqual(start(path.join(cwd, 'abs')).stderr, '');
});

test('messages sent together are read in the order they were sent', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  const order = Array.from({ length: 50 }, (_, i) => `m${i}`);
  await Promise.all(order.map((body) => a.call('mail_send', { to: 'a', body })));
  assert.deepStrictEqual((await a.call('mail_check')).text.match(/^m\d+$/gm), order);
});

test('mail_peers survives an alive file without a valid time', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  const values = { b: 'garbage', c: '', d: '-5', e: '1e300' };
  for (const [name, v] of Object.entries(values)) {
    fs.mkdirSync(path.join(dir, name, 'inbox'), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'alive'), v);
  }
  const r = await a.call('mail_peers');
  assert.match(r.text, /^a \(you\) - last started \d{4}-/m);
  for (const name of Object.keys(values)) assert.match(r.text, new RegExp(`^${name} - last started unknown$`, 'm'));
});

test('input lines that are not JSON objects are ignored', { timeout: 5000 }, async (t) => {
  const a = client(t, 'a', tmp(t));
  for (const line of ['null', '5', '"x"', '[]', '{']) a.raw(line);
  await sleep(200); // a ping in the same chunk would be answered before a crash
  const answer = await Promise.race([a.rpc('ping'), sleep(2000)]);
  assert.deepStrictEqual(answer?.result, {});
  assert.strictEqual(a.seen.length, 1);
});
