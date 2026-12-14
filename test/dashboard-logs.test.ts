import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { build } from 'esbuild';
import { startDashboard } from '../src/dashboard-server.ts';
import { JOB_LOG_PAGE_BYTES, parseLogRequest, projectLogPage, type DashboardLogReader } from '../src/dashboard-logs.ts';

const jobId = 'c736fe2f-0e61-439b-9a9e-7e08726113b8';
const missingId = '69f7c062-c8c1-4254-849a-fdd59cb50542';
const timestamp = '2026-01-01T10:00:00.000Z';
const log = Buffer.from('line 😀 <script>window.injected=true</script>\n'.repeat(1000));
const job = { jobId, label: 'Verify output', state: 'succeeded', createdAt: timestamp, updatedAt: timestamp, exitCode: 0,
  log: { bytes: log.length, limited: false, hasGaps: false, collectionStopped: false } };

function page(cursor = 0, maxBytes = JOB_LOG_PAGE_BYTES) {
  let end = Math.min(cursor + maxBytes, log.length);
  while (end < log.length && (log[end] & 0xc0) === 0x80) end--;
  return { job, cursor, nextCursor: end, text: log.subarray(cursor, end).toString('utf8'), hasMore: end < log.length };
}

async function dashboard(reader?: DashboardLogReader) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-dashboard-log-'));
  const auditPath = path.join(directory, 'audit.jsonl');
  fs.writeFileSync(auditPath, '');
  const server = startDashboard({ directory, auditPath, port: 0 }, () => ({ upstream: 'running', sessions: 1, activePosts: 0, pid: 1, generation: 1,
    jobs: { total: 1, jobs: [job] }, operations: { active: [], activeCount: 0, truncated: false } }), reader);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const key = fs.readFileSync(path.join(directory, 'dashboard.key'), 'utf8');
  return { base, headers: { authorization: `Bearer ${key}` }, async close() {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  } };
}

test('saved-log requests accept only a job UUID and an explicit safe byte cursor', () => {
  assert.deepEqual(parseLogRequest(new URLSearchParams({ jobId })), { jobId, cursor: 0 });
  assert.deepEqual(parseLogRequest(new URLSearchParams({ jobId, cursor: '12288' })), { jobId, cursor: 12288 });
  for (const query of [
    '', 'jobId=../../etc/passwd', `jobId=${jobId}&jobId=${jobId}`, `jobId=${jobId}&cursor=0&cursor=1`,
    ...['-1', '1.5', '01', '1e3', '9007199254740992', ''].map(cursor => `jobId=${jobId}&cursor=${cursor}`),
    `jobId=${jobId}&maxBytes=90000`, `jobId=${jobId}&path=/etc/passwd`, `jobId=${jobId}&pid=42`,
  ]) assert.throws(() => parseLogRequest(new URLSearchParams(query)), /invalid_arguments/);
});

test('saved-log endpoint authenticates before invoking its reader and keeps repeated reads independent', async () => {
  const calls: Array<{ id: string; cursor: number; maxBytes: number }> = [];
  const fixture = await dashboard((id, cursor, maxBytes) => {
    calls.push({ id, cursor, maxBytes });
    return { ...page(cursor, maxBytes), command: 'private-command', owner: 'private-owner',
      job: { ...job, command: 'private-command', cwd: '/private/directory', principalId: 'private-owner', message: 'private-message' } };
  });
  try {
    const url = `${fixture.base}/job-log?jobId=${jobId}`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { ...fixture.headers, origin: 'https://foreign.example' } })).status, 403);
    assert.equal(calls.length, 0);
    const first = await fetch(url, { headers: fixture.headers });
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-type')!, /application\/json/);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    const firstPage = await first.json();
    const repeated = await (await fetch(url, { headers: fixture.headers })).json();
    assert.deepEqual(firstPage, repeated);
    assert.ok(Buffer.byteLength(firstPage.text) <= JOB_LOG_PAGE_BYTES);
    assert.equal(firstPage.nextCursor, Buffer.byteLength(firstPage.text));
    assert.equal(firstPage.hasMore, true);
    assert.ok(!JSON.stringify(firstPage).includes('private-'));
    assert.ok(!JSON.stringify(firstPage).includes('/private/directory'));
    const next = await (await fetch(`${url}&cursor=${firstPage.nextCursor}`, { headers: fixture.headers })).json();
    assert.equal(next.cursor, firstPage.nextCursor);
    assert.equal(firstPage.text + next.text, log.subarray(0, next.nextCursor).toString('utf8'));
    assert.deepEqual(calls.map(call => call.cursor), [0, 0, firstPage.nextCursor]);
    assert.ok(calls.every(call => call.maxBytes === JOB_LOG_PAGE_BYTES && call.id === jobId));
    const before = calls.length;
    assert.equal((await fetch(`${url}&cursor=-1`, { headers: fixture.headers })).status, 400);
    assert.equal((await fetch(`${url}&path=/etc/passwd`, { headers: fixture.headers })).status, 400);
    assert.equal((await fetch(url, { method: 'POST', headers: fixture.headers })).status, 405);
    assert.equal(calls.length, before);
    const snapshot = await (await fetch(`${fixture.base}/snapshot`, { headers: fixture.headers })).json();
    assert.equal(snapshot.status.jobLogsAvailable, true);
    assert.match(snapshot.html, /View saved log/);
    assert.ok(!snapshot.html.includes('window.injected=true'));
    assert.equal(calls.length, before, 'snapshot refresh must not read logs');
  } finally { await fixture.close(); }
});

