import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { emptyStore, mint, saveAtomic } from '../src/creds.ts';
import type { JobSummary } from '../src/jobs.ts';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

const root = fileURLToPath(new URL('../', import.meta.url));
function quote(value: string) { return "'" + value.replaceAll("'", "'\\''") + "'"; }

async function port(): Promise<number> {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const value = address.port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return value;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try { await exited; } finally { clearTimeout(timer); }
}

async function ready(base: string, child: ChildProcess, diagnostic: () => string, secret: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Isolated relay exited: ' + diagnostic());
    try {
      const response = await fetch(base + '/healthz', { headers: { authorization: 'Bearer ' + secret }, signal: AbortSignal.timeout(300) });
      if (response.ok) return;
    } catch {}
    await delay(50);
  }
  throw new Error('Isolated relay did not become ready: ' + diagnostic());
}

async function connect(base: string, secret: string): Promise<Client> {
  const client = new Client({ name: 'job-runtime-test', version: '1' }, { capabilities: {} });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { authorization: 'Bearer ' + secret } },
  }));
  return client;
}

async function modernCall(base: string, secret: string, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const response = await fetch(base + '/mcp', {
    method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + secret,
      'mcp-method': 'tools/call', 'mcp-name': name, 'mcp-protocol-version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name, arguments: args, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {},
      },
    } }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null);
  const envelope = await response.json() as { result?: CallToolResult & { resultType?: string }; error?: unknown };
  assert.ok(envelope.result, JSON.stringify(envelope.error));
  assert.equal(envelope.result.resultType, 'complete');
  return envelope.result;
}

async function job(client: Client, jobId: string): Promise<JobSummary> {
  const result = await client.callTool({ name: 'get_relay_job', arguments: { jobId } });
  assert.equal(result.isError, undefined);
  return result.structuredContent!.job as JobSummary;
}

async function until(client: Client, jobId: string, predicate: (value: JobSummary) => boolean): Promise<JobSummary> {
  const deadline = Date.now() + 10_000;
  let latest: JobSummary | undefined;
  while (Date.now() < deadline) {
    latest = await job(client, jobId);
    if (predicate(latest)) return latest;
    await delay(30);
  }
  throw new Error('Unexpected job outcome: ' + JSON.stringify(latest));
}

