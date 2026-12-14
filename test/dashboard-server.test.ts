import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { startDashboard } from '../src/dashboard-server.ts';

test('live dashboard binds loopback, authenticates snapshots and rejects foreign origins/hosts', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-dashboard-server-'));
  const auditPath = path.join(directory, 'audit.jsonl');
  fs.writeFileSync(auditPath, JSON.stringify({ ts: new Date().toISOString(), event: 'http.request', route: 'mcp' }) + '\n');
  const startedAt = new Date().toISOString();
  const server = startDashboard({ directory, auditPath, port: 0 }, () => ({
    upstream: 'running', sessions: 2, activePosts: 0, pid: 123, generation: 1,
    secret: 'must-hide-secret',
    jobs: { total: 1, jobs: [{ jobId: 'test-job', label: 'Build documentation', state: 'running', createdAt: startedAt, updatedAt: startedAt, command: 'must-hide-command' }] },
    operations: { active: [], activeCount: 0, truncated: false },
  }));
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    assert.equal(address.address, '127.0.0.1');
    const base = `http://127.0.0.1:${address.port}`;
    const key = fs.readFileSync(path.join(directory, 'dashboard.key'), 'utf8');
    assert.equal(fs.statSync(path.join(directory, 'dashboard.key')).mode & 0o777, 0o600);
    assert.equal((await fetch(`${base}/snapshot`)).status, 401);
    const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      http.get(`${base}/snapshot`, { headers: { host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
    assert.equal(badHostStatus, 403);
    assert.equal((await fetch(`${base}/snapshot`, { headers: { origin: 'https://evil.example', authorization: `Bearer ${key}` } })).status, 403);
    assert.equal((await fetch(`${base}/session`, { method: 'POST', headers: { authorization: `Bearer ${key}` } })).status, 401);
    const session = await fetch(`${base}/session`, { method: 'POST', headers: { origin: base, authorization: `Bearer ${key}` } });
    assert.equal(session.status, 204);
    const cookie = session.headers.get('set-cookie')!;
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    const response = await fetch(`${base}/snapshot`, { headers: { cookie: cookie.split(';')[0] } });
    const snapshot = await response.json();
    assert.equal(snapshot.counts.mcp, 1);
    assert.equal(snapshot.status.sessions, 2);
    assert.equal(snapshot.marker, 'desktop-relay-dashboard');
    assert.equal(snapshot.status.jobs.jobs[0].label, 'Build documentation');
    assert.match(snapshot.html, /Build documentation/);
    assert.ok(!JSON.stringify(snapshot).includes('must-hide-'));
    assert.equal((await fetch(`${base}/jobs/test-job/cancel`, { method: 'POST', headers: { cookie: cookie.split(';')[0], origin: base } })).status, 405);
    assert.ok(!snapshot.html.includes(key));
    assert.match(response.headers.get('set-cookie')!, /Max-Age=86400/);
    const initial = await (await fetch(`${base}/`)).text();
    assert.match(initial, /Loading operations/);
    assert.ok(!initial.includes('data-metric='));
    assert.ok(!initial.includes(key));
    assert.ok(!initial.includes('Build documentation'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
