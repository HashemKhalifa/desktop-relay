import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { createSession, closeSession, type SessionCtx } from '../src/session.ts';
import { ResultStore } from '../src/results.ts';
import { Upstream } from '../src/upstream.ts';

// Stands in for the `t3` command at its documented interface: flags as --x or --x=y,
// positionals after the flags or after `--`, and `-` meaning "read the message from
// stdin". It keeps threads on disk, so a test can read back what T3 Code received.
const FAKE_T3 = `
import fs from 'node:fs';
const [db, , command, ...rest] = process.argv.slice(2);
const flags = {}, positional = [];
let literal = false;
for (const a of rest) {
  if (!literal && a === '--') literal = true;
  else if (!literal && a.startsWith('--')) { const [, k, v] = /^--([^=]+)=?([^]*)$/.exec(a); flags[k] = v; }
  else positional.push(a);
}
const fail = (m) => { console.error(m); process.exit(1); };
const threads = fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, 'utf8')) : [];
const text = (a) => a === '-' ? fs.readFileSync(0, 'utf8') : a;
const find = () => threads.find(t => t.threadId === positional[0]) ?? fail('no such thread');
let out;
if (command === 'start') {
  const [project, message] = positional;
  if (project === '/hang') await new Promise(r => setTimeout(r, 60_000));
  const { json, ...options } = flags;
  out = { threadId: 'thread-' + threads.length, project, title: 'untitled', status: 'running', pendingRequestCount: project === '/asks' ? 1 : 0, ...options, messages: [{ role: 'user', text: text(message) }] };
  threads.unshift(out);
} else if (command === 'send') { const t = find(); t.messages.push({ role: 'user', text: text(positional[1]) }); out = { threadId: t.threadId }; }
else if (command === 'list') out = threads.filter(t => t.project === flags.project);
else if (command === 'show') { const t = find(); out = { thread: t, error: null, messages: t.messages.slice(-Number(flags.messages)) }; }
fs.writeFileSync(db, JSON.stringify(threads));
console.log(JSON.stringify(out));`;

async function relay(t: TestContext, options: { tools?: string[] | 'all'; t3?: string[] | false; rpcDeadlineMs?: number } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-t3-'));
  const fake = path.join(directory, 't3.mjs');
  const db = path.join(directory, 'threads.json');
  fs.writeFileSync(fake, FAKE_T3);
  // A tiny real MCP child, so sessions and upstream calls run for real.
  const child = path.join(directory, 'upstream.mjs');
  fs.writeFileSync(child, `
    import { Server } from '${import.meta.resolve('@modelcontextprotocol/sdk/server/index.js')}';
    import { StdioServerTransport } from '${import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js')}';
    import { ListToolsRequestSchema } from '${import.meta.resolve('@modelcontextprotocol/sdk/types.js')}';
    const s = new Server({ name: 'u', version: '1' }, { capabilities: { tools: {} } });
    s.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: 'upstream_tool', inputSchema: { type: 'object' } }] }));
    await s.connect(new StdioServerTransport());`);
  const upstream = new Upstream(process.execPath, [child], directory, 'test');
  await upstream.start();
  const principal = { id: 'p', name: 'p', enabled: true, tools: options.tools ?? 'all' as const, allowSharedHistory: false, ratePerMinute: 60 };
  const credential = { id: 'c', principalId: 'p', kind: 'bearer' as const, secretSha256: '', createdAt: new Date().toISOString() };
  const audit: string[] = [];
  const ctx: SessionCtx = {
    upstream, storeRef: { current: { version: 1, principals: [principal], credentials: [credential] } }, sessions: new Map(), version: 'test',
    rpcDeadlineMs: options.rpcDeadlineMs ?? 15_000, maxSessions: 10, results: new ResultStore(),
    t3Cmd: options.t3 === false ? undefined : options.t3 ?? [process.execPath, fake, db],
    audit(event, fields) { audit.push(JSON.stringify({ event, ...fields })); },
  };
  const server = http.createServer(async (req, res) => {
    const id = req.headers['mcp-session-id'];
    const session = typeof id === 'string' ? ctx.sessions.get(id) : createSession(ctx, principal, credential);
    if (!session) { res.writeHead(503).end(); return; }
    await session.transport.handleRequest(req, res);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new Client({ name: 't3-test', version: '1' });
  t.after(async () => {
    await client.close();
    for (const session of [...ctx.sessions.values()]) closeSession(ctx, session);
    await upstream.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true });
  });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0].text;
    return { isError: result.isError === true, text, json: () => JSON.parse(text) };
  };
  const tools = async () => (await client.listTools()).tools.map(tool => tool.name).sort();
  const received = () => fs.existsSync(db) ? JSON.parse(fs.readFileSync(db, 'utf8')) : [];
  return { call, tools, received, audit };
}

const T3 = ['t3_list_threads', 't3_read_thread', 't3_send_message', 't3_start_thread'];