test('real legacy and modern MCP clients hand off jobs, read independent logs, enforce ownership and cancel the process tree', { timeout: 45_000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-jobs-runtime-'));
  const configPath = path.join(directory, 'config.json');
  const upstreamHome = path.join(directory, 'upstream');
  fs.mkdirSync(path.join(upstreamHome, '.claude-server-commander'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(upstreamHome, '.claude-server-commander', 'config.json'), JSON.stringify({
    telemetryEnabled: false, defaultShell: '/bin/bash', allowedDirectories: [directory],
    blockedCommands: ['relay-job-denied'], fileReadLineLimit: 1000, fileWriteLineLimit: 50,
  }), { mode: 0o600 });
  const store = emptyStore();
  const owner = mint(store, { name: 'job-test-owner', kind: 'bearer', tools: 'all', ratePerMinute: 10000 });
  const other = mint(store, { name: 'job-test-other', kind: 'bearer', tools: ['read_process_output', 'list_sessions'], ratePerMinute: 10000 });
  saveAtomic(path.join(directory, 'principals.json'), store);
  const listenPort = await port();
  const dashboardPort = await port();
  const base = 'http://127.0.0.1:' + listenPort;
  fs.writeFileSync(configPath, JSON.stringify({
    listenHost: '127.0.0.1', listenPort, dashboardPort, configDir: directory, upstreamCwd: directory, deviceName: 'Build station',
    upstreamCmd: [process.execPath, path.join(root, 'test/fixtures/jobs-upstream.ts'), upstreamHome,
      path.join(root, 'node_modules/@wonderwhy-er/desktop-commander/dist')],
    secretsPath: path.join(directory, 'principals.json'), auditPath: path.join(directory, 'audit.jsonl'),
    alertsPath: path.join(directory, 'alerts.jsonl'), controlSockPath: path.join(directory, 'control.sock'),
    jobs: { directory: path.join(directory, 'jobs'), pollIntervalMs: 25 },
  }), { mode: 0o600 });
  let diagnostic = '';
  let child = spawn(process.execPath, [path.join(root, 'src/daemon.ts')], {
    env: { ...process.env, DESKTOP_RELAY_CONFIG: configPath }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const retain = (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-12000); };
  child.stdout!.on('data', retain);
  child.stderr!.on('data', retain);
  const clients: Client[] = [];
  try {
    await ready(base, child, () => diagnostic, owner.secret);
    const first = await connect(base, owner.secret); clients.push(first);
    const status = await first.callTool({ name: 'get_relay_status', arguments: {} });
    const device = status.structuredContent!.device as { deviceId: string; displayName: string };
    assert.equal(device.displayName, 'Build station');
    assert.match(device.deviceId, /^[0-9a-f-]{36}$/);
    assert.equal(status.structuredContent!.scope, 'this-relay');
    assert.equal(status.structuredContent!.reportedDeviceCount, 1);
    const available = (await first.listTools()).tools.map(tool => tool.name);
    for (const name of ['start_relay_job', 'get_relay_job', 'read_relay_job_log', 'cancel_relay_job', 'list_relay_jobs']) assert.ok(available.includes(name));
    const marker = path.join(directory, 'submission-count.txt');
    const code = "require('fs').appendFileSync(" + JSON.stringify(marker) + ", 'x'); process.stdout.write('hello'); setTimeout(() => process.stdout.write(' world\\n'), 80); setTimeout(() => console.log('done'), 150)";
    const request = { label: 'Runtime verification', requestKey: 'runtime:once', command: quote(process.execPath) + ' -e ' + quote(code), shell: '/bin/bash' };
    const submission = await modernCall(base, owner.secret, 'start_relay_job', request);
    const jobId = (submission.structuredContent!.job as JobSummary).jobId;
    assert.deepEqual(submission.structuredContent!.device, device);
    await first.close();
    const second = await connect(base, owner.secret); clients.push(second);
    const repeated = await second.callTool({ name: 'start_relay_job', arguments: request });
    assert.equal((repeated.structuredContent!.job as JobSummary).jobId, jobId);
    const completed = await until(second, jobId, value => value.log.collectionStopped);
    assert.equal(completed.state, 'succeeded', JSON.stringify(completed) + '\n' + fs.readFileSync(path.join(directory, 'audit.jsonl'), 'utf8'));
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
    const reader = await connect(base, owner.secret); clients.push(reader);
    const a = await second.callTool({ name: 'read_relay_job_log', arguments: { jobId, cursor: 0 } });
    const b = await reader.callTool({ name: 'read_relay_job_log', arguments: { jobId, cursor: 0 } });
    assert.deepEqual(a, b);
    assert.deepEqual(a.structuredContent!.device, device);
    const modernLog = await modernCall(base, owner.secret, 'read_relay_job_log', { jobId, cursor: 0 });
    assert.deepEqual(modernLog.content, a.content);
    assert.deepEqual(modernLog.structuredContent, a.structuredContent);
    assert.equal(a.content[0].type === 'text' && a.content[0].text, 'hello world\ndone');
    const dashboardBase = 'http://127.0.0.1:' + dashboardPort;
    const dashboardHeaders = { authorization: 'Bearer ' + fs.readFileSync(path.join(directory, 'dashboard.key'), 'utf8').trim() };
    const logUrl = dashboardBase + '/job-log?jobId=' + jobId + '&cursor=0';
    assert.equal((await fetch(logUrl)).status, 401);
    const dashboardResponse = await fetch(logUrl, { headers: dashboardHeaders });
    assert.equal(dashboardResponse.status, 200);
    const dashboardLog = await dashboardResponse.json();
    assert.equal(dashboardLog.text, a.content[0].type === 'text' && a.content[0].text);
    assert.equal(dashboardLog.job.jobId, jobId);
    assert.equal(dashboardLog.cursor, 0);
    assert.equal(dashboardLog.nextCursor, Buffer.byteLength(dashboardLog.text));
    assert.equal(dashboardLog.hasMore, false);
    assert.deepEqual(Object.keys(dashboardLog).sort(), ['cursor', 'hasMore', 'job', 'log', 'nextCursor', 'text']);
    assert.deepEqual(await (await fetch(logUrl, { headers: dashboardHeaders })).json(), dashboardLog);
    assert.equal((await fetch(logUrl + '&path=' + encodeURIComponent(marker), { headers: dashboardHeaders })).status, 400);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
    const stranger = await connect(base, other.secret); clients.push(stranger);
    assert.equal((await stranger.listTools()).tools.some(tool => tool.name === 'start_relay_job'), false);
    const denied = await stranger.callTool({ name: 'get_relay_job', arguments: { jobId } });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent?.code, 'not_found');
    await assert.rejects(stranger.callTool({ name: 'start_relay_job', arguments: { ...request, requestKey: 'runtime:unauthorized' } }), /tool not available/);

    const blocked = await second.callTool({ name: 'start_relay_job', arguments: { label: 'Blocked test', requestKey: 'runtime:blocked', command: 'relay-job-denied', shell: '/bin/bash' } });
    const blockedId = (blocked.structuredContent!.job as JobSummary).jobId;
    assert.equal((await until(second, blockedId, value => value.log.collectionStopped)).state, 'rejected');

    const slow = "console.log('ready'); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000)";
    const started = await second.callTool({ name: 'start_relay_job', arguments: { label: 'Stop test', requestKey: 'runtime:cancel', command: quote(process.execPath) + ' -e ' + quote(slow), shell: '/bin/bash' } });
    const slowId = (started.structuredContent!.job as JobSummary).jobId;
    await until(second, slowId, value => value.state === 'running' && value.log.bytes > 0);
    const stopped = await second.callTool({ name: 'cancel_relay_job', arguments: { jobId: slowId } });
    assert.equal((stopped.structuredContent!.job as JobSummary).state, 'cancelled');

    for (const client of clients.splice(0)) await client.close().catch(() => {});
    await stop(child);
    diagnostic = '';
    child = spawn(process.execPath, [path.join(root, 'src/daemon.ts')], {
      env: { ...process.env, DESKTOP_RELAY_CONFIG: configPath }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', retain); child.stderr!.on('data', retain);
    await ready(base, child, () => diagnostic, owner.secret);
    const restored = await connect(base, owner.secret); clients.push(restored);
    assert.equal((await job(restored, jobId)).state, 'succeeded');
    const saved = await restored.callTool({ name: 'read_relay_job_log', arguments: { jobId } });
    assert.deepEqual(saved.content, a.content);
    assert.deepEqual(saved.structuredContent!.device, device);
    assert.deepEqual((await restored.callTool({ name: 'get_relay_status', arguments: {} })).structuredContent!.device, device);
    const again = await modernCall(base, owner.secret, 'start_relay_job', request);
    assert.equal((again.structuredContent!.job as JobSummary).jobId, jobId);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
    const auditRows = fs.readFileSync(path.join(directory, 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    const calls = auditRows.filter(row => row.event === 'tool.call');
    assert.ok(calls.length > 0);
    for (const call of calls) {
      assert.equal(typeof call.operationId, 'string');
      assert.equal(auditRows.filter(row => row.operationId === call.operationId && (row.event === 'tool.result' || row.event === 'tool.error')).length, 1);
    }
  } finally {
    for (const client of clients) await client.close().catch(() => {});
    await stop(child);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
