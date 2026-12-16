import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createSession, closeSession, type SessionCtx } from '../src/session.ts';
import { Upstream } from '../src/upstream.ts';
import { ResultStore } from '../src/results.ts';
import { relayStatus, type RelayInstance } from '../src/identity.ts';
import type { Principal } from '../src/creds.ts';

const instance: RelayInstance = {
  device: { deviceId: 'c1ff09c2-d04e-47b3-9473-5457a5272671', displayName: 'Build station' },
  version: 'test', build: { revision: null, dirty: null }, startedAt: '2026-01-01T00:00:00.000Z',
};

test('native status is grant-scoped, uses the configured title, and remains readable without an upstream connection', async () => {
  const upstream = new Upstream(process.execPath, [], process.cwd(), 'test');
  upstream.state = 'starting';
  let inventory: Tool[] = [];
  upstream.toolInventory = () => inventory;
  upstream.getClient = () => { throw new Error('native status must not dispatch to the upstream'); };
  const reader: Principal = { id: 'reader', name: 'reader', enabled: true, tools: ['get_relay_status'], allowSharedHistory: false, ratePerMinute: 60 };
  const restricted: Principal = { ...reader, id: 'restricted', tools: ['read_file'] };
  const all: Principal = { ...reader, id: 'all', tools: 'all' };
  const principals = [reader, restricted, all];
  const credentials = principals.map(principal => ({ id: principal.id, principalId: principal.id, kind: 'bearer' as const, secretSha256: '', createdAt: new Date().toISOString() }));
  const events: Record<string, unknown>[] = [];
  const ctx: SessionCtx = {
    upstream, storeRef: { current: { version: 1, principals, credentials } }, sessions: new Map(),
    version: 'test', rpcDeadlineMs: 1000, maxSessions: 10, results: new ResultStore(),
    relayStatus: tools => relayStatus(instance, { upstream: upstream.state, generation: upstream.generation, sessions: ctx.sessions.size, activePosts: 0, pid: process.pid }, tools),
    audit(event, fields) { events.push({ event, ...fields }); },
  };
  assert.equal(createSession(ctx, restricted, credentials[1]), null, 'ordinary tools still require the upstream');
  const server = http.createServer(async (req, res) => {
    const index = Math.max(0, principals.findIndex(principal => principal.id === req.headers.authorization));
    const id = req.headers['mcp-session-id'];
    const session = typeof id === 'string' ? ctx.sessions.get(id) : createSession(ctx, principals[index], credentials[index]);
    if (!session) { res.writeHead(503).end(); return; }
    await session.transport.handleRequest(req, res);
  });
  const clients: Client[] = [];
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  async function connect(authorization: string) {
    const client = new Client({ name: 'status-test', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + address.port + '/mcp'), { requestInit: { headers: { authorization } } }));
    return client;
  }
  try {
    const client = await connect('reader');
    assert.equal(client.getServerVersion()?.title, 'Build station');
    const listed = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(listed, ['get_relay_status', 'read_relay_result']);
    assert.deepEqual((await client.listResources()).resources, [], 'native discovery does not require the upstream');
    const result = await client.callTool({ name: 'get_relay_status', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent?.scope, 'this-relay');
    assert.equal(result.structuredContent?.upstream, 'starting');
    assert.deepEqual(result.structuredContent?.device, instance.device);
    assert.deepEqual(result.structuredContent?.capabilities, { tools: listed });
    await assert.rejects(client.callTool({ name: 'get_relay_status', arguments: { peers: true } }), /takes no arguments/);
    const full = await connect('all');
    assert.deepEqual((await full.listTools()).tools.map(tool => tool.name).sort(), listed);
    inventory = [
      { name: 'read_file', inputSchema: { type: 'object' } },
      { name: 'set_config_value', inputSchema: { type: 'object' } },
    ];
    upstream.state = 'running';
    const recovered = (await full.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(recovered, ['browse_relay_file', 'get_relay_status', 'preview_relay_file', 'read_file', 'read_relay_result']);
    const preview = await full.callTool({ name: 'preview_relay_file', arguments: { path: '/tmp/preview.txt' } });
    assert.equal(preview.isError, undefined);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), listed);
    const denied = await connect('restricted');
    assert.ok(!(await denied.listTools()).tools.some(tool => tool.name === 'get_relay_status'));
    await assert.rejects(denied.callTool({ name: 'get_relay_status', arguments: {} }), /not available/);
    reader.enabled = false;
    await assert.rejects(client.callTool({ name: 'get_relay_status', arguments: {} }, undefined, { timeout: 1000 }));
    assert.ok(events.some(event => event.event === 'tool.result' && event.tool === 'get_relay_status'));
    assert.ok(events.some(event => event.event === 'tool.denied' && event.principalId === 'restricted'));
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    for (const session of [...ctx.sessions.values()]) closeSession(ctx, session);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