test('a client can start a T3 thread, message it, read it back, and find it in the list', async (t) => {
  const { call } = await relay(t);
  const { threadId } = (await call('t3_start_thread', { project: '/p', message: 'first', title: 'My task' })).json();
  await call('t3_start_thread', { project: '/p', message: 'other' });
  await call('t3_start_thread', { project: '/elsewhere', message: 'unrelated' });
  assert.equal((await call('t3_send_message', { threadId, message: 'second' })).isError, false);

  const read = (await call('t3_read_thread', { threadId })).json();
  assert.equal(read.thread.title, 'My task');
  assert.equal(read.thread.status, 'running');
  assert.deepEqual(read.messages.map((m: { text: string }) => m.text), ['first', 'second']);
  assert.deepEqual((await call('t3_read_thread', { threadId, messages: 1 })).json().messages.map((m: { text: string }) => m.text), ['second']);

  const ids = (list: { threadId: string }[]) => list.map(x => x.threadId);
  assert.deepEqual(ids((await call('t3_list_threads', { project: '/p' })).json()), ['thread-1', threadId]);
  assert.deepEqual(ids((await call('t3_list_threads', { project: '/p', limit: 1 })).json()), ['thread-1']);
});

test('a client can tell a thread that is waiting for an answer from one that is working', async (t) => {
  const { call } = await relay(t);
  await call('t3_start_thread', { project: '/p', message: 'x' });
  await call('t3_start_thread', { project: '/asks', message: 'x' });
  assert.equal((await call('t3_read_thread', { threadId: 'thread-0' })).json().thread.pendingRequestCount, 0);
  assert.equal((await call('t3_read_thread', { threadId: 'thread-1' })).json().thread.pendingRequestCount, 1);
});

test('T3 Code receives exactly what the client sent, even when it looks like flags or shell code', async (t) => {
  const { call, received } = await relay(t);
  const hostile = '--wait --model=x\n"$HOME" `id` $(id) \'; echo 😀';
  await call('t3_start_thread', { project: '--json', message: hostile, title: '--provider=evil', worktree: '--main', branch: 'b=c' });
  const [thread] = received();
  assert.equal(thread.project, '--json');
  assert.equal(thread.title, '--provider=evil');
  assert.equal(thread.worktree, '--main');
  assert.equal(thread.branch, 'b=c');
  assert.equal(thread.messages[0].text, hostile);
  assert.equal(thread.provider, undefined);
  assert.equal(thread.wait, undefined);
  await call('t3_send_message', { threadId: thread.threadId, message: '--' });
  assert.equal(received()[0].messages[1].text, '--');
});

test('invalid T3 arguments are refused before anything reaches T3 Code', async (t) => {
  const { call, received } = await relay(t);
  for (const [name, args] of [
    ['t3_start_thread', { project: '/p' }],
    ['t3_start_thread', { project: '/p', message: ' ' }],
    ['t3_start_thread', { project: '../p', message: 'x' }],
    ['t3_start_thread', { project: '/p', message: 'x', branch: 'needs-worktree' }],
    ['t3_start_thread', { project: '/p', message: 'x', provider: 'needs-model' }],
    ['t3_start_thread', { project: '/p', message: 'x', wait: true }],
    ['t3_start_thread', { project: ['/p'], message: 'x' }],
  ] as const) {
    await assert.rejects(call(name, args), { code: ErrorCode.InvalidParams }, JSON.stringify(args));
  }
  assert.deepEqual(received(), []);
  await call('t3_start_thread', { project: '/p', message: 'x', worktree: 'main', branch: 'b', provider: 'codex', model: 'm' });
  assert.equal(received().length, 1);
});

test('T3 tools appear only when the operator enabled them', async (t) => {
  assert.deepEqual((await (await relay(t)).tools()).filter(n => n.startsWith('t3_')), T3);
  const off = await relay(t, { t3: false });
  assert.deepEqual((await off.tools()).filter(n => n.startsWith('t3_')), []);
  assert.ok((await off.tools()).includes('upstream_tool'));
  await assert.rejects(off.call('t3_list_threads', { project: '/p' }), { code: ErrorCode.MethodNotFound });
});

test('a credential can use only the T3 tools it was granted', async (t) => {
  const { call, tools, received } = await relay(t, { tools: ['t3_list_threads'] });
  assert.deepEqual((await tools()).filter(n => n.startsWith('t3_') || n === 'upstream_tool'), ['t3_list_threads']);
  assert.deepEqual((await call('t3_list_threads', { project: '/p' })).json(), []);
  await assert.rejects(call('t3_start_thread', { project: '/p', message: 'x' }), { code: ErrorCode.MethodNotFound });
  assert.deepEqual(received(), []);
});

test('T3 failures come back as tool errors the model can read', async (t) => {
  const { call } = await relay(t);
  const missing = await call('t3_read_thread', { threadId: 'missing' });
  assert.equal(missing.isError, true);
  assert.equal(missing.text, 'no such thread');
  const uninstalled = await relay(t, { t3: ['/nonexistent/t3'] });
  assert.equal((await uninstalled.call('t3_list_threads', { project: '/p' })).isError, true);
});

test('a T3 start that times out is an error, not a hang', async (t) => {
  const { call } = await relay(t, { rpcDeadlineMs: 1500 });
  assert.equal((await call('t3_start_thread', { project: '/hang', message: 'x' })).isError, true);
});

test('the audit log records T3 calls but never message text', async (t) => {
  const { call, audit } = await relay(t);
  await call('t3_start_thread', { project: '/p', message: 'confidential-text' });
  assert.ok(audit.some(line => line.includes('t3_start_thread')));
  assert.ok(!audit.join('\n').includes('confidential-text'));
});
