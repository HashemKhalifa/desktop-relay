import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createSession, closeSession, type SessionCtx } from '../src/session.ts';
import { Upstream } from '../src/upstream.ts';
import { ResultStore } from '../src/results.ts';
import { createOperationTracker } from '../src/operations.ts';
import type { Principal, Credential } from '../src/creds.ts';

interface RequestOptions {
  signal: AbortSignal;
}

interface ToolRequest {
  params: { arguments: Record<string, unknown> };
}

async function harness(request: (request: ToolRequest, options: RequestOptions) => Promise<unknown>) {
  const upstream = new Upstream(process.execPath, [], process.cwd(), 'test');
  upstream.state = 'running';
  upstream.toolInventory = () => [{ name: 'example', inputSchema: { type: 'object' } }];
  upstream.getClient = () => ({ client: { request: (value: ToolRequest, _schema: unknown, options: RequestOptions) => request(value, options) } as unknown as Client, generation: upstream.generation });
  const principal: Principal = { id: 'principal', name: 'test', enabled: true, tools: 'all', allowSharedHistory: false, ratePerMinute: 60 };
  const credential: Credential = { id: 'credential', principalId: principal.id, kind: 'bearer', secretSha256: '', createdAt: new Date().toISOString() };
  const rows: Array<Record<string, unknown>> = [];
  const tracker = createOperationTracker();
  const ctx: SessionCtx = {
    upstream, storeRef: { current: { version: 1, principals: [principal], credentials: [credential] } }, sessions: new Map(),
    version: 'test', rpcDeadlineMs: 2000, maxSessions: 4, results: new ResultStore(),
    audit(event, fields) {
      rows.push({ event, ...fields });
      tracker.record(event, fields);
    },
  };
  const session = createSession(ctx, principal, credential)!;
  const server = http.createServer((req, res) => { void session.transport.handleRequest(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = new Client({ name: 'operation-audit-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}`)));
  return {
    client, rows, tracker, upstream,
    async close() {
      await client.close();
      closeSession(ctx, session);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test('real MCP calls audit distinct operation IDs and completion after out-of-order concurrent responses', { timeout: 5000 }, async () => {
  const ready = Promise.withResolvers<void>();
  const waiting = new Map<string, (value: unknown) => void>();
  const fixture = await harness(async (request) => new Promise(resolve => {
    waiting.set(String(request.params.arguments.mode), resolve);
    if (waiting.size === 2) ready.resolve();
  }));
  try {
    const first = fixture.client.callTool({ name: 'example', arguments: { mode: 'first', secret: 'private-argument' } });
    const second = fixture.client.callTool({ name: 'example', arguments: { mode: 'second' } });
    await ready.promise;
    const calls = fixture.rows.filter(row => row.event === 'tool.call');
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].operationId, calls[1].operationId);
    assert.equal(fixture.tracker.snapshot().activeCount, 2);
    waiting.get('second')!({ content: [{ type: 'text', text: 'private-output' }], isError: true });
    await second;
    assert.equal(fixture.tracker.snapshot().activeCount, 1);
    assert.equal(fixture.rows.find(row => row.event === 'tool.result')?.operationId, calls[1].operationId);
    waiting.get('first')!({ content: [{ type: 'text', text: 'complete' }] });
    await first;
    assert.equal(fixture.tracker.snapshot().activeCount, 0);
    const results = fixture.rows.filter(row => row.event === 'tool.result');
    assert.equal(results.length, 2);
    assert.equal(results[0].isError, true);
    assert.equal(results[1].isError, false);
    assert.ok(results.every(row => typeof row.ms === 'number'));
    assert.ok(!JSON.stringify(fixture.rows).includes('private-'));
  } finally { await fixture.close(); }
});

test('thrown transport errors finish the audited request without logging error text or claiming execution failed', { timeout: 5000 }, async () => {
  const fixture = await harness(async () => { throw new Error('private-error-content'); });
  try {
    await assert.rejects(fixture.client.callTool({ name: 'example', arguments: {} }));
    const call = fixture.rows.find(row => row.event === 'tool.call');
    const error = fixture.rows.find(row => row.event === 'tool.error');
    assert.equal(error?.operationId, call?.operationId);
    assert.equal(error?.reason, 'request_failed');
    assert.equal(fixture.tracker.snapshot().activeCount, 0);
    assert.ok(!fixture.rows.some(row => row.event === 'tool.result'));
    assert.ok(!JSON.stringify(fixture.rows).includes('private-error-content'));
  } finally { await fixture.close(); }
});

test('request cancellation is recorded separately from stopping a job', { timeout: 5000 }, async () => {
  const entered = Promise.withResolvers<void>();
  const audited = Promise.withResolvers<void>();
  const fixture = await harness(async (_request, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => { reject(new Error('aborted')); audited.resolve(); }, { once: true });
    entered.resolve();
  }));
  try {
    const controller = new AbortController();
    const call = fixture.client.callTool({ name: 'example', arguments: {} }, undefined, { signal: controller.signal });
    await entered.promise;
    controller.abort();
    await assert.rejects(call);
    await audited.promise;
    for (let attempt = 0; attempt < 20 && !fixture.rows.some(row => row.event === 'tool.error'); attempt++) await new Promise(resolve => setImmediate(resolve));
    const error = fixture.rows.find(row => row.event === 'tool.error');
    assert.equal(error?.reason, 'request_cancelled');
    assert.equal(fixture.tracker.snapshot().activeCount, 0);
    assert.ok(!fixture.rows.some(row => row.event === 'tool.result'));
  } finally { await fixture.close(); }
});
