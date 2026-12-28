// MCP Events (protocol 2026-07-28): server/discover, resultType, and the mail.received poll event.
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SERVER = path.join(__dirname, '..', 'server.js');
const VERSION = require('../package.json').version;
const MODERN = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
const AGE_MS = 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-intercom-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function client(t, name, dir) {
  const env = { PATH: process.env.PATH, HOME: dir, AGENT_NAME: name, AGENT_MAIL_DIR: dir, AGENT_MAIL_EVENT_AGE_MS: String(AGE_MS) };
  const p = spawn(process.execPath, [SERVER], { env });
  t.after(() => p.kill());
  const waiting = new Map();
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  p.stdin.on('error', () => {});
  let n = 0;
  const rpc = (method, params) => new Promise((res) => {
    const id = ++n;
    waiting.set(id, res);
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const poll = async (cursor, extra = {}) => {
    const r = await rpc('events/poll', { _meta: MODERN, name: 'mail.received', arguments: {}, cursor, ...extra });
    assert.ok(r.result, JSON.stringify(r.error));
    return r.result;
  };
  return { rpc, poll };
}

// Puts a message straight into an inbox, as mail_send does: temp file, then rename.
function deliver(dir, to, id, { from = 'b', sent = new Date().toISOString() } = {}) {
  const inbox = path.join(dir, to, 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, `.${id}.tmp`), JSON.stringify({ id, from, to, body: `body of ${id}`, reply_to: null, sent }));
  fs.renameSync(path.join(inbox, `.${id}.tmp`), path.join(inbox, `${id}.json`));
  return path.join(inbox, `${id}.json`);
}

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const ids = (result) => result.events.map((e) => e.data.id);

test('server/discover offers 2026-07-28 with the events extension', async (t) => {
  const a = client(t, 'a', tmp(t));
  const { result } = await a.rpc('server/discover', { _meta: MODERN });
  assert.deepStrictEqual(result, {
    resultType: 'complete',
    supportedVersions: ['2026-07-28'],
    capabilities: { tools: {}, extensions: { 'io.modelcontextprotocol/events': {} } },
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'agent-intercom', version: VERSION } },
    instructions: 'You are agent "a" on a mailbox shared with other coding agents. Use mail_peers to see who is there, mail_send to message one, and mail_check to read replies.',
  });
});

test('modern requests get resultType, legacy sessions answer as before', async (t) => {
  const a = client(t, 'a', tmp(t));
  const init = (await a.rpc('initialize', { protocolVersion: '2025-06-18' })).result;
  assert.deepStrictEqual(Object.keys(init), ['protocolVersion', 'capabilities', 'serverInfo', 'instructions']);
  assert.deepStrictEqual(init.capabilities, { tools: {} });
  const legacy = (await a.rpc('tools/list')).result;
  assert.deepStrictEqual(Object.keys(legacy), ['tools']);
  const modern = (await a.rpc('tools/list', { _meta: MODERN })).result;
  assert.strictEqual(modern.resultType, 'complete');
  assert.deepStrictEqual(modern.tools, legacy.tools);
  const peers = (await a.rpc('tools/call', { _meta: MODERN, name: 'mail_peers', arguments: {} })).result;
  assert.strictEqual(peers.resultType, 'complete');
  assert.match(peers.content[0].text, /^a \(you\)/);
  assert.strictEqual((await a.rpc('tools/call', { name: 'mail_peers', arguments: {} })).result.resultType, undefined);
  assert.deepStrictEqual((await a.rpc('ping', { _meta: MODERN })).result, { resultType: 'complete' });
  assert.deepStrictEqual((await a.rpc('ping')).result, {});
});

test('events/list describes mail.received', async (t) => {
  const a = client(t, 'a', tmp(t));
  const { result } = await a.rpc('events/list', { _meta: MODERN });
  assert.strictEqual(result.resultType, 'complete');
  assert.strictEqual(result.events.length, 1);
  const [e] = result.events;
  assert.strictEqual(e.name, 'mail.received');
  assert.ok(e.title);
  assert.match(e.description, /mail_check/);
  assert.match(e.description, /untrusted/);
  assert.deepStrictEqual(e.delivery, ['poll']);
  assert.deepStrictEqual(e.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.deepStrictEqual(Object.keys(e.payloadSchema.properties), ['id', 'from']);
  assert.deepStrictEqual(e.payloadSchema.required, ['id', 'from']);
});

test('a null cursor starts from now: mail already waiting is not replayed', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  deliver(dir, 'a', '1-old', { sent: ago(60000) });
  const first = await a.poll(null);
  assert.deepStrictEqual(first.events, []);
  assert.strictEqual(typeof first.cursor, 'string');
  assert.deepStrictEqual({ ...first, cursor: '' }, { resultType: 'complete', events: [], cursor: '', truncated: false, hasMore: false, nextPollMs: 3000 });
  await sleep(AGE_MS + 50);
  assert.deepStrictEqual((await a.poll(first.cursor)).events, []);
});

