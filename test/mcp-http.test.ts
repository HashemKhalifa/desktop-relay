import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError, ErrorCode, type CallToolRequest, type CompatibilityCallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { createMcpDispatcher } from '../src/mcp-http.ts';
import { closeSession, type SessionCtx } from '../src/session.ts';
import { Upstream } from '../src/upstream.ts';
import { ResultStore } from '../src/results.ts';
import * as creds from '../src/creds.ts';
import { relayStatus } from '../src/identity.ts';
import { createJobService, type JobExecution } from '../src/jobs.ts';

const protocol = '2026-07-28';
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
const viewerUri = 'ui://desktop-relay/file-viewer-v1.html';
const largeText = 'captured-😀-é\n'.repeat(5000);

function messages(text: string): Record<string, any>[] {
  return text.startsWith('event:') || text.startsWith('data:')
    ? text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    : text ? [JSON.parse(text)] : [];
}

function content(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).filter(block => block.type === 'text').map(block => block.text ?? '').join('\n');
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('test condition did not become true');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function fixture() {
  const store = creds.emptyStore();
  const owner = creds.mint(store, { name: 'owner', kind: 'bearer', tools: 'all', allowSharedHistory: false });
  const other = creds.mint(store, { name: 'other', kind: 'bearer', tools: ['read_file'], allowSharedHistory: false });
  const events: Array<Record<string, unknown>> = [];
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const upstream = new Upstream(process.execPath, [], process.cwd(), 'test');
  upstream.state = 'running';
  upstream.generation = 1;
  const tools: Tool[] = ['read_file', 'fixture_effect', 'set_config_value'].map(name => ({ name, inputSchema: { type: 'object' } }));
  upstream.toolInventory = () => tools;
  let afterDispatch: (() => void) | undefined;
  let afterAdmission: (() => void | Promise<void>) | undefined;
  upstream.getClient = () => ({ generation: upstream.generation, client: {
    async listResources() { return { resources: [{ uri: 'fixture://private', name: 'not advertised' }] }; },
    async readResource() { throw new Error('unadvertised resources must not reach upstream'); },
    async request(request: CallToolRequest, _schema: unknown, options: { signal: AbortSignal; onprogress?: (value: { progress: number; total: number; message?: string }) => void }): Promise<CompatibilityCallToolResult> {
      calls.push(request.params.name);
      signals.push(options.signal);
      const mode = request.params.arguments?.mode;
      if (mode === 'hold') {
        return new Promise((_resolve, reject) => {
          if (options.signal.aborted) { reject(new Error('aborted')); return; }
          options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (mode === 'progress') {
        options.onprogress?.({ progress: 1, total: 2 });
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      if (mode === 'fail') throw new McpError(ErrorCode.InvalidParams, 'fixture rejected');
      afterDispatch?.();
      if (mode === 'progress-after-dispatch') options.onprogress?.({ progress: 1, total: 2, message: 'private-progress-after-invalidation' });
      return { content: [{ type: 'text', text: mode === 'large' ? largeText : 'fixture completed' }] };
    },
  } } as ReturnType<Upstream['getClient']>);
  const ctx: SessionCtx = {
    upstream, storeRef: { current: store }, sessions: new Map(), version: 'test', rpcDeadlineMs: 2000,
    maxSessions: 10, results: new ResultStore(),
    relayStatus: names => relayStatus({ device: { deviceId: '4a0d2546-8ee1-4c62-9ca9-c6d80cc11b41', displayName: 'Test station' }, version: 'test', build: { revision: null, dirty: null }, startedAt: '2026-01-01T00:00:00.000Z' },
      { upstream: upstream.state, generation: upstream.generation, sessions: ctx.sessions.size, activePosts: 0, pid: process.pid }, names),
    audit(event, fields) { events.push({ event, ...fields }); },
  };
  const dispatcher = createMcpDispatcher(ctx);
  const server = http.createServer((req, res) => {
    void (async () => {
      const bearer = req.headers.authorization?.replace(/^Bearer /, '');
      const auth = creds.authenticate(store, { bearer });
      if (!auth) { res.writeHead(404).end(); return; }
      let body: unknown;
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }
      const handling = dispatcher.handle(req, res, body, auth.principal, auth.credential);
      await afterAdmission?.();
      await handling;
    })().catch(error => { if (!res.headersSent) res.writeHead(500); res.end(String(error)); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port + '/mcp';
  const clients: Client[] = [];
  async function legacy(secret = owner.secret) {
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: 'Bearer ' + secret } } });
    const client = new Client({ name: 'legacy-test', version: '1' });
    clients.push(client);
    await client.connect(transport);
    return { client, transport };
  }
  async function modern(method: string, params: Record<string, unknown> = {}, secret = owner.secret, options: { signal?: AbortSignal; headers?: Record<string, string>; body?: unknown } = {}) {
    const body = options.body ?? { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': protocol, 'io.modelcontextprotocol/clientCapabilities': {},
      ...typeof params._meta === 'object' && params._meta,
    } } };
    const response = await fetch(url, { method: 'POST', signal: options.signal, headers: {
      ...headers, authorization: 'Bearer ' + secret, 'mcp-method': method, 'mcp-protocol-version': protocol,
      ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : typeof params.uri === 'string' ? { 'mcp-name': params.uri } : {}), ...options.headers,
    }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, messages: messages(text), text };
  }
  return {
    ctx, store, owner, other, events, calls, signals, upstream, legacy, modern, url, dispatcher,
    onAdmission(callback: (() => void | Promise<void>) | undefined) { afterAdmission = callback; },
    onDispatch(callback: (() => void) | undefined) { afterDispatch = callback; },
    async close() {
      for (const client of clients) await client.close().catch(() => {});
      await dispatcher.close();
      for (const session of [...ctx.sessions.values()]) closeSession(ctx, session);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test('legacy and modern clients share tool policy, file resources, native status and ordinary call behavior', async () => {
  const f = await fixture();
  try {
    const { client } = await f.legacy();
    const legacyTools = (await client.listTools()).tools.map(tool => tool.name);
    const discovered = await f.modern('server/discover');
    assert.equal(discovered.status, 200);
    assert.deepEqual(discovered.messages[0].result.supportedVersions, [protocol]);
    assert.equal(discovered.messages[0].result.cacheScope, 'private');
    assert.equal(discovered.messages[0].result.ttlMs, 0);
    assert.equal(discovered.messages[0].result.capabilities.tasks, undefined);
    assert.equal(discovered.messages[0].result.capabilities.extensions?.['io.modelcontextprotocol/tasks'], undefined);
    const listed = await f.modern('tools/list');
    assert.deepEqual(listed.messages[0].result.tools.map((tool: Tool) => tool.name), legacyTools);
    assert.equal(listed.messages[0].result.cacheScope, 'private');
    assert.equal(listed.messages[0].result.ttlMs, 0);
    assert.equal(listed.messages[0].result.resultType, 'complete');
    assert.equal(listed.headers.get('mcp-session-id'), null);
    assert.ok(!legacyTools.includes('set_config_value'));
    const restricted = await f.modern('tools/list', {}, f.other.secret);
    assert.ok(!restricted.messages[0].result.tools.some((tool: Tool) => tool.name === 'fixture_effect'));
    assert.equal((await f.modern('tools/call', { name: 'fixture_effect', arguments: {} }, f.other.secret)).messages[0].error.code, -32601);
    assert.equal((await f.modern('tools/call', { name: 'set_config_value', arguments: {} })).messages[0].error.code, -32601);
    assert.equal(f.calls.length, 0);
    const resources = await f.modern('resources/list');
    assert.deepEqual(resources.messages[0].result.resources, (await client.listResources()).resources);
    const resource = await f.modern('resources/read', { uri: viewerUri });
    assert.equal(resource.messages[0].error, undefined, JSON.stringify(resource.messages[0]));
    assert.equal(resource.messages[0].result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal((await f.modern('resources/read', { uri: 'fixture://private' })).messages[0].error.code, -32600);
    const status = await f.modern('tools/call', { name: 'get_relay_status', arguments: {} });
    assert.equal(status.messages[0].result.structuredContent.device.displayName, 'Test station');
    assert.equal(status.messages[0].result.structuredContent.scope, 'this-relay');
    const oldCall = await client.callTool({ name: 'fixture_effect', arguments: {} });
    const newCall = await f.modern('tools/call', { name: 'fixture_effect', arguments: {} });
    assert.equal(content(oldCall), content(newCall.messages[0].result));
    assert.deepEqual(f.calls, ['fixture_effect', 'fixture_effect']);
    const statusEvents = f.events.filter(event => event.tool === 'get_relay_status');
    assert.equal(statusEvents[0].operationId, statusEvents[1].operationId);
    assert.equal(f.ctx.sessions.size, 1, 'modern requests do not create legacy sessions');
  } finally { await f.close(); }
});

test('session IDs are bound to authenticated principals for POST and DELETE, with explicit credential rotation semantics', async () => {
  const f = await fixture();
  try {
    const { client, transport } = await f.legacy();
    const sid = transport.sessionId!;
    const request = (secret: string, method: 'POST' | 'DELETE') => fetch(f.url, {
      method, headers: { ...headers, authorization: 'Bearer ' + secret, 'mcp-session-id': sid },
      ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) } : {}),
    });
    for (const method of ['POST', 'DELETE'] as const) {
      const response = await request(f.other.secret, method);
      assert.equal(response.status, 404);
      await response.text();
    }
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'fixture_effect'), 'a foreign DELETE did not close the owner session');
    const rotated = creds.rotate(f.store, f.owner.principal.id, 60000)!;
    const withinGrace = await request(rotated.secret, 'POST');
    assert.equal(withinGrace.status, 200);
    await withinGrace.text();
    f.owner.credential.expiresAt = '2000-01-01T00:00:00.000Z';
    const afterGrace = await request(rotated.secret, 'POST');
    assert.equal(afterGrace.status, 404, 'new credentials cannot keep an expired original session alive');
    await afterGrace.text();
    assert.equal(f.ctx.sessions.has(sid), false);
    const modern = await f.modern('tools/list', {}, rotated.secret);
    assert.equal(modern.status, 200, 'a new authorized modern request is independent of the old session');
    creds.revoke(f.store, f.owner.principal.id);
    assert.equal((await f.modern('tools/list', {}, rotated.secret)).status, 404);
  } finally { await f.close(); }
});

