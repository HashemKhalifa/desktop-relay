import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { collectRecentOperations, createOperationTracker } from '../src/operations.ts';
import { projectRuntimeStatus } from '../src/dashboard-model.ts';
import { renderOperations } from '../src/dashboard-operations.ts';

const start = '2026-01-01T10:00:00.000Z';
const later = '2026-01-01T10:00:05.000Z';

function auditFile(rows: unknown[], directory: string, suffix = ''): string {
  const file = path.join(directory, 'audit.jsonl');
  fs.writeFileSync(file + suffix, rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n') + '\n');
  return file;
}

test('operations correlate concurrent identical tools and never infer live work from orphaned audit calls', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-operations-'));
  try {
    auditFile([
      { ts: start, event: 'tool.call', operationId: 'first', tool: 'start_process', audience: 'model', principalId: 'private-principal', arguments: 'private-command' },
      { ts: start, event: 'tool.call', operationId: 'second', tool: 'start_process', audience: 'app' },
      { ts: start, event: 'tool.call', operationId: 'orphan', tool: 'read_file' },
      { ts: start, event: 'tool.call', tool: 'legacy-unpaired' },
    ], directory, '.1');
    const file = auditFile([
      { ts: later, event: 'tool.result', operationId: 'second', tool: 'start_process', isError: true, ms: 240 },
      { ts: later, event: 'tool.result', operationId: 'first', tool: 'start_process', isError: false, ms: 1900, output: 'private-output' },
      { ts: later, event: 'tool.result', tool: 'legacy-completed', isError: false, ms: 4 },
      { ts: later, event: 'tool.error', operationId: 'cancelled-request', tool: 'start_process', reason: 'request_cancelled', ms: 200, message: 'private-error' },
      'null', 'not json',
    ], directory);
    const result = collectRecentOperations(file);
    const operations = new Map(result.items.map(item => [item.operationId, item]));
    assert.equal(operations.get('first')?.state, 'returned');
    assert.equal(operations.get('first')?.durationMs, 1900);
    assert.equal(operations.get('second')?.state, 'tool_error');
    assert.equal(operations.get('second')?.audience, 'app');
    assert.equal(operations.get('orphan')?.state, 'outcome_unknown');
    assert.equal(operations.get('orphan')?.reason, 'response_unrecorded');
    assert.equal(operations.get('cancelled-request')?.state, 'outcome_unknown');
    assert.equal(operations.get('cancelled-request')?.reason, 'request_cancelled');
    assert.ok(result.items.some(item => item.tool === 'legacy-completed'));
    assert.ok(!result.items.some(item => item.tool === 'legacy-unpaired' || item.state === 'running'));
    assert.ok(!JSON.stringify(result).includes('private-'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('recent operations bound disk reads and retained entries across rotation', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-operations-tail-'));
  try {
    const rows = Array.from({ length: 60 }, (_, index) => ({ ts: start, event: 'tool.result', operationId: `operation-${index}`, tool: 'example', isError: false, padding: 'x'.repeat(100) }));
    auditFile(rows, directory, '.1');
    const file = auditFile(rows, directory);
    const result = collectRecentOperations(file, { maxBytes: 1024, maxEntries: 2 });
    assert.equal(result.items.length, 2);
    assert.ok(result.bytesRead <= 2048);
    assert.equal(result.truncated, true);
    assert.throws(() => collectRecentOperations(file, { maxBytes: 1024 * 1024 }), /tail limit/);
    assert.throws(() => collectRecentOperations(file, { maxEntries: 1000 }), /operation limit/);
    assert.deepEqual(collectRecentOperations(path.join(directory, 'missing')), { items: [], truncated: false, bytesRead: 0 });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('live operation tracker has independent snapshots and removes completed or disconnected work', () => {
  const tracker = createOperationTracker(2);
  tracker.record('tool.call', { operationId: 'first', tool: 'example', arguments: 'private-command' }, start);
  tracker.record('tool.call', { operationId: 'second', tool: 'example' }, start);
  const initial = tracker.snapshot();
  assert.equal(initial.activeCount, 2);
  assert.ok(initial.active.every(item => item.state === 'running'));
  initial.active[0].tool = 'changed-by-reader';
  assert.equal(tracker.snapshot().active[0].tool, 'example');
  tracker.record('tool.result', { operationId: 'second', tool: 'example', isError: false }, later);
  assert.deepEqual(tracker.snapshot().active.map(item => item.operationId), ['first']);
  tracker.record('tool.error', { operationId: 'first', tool: 'example', message: 'private-error' }, later);
  assert.equal(tracker.snapshot().activeCount, 0);
  tracker.record('tool.call', { operationId: 'third', tool: 'example' }, later);
  tracker.record('upstream.state', { state: 'dead' }, later);
  assert.equal(tracker.snapshot().activeCount, 0);
  assert.ok(!JSON.stringify(initial).includes('private-'));
});

test('operation tracker reports a limited view rather than growing without a bound', () => {
  const tracker = createOperationTracker(1);
  tracker.record('tool.call', { operationId: 'first', tool: 'example' }, start);
  tracker.record('tool.call', { operationId: 'second', tool: 'example' }, start);
  assert.equal(tracker.snapshot().active.length, 1);
  assert.equal(tracker.snapshot().truncated, true);
  tracker.record('tool.result', { operationId: 'second', tool: 'example' }, later);
  assert.equal(tracker.snapshot().active.length, 1);
  assert.throws(() => createOperationTracker(0), /positive integer/);
});

test('dashboard runtime projection contains only safe summaries and explicitly local machine scope', () => {
  const raw = {
    upstream: 'running', sessions: 7, activePosts: 2, pid: 123, generation: 1,
    device: { deviceId: 'device-id', displayName: 'Build machine', hostname: 'private-host' },
    scope: 'this-relay', reportedDeviceCount: 1, version: '0.2.0', build: { revision: 'abcdef01234567', dirty: false }, startedAt: start,
    secret: 'private-secret',
    jobs: { total: 1, jobs: [{ jobId: 'job-id', label: '<img src=x onerror=alert(1)>', state: 'failed', createdAt: start, updatedAt: later, exitCode: 1, command: 'private-command', cwd: '/private/path', principalId: 'private-principal' }] },
    operations: { activeCount: 1, truncated: false, active: [{ operationId: 'active', tool: 'example', state: 'running', audience: 'model', startedAt: start, updatedAt: start, args: 'private-args' }] },
  };
  const safe = projectRuntimeStatus(raw);
  assert.equal(safe.reportedDeviceCount, 1);
  assert.equal(safe.sessions, 7);
  const unicodeName = '🔧'.repeat(80);
  assert.equal(projectRuntimeStatus({ ...raw, device: { deviceId: 'device-id', displayName: unicodeName } }).device?.displayName, unicodeName);
  assert.equal(projectRuntimeStatus({ ...raw, device: { deviceId: 'device-id', displayName: unicodeName + 'x' } }).device, undefined);
  assert.ok(!JSON.stringify(safe).includes('private-'));
  assert.ok(!JSON.stringify(safe).includes('/private/path'));
  assert.equal(projectRuntimeStatus({ ...raw, reportedDeviceCount: 7, scope: 'all-connections' }).reportedDeviceCount, undefined);
  const page = renderOperations({ items: [], truncated: false, bytesRead: 0 }, new Date(later), safe);
  assert.match(page, /1 machine reported by this relay/);
  assert.match(page, /7 MCP protocol sessions/);
  assert.match(page, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!page.includes('<img src=x'));
  assert.match(page, /Exit 1/);
  assert.ok(!page.includes('private-'));
});

test('live calls appear once and historical uncertainty is not relabeled as running', () => {
  const tracker = createOperationTracker();
  tracker.record('tool.call', { operationId: 'same', tool: 'example' }, start);
  const recent = { items: [{ ...tracker.snapshot().active[0], state: 'outcome_unknown' as const, reason: 'response_unrecorded' as const }], truncated: false, bytesRead: 100 };
  const runtime = { upstream: 'running', sessions: 1, activePosts: 1, pid: 1, generation: 1, operations: tracker.snapshot() };
  const live = renderOperations(recent, new Date(later), runtime);
  assert.equal(live.split('data-operation-id="same"').length - 1, 1);
  assert.match(live, />In progress</);
  const exported = renderOperations(recent, new Date(later));
  assert.match(exported, /Outcome unconfirmed/);
  assert.ok(!exported.includes('>In progress<'));
  assert.match(exported, /No outcome appears in the retained audit window/);
});