test('new mail live push did not take is reported once, after it is old enough', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  let { cursor } = await a.poll(null);

  deliver(dir, 'a', '2-new', { from: 'codex' });
  let r = await a.poll(cursor);
  assert.deepStrictEqual(r.events, [], 'too young: push may still take it');
  await sleep(AGE_MS + 50);
  r = await a.poll(r.cursor);
  assert.strictEqual(r.events.length, 1);
  const [e] = r.events;
  assert.deepStrictEqual(e.data, { id: '2-new', from: 'codex' });
  assert.strictEqual(e.name, 'mail.received');
  assert.strictEqual(typeof e.eventId, 'string');
  assert.ok(!Number.isNaN(Date.parse(e.timestamp)));
  cursor = r.cursor;
  assert.deepStrictEqual((await a.poll(cursor)).events, [], 'reported once');

  // Seen first by a poll: a sent time in the future (a skewed clock) still fires once the poll has seen it long enough.
  deliver(dir, 'a', '3-skew', { sent: new Date(Date.now() + 3600000).toISOString() });
  r = await a.poll(cursor);
  assert.deepStrictEqual(r.events, []);
  await sleep(AGE_MS + 50);
  r = await a.poll(r.cursor);
  assert.deepStrictEqual(ids(r), ['3-skew']);

  // Sent long enough ago: reported on the first poll that sees it.
  deliver(dir, 'a', '4-late', { sent: ago(60000) });
  assert.deepStrictEqual(ids(await a.poll(r.cursor)), ['4-late']);
});

test('mail being pushed or already pushed is never reported, and polling moves nothing', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  const { cursor } = await a.poll(null);
  const claimed = deliver(dir, 'a', '5-claimed', { sent: ago(60000) });
  fs.renameSync(claimed, `${claimed}.pushing`);
  const pushed = deliver(dir, 'a', '6-pushed', { sent: ago(60000) });
  fs.renameSync(pushed, path.join(dir, 'a', 'read', '6-pushed.json'));
  deliver(dir, 'b', '7-other', { sent: ago(60000) });
  const inbox = path.join(dir, 'a', 'inbox');
  fs.writeFileSync(path.join(inbox, '8-junk.json'), '{"not": "a message"');
  const before = fs.readdirSync(inbox).sort();
  let r = await a.poll(cursor);
  await sleep(AGE_MS + 50);
  r = await a.poll(r.cursor);
  assert.deepStrictEqual(r.events, []);
  assert.deepStrictEqual(fs.readdirSync(inbox).sort(), before);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'a', 'read')), ['6-pushed.json']);
});

test('the cursor keeps only mail still in the inbox', async (t) => {
  const dir = tmp(t);
  const a = client(t, 'a', dir);
  await a.rpc('ping');
  deliver(dir, 'a', '1-start');
  let { cursor } = await a.poll(null);
  assert.deepStrictEqual(JSON.parse(cursor), { told: ['1-start.json'], seen: {} });
  deliver(dir, 'a', '2-told', { sent: ago(60000) });
  deliver(dir, 'a', '3-young');
  const r = await a.poll(cursor);
  assert.deepStrictEqual(ids(r), ['2-told']);
  const c = JSON.parse(r.cursor);
  assert.deepStrictEqual(c.told, ['1-start.json', '2-told.json']);
  assert.deepStrictEqual(Object.keys(c.seen), ['3-young.json']);

  assert.match((await a.rpc('tools/call', { name: 'mail_check', arguments: {} })).result.content[0].text, /body of 1-start[\s\S]*body of 2-told[\s\S]*body of 3-young/);
  cursor = (await a.poll(r.cursor)).cursor;
  assert.deepStrictEqual(JSON.parse(cursor), { told: [], seen: {} });
});

test('an unknown event, any arguments or a bad cursor is invalid params', async (t) => {
  const a = client(t, 'a', tmp(t));
  for (const params of [
    { name: 'mail.sent', arguments: {}, cursor: null },
    { arguments: {}, cursor: null },
    { name: 'mail.received', arguments: { from: 'b' }, cursor: null },
    { name: 'mail.received', arguments: 'x', cursor: null },
    { name: 'mail.received', arguments: [], cursor: null },
    { name: 'mail.received', arguments: {}, cursor: 'not json' },
    { name: 'mail.received', arguments: {}, cursor: 5 },
  ]) {
    const r = await a.rpc('events/poll', { _meta: MODERN, ...params });
    assert.strictEqual(r.error?.code, -32602, JSON.stringify(params));
  }
  assert.ok((await a.rpc('events/poll', { name: 'mail.received', cursor: null })).result, 'arguments may be left out');
  assert.strictEqual((await a.rpc('events/poll', null)).error?.code, -32602, 'params null');
});