test('missing saved jobs and reader failures return fixed messages without private error text', async () => {
  const fixture = await dashboard(id => {
    throw Object.assign(new Error('private-error /private/file'), { code: id === missingId ? 'not_found' : 'unexpected' });
  });
  try {
    for (const [id, status, code] of [[missingId, 404, 'not_found'], [jobId, 500, 'read_failed']] as const) {
      const response = await fetch(`${fixture.base}/job-log?jobId=${id}`, { headers: fixture.headers });
      const body = await response.text();
      assert.equal(response.status, status);
      assert.equal(JSON.parse(body).error.code, code);
      assert.ok(!body.includes('private-') && !body.includes('/private/file'));
    }
  } finally { await fixture.close(); }
});

test('saved-log projection rejects oversized, mismatched and malformed pages instead of leaking extras', async () => {
  for (const value of [
    { ...page(), text: 'x'.repeat(JOB_LOG_PAGE_BYTES + 1), nextCursor: JOB_LOG_PAGE_BYTES + 1 },
    { ...page(), job: { ...job, jobId: missingId } },
    { ...page(), cursor: 1 },
    { ...page(), nextCursor: -1 },
    { ...page(), hasMore: false },
    { ...page(), job: { ...job, log: { ...job.log, bytes: 1 } } },
  ]) assert.throws(() => projectLogPage(value, { jobId, cursor: 0 }), /invalid_result/);
  const fixture = await dashboard(() => ({ ...page(), text: 'x'.repeat(JOB_LOG_PAGE_BYTES + 1), nextCursor: JOB_LOG_PAGE_BYTES + 1 }));
  try {
    const response = await fetch(`${fixture.base}/job-log?jobId=${jobId}`, { headers: fixture.headers });
    assert.equal(response.status, 500);
    assert.equal((await response.json()).error.code, 'read_failed');
  } finally { await fixture.close(); }
});

test('dashboard without a log reader reports that capability unavailable and offers no log action', async () => {
  const fixture = await dashboard();
  try {
    assert.equal((await fetch(`${fixture.base}/job-log?jobId=${jobId}`, { headers: fixture.headers })).status, 503);
    const snapshot = await (await fetch(`${fixture.base}/snapshot`, { headers: fixture.headers })).json();
    assert.equal(snapshot.status.jobLogsAvailable, false);
    assert.ok(!snapshot.html.includes('View saved log'));
  } finally { await fixture.close(); }
});

test('checked-in dashboard log client matches its TypeScript source', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const output = await build({ entryPoints: [path.join(root, 'src/dashboard-log-viewer.ts')], outfile: path.join(root, 'src/dashboard-log-viewer.bundle.js'), bundle: true, format: 'iife', target: 'es2022', minify: true, legalComments: 'eof', write: false });
  assert.equal(output.outputFiles[0].text, fs.readFileSync(path.join(root, 'src/dashboard-log-viewer.bundle.js'), 'utf8'));
});