test('malformed modern claims and mixed session headers never fall back or dispatch work', async () => {
  const f = await fixture();
  try {
    const { transport } = await f.legacy();
    const mismatched = await f.modern('tools/call', { name: 'fixture_effect', arguments: {} }, f.owner.secret, { headers: { 'mcp-name': 'read_file' } });
    assert.equal(mismatched.status, 400);
    const absentEnvelope = await f.modern('tools/call', { name: 'fixture_effect' }, f.owner.secret, { body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fixture_effect', arguments: {} } } });
    assert.equal(absentEnvelope.status, 400);
    const invalidVersion = await f.modern('tools/call', { name: 'fixture_effect', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': 12 } });
    assert.equal(invalidVersion.status, 400);
    const unsupported = await f.modern('tools/call', { name: 'fixture_effect', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } }, f.owner.secret, { headers: { 'mcp-protocol-version': '2099-01-01' } });
    assert.equal(unsupported.status, 400);
    assert.equal(unsupported.messages[0].error.code, -32022);
    const mixed = await f.modern('tools/call', { name: 'fixture_effect', arguments: {} }, f.owner.secret, { headers: { 'mcp-session-id': transport.sessionId! } });
    assert.equal(mixed.status, 400);
    assert.equal(f.calls.length, 0);
    assert.equal(f.ctx.sessions.size, 1);
  } finally { await f.close(); }
});

test('retained output is exact and principal-scoped across both protocol paths without replay', async () => {
  const f = await fixture();
  try {
    const { client } = await f.legacy();
    const large = await f.modern('tools/call', { name: 'read_file', arguments: { mode: 'large' } });
    const resultId = content(large.messages[0].result).match(/resultId: ([\w-]+)/)![1];
    let cursor: number | null = 0;
    let recovered = '';
    let pages = 0;
    while (cursor !== null) {
      const result = pages % 2 === 0
        ? await client.callTool({ name: 'read_relay_result', arguments: { resultId, offset: cursor } })
        : (await f.modern('tools/call', { name: 'read_relay_result', arguments: { resultId, offset: cursor } })).messages[0].result;
      recovered += content(result);
      cursor = result.structuredContent.nextOffset;
      pages++;
    }
    assert.equal(recovered, largeText);
    assert.ok(pages > 1);
    const denied = await f.modern('tools/call', { name: 'read_relay_result', arguments: { resultId } }, f.other.secret);
    assert.ok(denied.messages[0].error);
    assert.deepEqual(f.calls, ['read_file']);
  } finally { await f.close(); }
});

test('progress and request cancellation reach the same upstream request in both protocols without replay', async () => {
  const f = await fixture();
  try {
    const { client } = await f.legacy();
    const progress: unknown[] = [];
    await client.callTool({ name: 'fixture_effect', arguments: { mode: 'progress' } }, undefined, { onprogress: value => progress.push(value) });
    assert.equal(progress.length, 1);
    const modern = await f.modern('tools/call', { name: 'fixture_effect', arguments: { mode: 'progress' }, _meta: { progressToken: 'modern-progress' } });
    assert.ok(modern.messages.some(message => message.method === 'notifications/progress' && message.params.progressToken === 'modern-progress'));
    assert.ok(modern.messages.some(message => message.result));
    const abortLegacy = new AbortController();
    const legacyCall = client.callTool({ name: 'fixture_effect', arguments: { mode: 'hold' } }, undefined, { signal: abortLegacy.signal });
    const legacyRejected = assert.rejects(legacyCall);
    await until(() => f.calls.length === 3);
    abortLegacy.abort();
    await legacyRejected;
    await until(() => f.signals[2].aborted);
    const abortModern = new AbortController();
    const modernCall = f.modern('tools/call', { name: 'fixture_effect', arguments: { mode: 'hold' } }, f.owner.secret, { signal: abortModern.signal });
    const modernRejected = assert.rejects(modernCall);
    await until(() => f.calls.length === 4);
    abortModern.abort();
    await modernRejected;
    await until(() => f.signals[3].aborted);
    await until(() => f.events.filter(event => event.event === 'tool.error' && event.reason === 'request_cancelled').length === 2);
    assert.equal(f.calls.length, 4, 'each side-effecting call dispatched only once');
  } finally { await f.close(); }
});

test('revocation or upstream generation change during work rejects the stale result and never repeats execution', async () => {
  for (const change of ['revoke', 'generation'] as const) {
    const f = await fixture();
    try {
      f.onDispatch(() => { if (change === 'revoke') creds.revoke(f.store, f.owner.principal.id); else f.upstream.generation++; });
      const result = await f.modern('tools/call', { name: 'fixture_effect', arguments: { mode: 'progress-after-dispatch' }, _meta: { progressToken: 'invalidated-progress' } });
      assert.match(result.messages[0].error.message, /outcome may be unknown; do not replay/);
      assert.ok(!result.messages.some(message => message.method === 'notifications/progress'));
      assert.ok(!result.text.includes('private-progress-after-invalidation'));
      assert.equal(f.calls.length, 1);
      assert.ok(f.events.some(event => event.event === 'tool.error' && event.reason === 'session_changed'));
    } finally { await f.close(); }
  }
});

test('saved jobs work through both protocols during warm upstream downtime; cold empty inventory grants no invented authority', async () => {
  const f = await fixture();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-protocol-jobs-'));
  let starts = 0;
  const execution: JobExecution = { pid: 12345, generation: 1, startedAfter: Date.now(), startedBefore: Date.now() };
  const jobs = createJobService({ directory, pollIntervalMs: 0, executor: {
    generation: () => f.upstream.generation,
    async start() { starts++; return { kind: 'started', execution }; },
    async observe() { return { fromLine: 0, lines: ['saved output'], totalLines: 1, evictedLines: 0, complete: true, exitCode: 0, waitingForInput: false, execution }; },
    async cancel() { return 'unknown'; },
  } });
  f.ctx.jobs = jobs;
  const existing = f.upstream.toolInventory();
  f.upstream.toolInventory = () => [...existing, ...['start_process', 'read_process_output', 'list_sessions', 'force_terminate'].map(name => ({ name, inputSchema: { type: 'object' as const } }))];
  try {
    const submitted = await f.modern('tools/call', { name: 'start_relay_job', arguments: { label: 'Saved work', command: 'fixture', requestKey: 'protocol:saved' } });
    const jobId = submitted.messages[0].result.structuredContent.job.jobId;
    const device = f.ctx.relayStatus!([]).device;
    assert.deepEqual(submitted.messages[0].result.structuredContent.device, device);
    await until(() => jobs.get(f.owner.principal.id, { jobId }).state === 'succeeded');
    f.upstream.state = 'down';
    jobs.upstreamLost();
    const { client } = await f.legacy();
    const saved = await client.callTool({ name: 'get_relay_job', arguments: { jobId } });
    assert.equal((saved.structuredContent?.job as { state: string }).state, 'succeeded');
    assert.deepEqual(saved.structuredContent?.device, device);
    const log = await f.modern('tools/call', { name: 'read_relay_job_log', arguments: { jobId } });
    assert.equal(content(log.messages[0].result), 'saved output');
    assert.deepEqual(log.messages[0].result.structuredContent.device, device);
    const missing = await f.modern('tools/call', { name: 'get_relay_job', arguments: { requestKey: 'protocol:missing' } });
    assert.equal(missing.messages[0].result.isError, true);
    assert.deepEqual(missing.messages[0].result.structuredContent.device, device);
    assert.equal(starts, 1);
    assert.equal(f.calls.length, 0, 'saved history does not call the unavailable upstream');
    f.upstream.toolInventory = () => [];
    const listed = await f.modern('tools/list');
    assert.ok(listed.messages[0].result.tools.some((tool: Tool) => tool.name === 'get_relay_status'));
    assert.ok(!listed.messages[0].result.tools.some((tool: Tool) => tool.name === 'get_relay_job'));
    const denied = await f.modern('tools/call', { name: 'get_relay_job', arguments: { jobId } });
    assert.equal(denied.messages[0].error.code, -32601);
    assert.equal(starts, 1);
  } finally { jobs.close(); await f.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});


test('shutdown or revocation during protocol classification cannot dispatch work afterward', async () => {
  for (const change of ['close', 'revoke'] as const) {
    const f = await fixture();
    try {
      f.onAdmission(() => {
        if (change === 'close') return f.dispatcher.close();
        creds.revoke(f.store, f.owner.principal.id);
        f.dispatcher.closeInvalidRequests();
      });
      const response = await f.modern('tools/call', { name: 'fixture_effect', arguments: {} });
      assert.equal(response.status, change === 'close' ? 503 : 404);
      assert.equal(f.calls.length, 0);
      assert.equal(f.ctx.sessions.size, 0);
    } finally { await f.close(); }
  }
});

test('revocation closes only affected modern requests and keeps durable jobs tracked without replay or cancellation', async () => {
  const f = await fixture();
  const second = creds.mint(f.store, { name: 'second owner', kind: 'bearer', tools: 'all', allowSharedHistory: false });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-protocol-revocation-'));
  let starts = 0;
  let cancellations = 0;
  let releaseStart: () => void = () => {};
  const execution: JobExecution = { pid: 12345, generation: 1, startedAfter: Date.now(), startedBefore: Date.now() };
  const jobs = createJobService({ directory, pollIntervalMs: 0, executor: {
    generation: () => f.upstream.generation,
    async start() { starts++; await new Promise<void>(resolve => { releaseStart = resolve; }); return { kind: 'started', execution }; },
    async observe() { return { fromLine: 0, lines: ['durable result'], totalLines: 1, evictedLines: 0, complete: true, exitCode: 0, waitingForInput: false, execution }; },
    async cancel() { cancellations++; return 'unknown'; },
  } });
  f.ctx.jobs = jobs;
  const inventory = f.upstream.toolInventory();
  f.upstream.toolInventory = () => [...inventory, ...['start_process', 'read_process_output', 'list_sessions', 'force_terminate'].map(name => ({ name, inputSchema: { type: 'object' as const } }))];
  const abortOwner = new AbortController();
  const abortSecond = new AbortController();
  try {
    const receipt = await f.modern('tools/call', { name: 'start_relay_job', arguments: { label: 'Durable work', command: 'fixture', requestKey: 'revocation:durable' } });
    const jobId = receipt.messages[0].result.structuredContent.job.jobId;
    assert.equal(jobs.get(f.owner.principal.id, { jobId }).state, 'starting');
    let ownerSettled = false;
    const ownerCall = f.modern('tools/call', { name: 'fixture_effect', arguments: { mode: 'hold' } }, f.owner.secret, { signal: abortOwner.signal })
      .catch(() => null).finally(() => { ownerSettled = true; });
    await until(() => f.signals.length === 1);
    const secondCall = f.modern('tools/call', { name: 'fixture_effect', arguments: { mode: 'hold' } }, second.secret, { signal: abortSecond.signal }).catch(() => null);
    await until(() => f.signals.length === 2);
    creds.revoke(f.store, f.owner.principal.id);
    f.dispatcher.closeInvalidRequests();
    await until(() => f.signals[0].aborted && ownerSettled);
    assert.equal(f.signals[1].aborted, false, 'another principal keeps its own request');
    const ended = await ownerCall;
    assert.ok(!ended?.messages.some(message => message.result), 'revoked call returns no result');
    assert.equal((await f.modern('tools/list', {}, second.secret)).status, 200);
    assert.equal((await f.modern('tools/list')).status, 404);
    assert.equal(cancellations, 0, 'request revocation is not operating-system job cancellation');
    releaseStart();
    await until(() => jobs.get(f.owner.principal.id, { jobId }).state === 'succeeded');
    assert.equal(starts, 1);
    assert.equal(f.calls.length, 2, 'both foreground calls dispatched once');
    abortSecond.abort();
    await secondCall;
  } finally {
    abortOwner.abort(); abortSecond.abort(); releaseStart();
    jobs.close(); await f.close(); fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('shutdown in the modern server factory cannot escape cancellation before SDK registration', async () => {
  for (const method of ['tools/call', 'server/discover']) {
    for (const timing of ['inside-factory', 'after-factory'] as const) {
      const f = await fixture();
      try {
        const originalStatus = f.ctx.relayStatus!;
        let closed: Promise<void> | undefined;
        f.ctx.relayStatus = tools => {
          if (timing === 'inside-factory') closed = f.dispatcher.close();
          else queueMicrotask(() => { closed = f.dispatcher.close(); });
          return originalStatus(tools);
        };
        const response = await f.modern(method, method === 'tools/call' ? { name: 'fixture_effect', arguments: {} } : {});
        assert.ok(closed);
        await closed;
        assert.equal(f.calls.length, 0, 'no effect runs after closure wins the factory race');
        assert.ok(!response.messages.some(message => message.result), 'SDK-owned discovery also returns no result after closure');
      } finally { await f.close(); }
    }
  }
});
