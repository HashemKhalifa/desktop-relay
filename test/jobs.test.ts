import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { createJobService, type JobExecution, type JobExecutor, type JobObservation, type JobServiceOptions, type JobSummary } from '../src/jobs.ts';
import { availableJobTools, callJobTool } from '../src/job-tools.ts';

function fixture(overrides: Partial<JobExecutor> = {}, options: Partial<JobServiceOptions> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-jobs-test-'));
  let starts = 0;
  let cancels = 0;
  let generation = 1;
  let observation: Partial<JobObservation> = {};
  const execution: JobExecution = { pid: 12345, generation: 1, startedAfter: Date.now() - 10, startedBefore: Date.now() + 10 };
  const executor: JobExecutor = {
    generation: () => generation,
    async start() { starts++; return { kind: 'started', execution }; },
    async observe(value, cursor) {
      return { execution: value, fromLine: cursor.line, lines: [], totalLines: cursor.line,
        evictedLines: cursor.evictedLines, complete: false, waitingForInput: false, ...observation };
    },
    async cancel() { cancels++; return 'terminated'; },
    ...overrides,
  };
  const service = createJobService({ directory, executor, pollIntervalMs: 0, ...options });
  return { directory, executor, service, starts: () => starts, cancels: () => cancels,
    observe(value: Partial<JobObservation>) { observation = value; },
    generation(value: number) { generation = value; },
    async cleanup() { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); } };
}

async function settle(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Job did not reach expected state');
    await turn();
  }
}

const input = { label: 'Verify a change', requestKey: 'workflow:verification:1', command: 'printf fixture-output' };
const grants = new Set(['start_process', 'read_process_output', 'list_sessions', 'force_terminate']);

test('submission key is reserved before dispatch, scoped to principal, and rejects command conflicts', async () => {
  const f = fixture();
  try {
    const first = f.service.start('a', input);
    const duplicate = f.service.start('a', input);
    assert.equal(first.jobId, duplicate.jobId);
    assert.equal(f.starts(), 1);
    assert.throws(() => f.service.start('a', { ...input, command: 'printf different' }), /different command/);
    const other = f.service.start('b', input);
    assert.notEqual(other.jobId, first.jobId);
    assert.equal(f.starts(), 2);
    assert.throws(() => f.service.get('b', { jobId: first.jobId }), /not found/);
    await assert.rejects(() => f.service.cancel('b', first.jobId), /not found/);
    assert.throws(() => f.service.readLog('b', first.jobId), /not found/);
    assert.equal(f.service.list('a').total, 1);
    const stored = fs.readFileSync(path.join(f.directory, first.jobId + '.json'), 'utf8');
    assert.equal(stored.includes(input.command), false);
    assert.equal(fs.statSync(path.join(f.directory, first.jobId + '.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(f.directory).mode & 0o777, 0o700);
    assert.equal('pid' in first, false);
    assert.equal('principalId' in f.service.snapshot().jobs[0], false);
  } finally { await f.cleanup(); }
});

test('readers keep independent byte cursors while unfinished lines grow without duplication', async () => {
  const f = fixture();
  try {
    f.observe({ fromLine: 0, lines: ['hel'], totalLines: 1 });
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).log.bytes === 3);
    const initial = f.service.readLog('a', job.jobId, 0, 4);
    assert.equal(initial.text, 'hel');
    assert.deepEqual(f.service.readLog('a', job.jobId, 0, 4), initial);
    f.observe({ fromLine: 0, lines: ['hello', '世界'], totalLines: 2 });
    await f.service.collect();
    f.observe({ fromLine: 1, lines: ['世界', 'last'], totalLines: 3, complete: true, exitCode: 0 });
    await f.service.collect();
    const whole = f.service.readLog('a', job.jobId);
    assert.equal(whole.text, 'hello\n世界\nlast');
    assert.equal(whole.job.state, 'succeeded');
    const continued = f.service.readLog('a', job.jobId, initial.nextCursor);
    assert.equal(initial.text + continued.text, whole.text);
    assert.throws(() => f.service.readLog('a', job.jobId, 7), /UTF-8/);
    assert.throws(() => f.service.readLog('a', job.jobId, 0, 12289), /maxBytes/);
    const before = f.service.readLog('a', job.jobId);
    f.service.snapshot();
    assert.deepEqual(f.service.readOperatorLog(job.jobId), before);
    assert.deepEqual(f.service.readOperatorLog(job.jobId), before);
    assert.throws(() => f.service.readOperatorLog('../not-a-job'), /not found/);
    assert.deepEqual(f.service.readLog('a', job.jobId), before);
  } finally { await f.cleanup(); }
});

test('buffer loss and log limits are explicit and retained log positions remain stable', async () => {
  const f = fixture({}, { maxLogBytes: 64 });
  try {
    f.observe({ fromLine: 5, lines: ['retained-' + '界'.repeat(100)], totalLines: 6, evictedLines: 5, complete: true, exitCode: 0 });
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'succeeded');
    const page = f.service.readLog('a', job.jobId);
    assert.equal(page.job.log.hasGaps, true);
    assert.equal(page.job.log.limited, true);
    assert.ok(page.nextCursor <= 64);
    assert.equal(page.text.includes('�'), false);
    assert.match(page.text, /output gap/);
    const record = JSON.parse(fs.readFileSync(path.join(f.directory, job.jobId + '.json'), 'utf8'));
    assert.equal(record.openLine, '');
    assert.equal(fs.statSync(path.join(f.directory, job.jobId + '.log')).size, page.nextCursor);
  } finally { await f.cleanup(); }
});

test('unknown submissions are never replayed and restart preserves the scoped receipt', async () => {
  let starts = 0;
  const f = fixture({ async start() { starts++; throw new Error('response lost'); } });
  try {
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'outcome_unknown');
    assert.equal(f.service.start('a', input).jobId, job.jobId);
    await f.service.close();
    const recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
    try {
      assert.equal(recovered.start('a', input).jobId, job.jobId);
      assert.equal(recovered.get('a', { requestKey: input.requestKey }).state, 'outcome_unknown');
      assert.equal(starts, 1);
    } finally { await recovered.close(); }
  } finally { await f.cleanup(); }
});

test('upstream change and restart mark unfinished work tracking_lost without killing or replaying it', async () => {
  const f = fixture();
  try {
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'running');
    f.generation(2);
    await f.service.collect();
    assert.equal(f.service.get('a', { jobId: job.jobId }).state, 'tracking_lost');
    await f.service.cancel('a', job.jobId);
    assert.equal(f.cancels(), 0);
    await f.service.close();
    const recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
    try {
      assert.equal(recovered.get('a', { jobId: job.jobId }).state, 'tracking_lost');
      assert.equal(recovered.start('a', input).jobId, job.jobId);
      assert.equal(f.starts(), 1);
    } finally { await recovered.close(); }
  } finally { await f.cleanup(); }
});

test('observed success is preserved when only remaining log collection is interrupted', async () => {
  const f = fixture();
  try {
    f.observe({ fromLine: 0, lines: ['done'], totalLines: 1, complete: true, exitCode: 0 });
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'succeeded');
    await f.service.close();
    const filename = path.join(f.directory, job.jobId + '.json');
    const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
    delete record.closedAt;
    fs.writeFileSync(filename, JSON.stringify(record), { mode: 0o600 });
    const recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
    try {
      const current = recovered.get('a', { jobId: job.jobId });
      assert.equal(current.state, 'succeeded');
      assert.equal(current.log.hasGaps, true);
      assert.equal(current.log.collectionStopped, true);
    } finally { await recovered.close(); }
  } finally { await f.cleanup(); }
});

test('explicit cancellation confirms termination and does not change a naturally completed outcome', async () => {
  const f = fixture();
  try {
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'running');
    f.observe({ complete: true, exitCode: null, signal: 'SIGTERM' });
    const result = await f.service.cancel('a', job.jobId);
    assert.equal(result.state, 'cancelled');
    assert.equal(f.cancels(), 1);
    await f.service.cancel('a', job.jobId);
    assert.equal(f.cancels(), 1);
  } finally { await f.cleanup(); }

  const ended = fixture({ async cancel() { return 'already_finished'; } });
  try {
    const job = ended.service.start('a', input);
    await settle(() => ended.service.get('a', { jobId: job.jobId }).state === 'running');
    ended.observe({ complete: true, exitCode: 0 });
    assert.equal((await ended.service.cancel('a', job.jobId)).state, 'succeeded');
  } finally { await ended.cleanup(); }
});

test('cancel requested before submission response terminates once a verified handle arrives', async () => {
  let release: (value: Awaited<ReturnType<JobExecutor['start']>>) => void;
  const f = fixture({ start: () => new Promise(resolve => { release = resolve; }) });
  try {
    const job = f.service.start('a', input);
    assert.equal((await f.service.cancel('a', job.jobId)).state, 'cancelling');
    f.observe({ complete: true, exitCode: null, signal: 'SIGTERM' });
    release!({ kind: 'started', execution: { pid: 1, generation: 1, startedAfter: Date.now(), startedBefore: Date.now() } });
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'cancelled');
    assert.equal(f.cancels(), 1);
  } finally { await f.cleanup(); }
});

test('retention is bounded and active capacity refuses new work before dispatch', async () => {
  const f = fixture({}, { maxJobs: 2, maxActiveJobs: 1 });
  try {
    const first = f.service.start('a', input);
    assert.throws(() => f.service.start('a', { ...input, requestKey: 'second' }), /capacity/);
    assert.equal(f.starts(), 1);
    f.observe({ complete: true, exitCode: 0 });
    await settle(() => f.service.get('a', { jobId: first.jobId }).state === 'succeeded');
    const second = f.service.start('a', { ...input, requestKey: 'second' });
    await settle(() => f.service.get('a', { jobId: second.jobId }).state === 'succeeded');
    const third = f.service.start('a', { ...input, requestKey: 'third' });
    assert.equal(f.service.list('a').total, 2);
    assert.throws(() => f.service.get('a', { jobId: first.jobId }), /not found/);
    await settle(() => f.service.get('a', { jobId: third.jobId }).state === 'succeeded');
    assert.equal(fs.readdirSync(f.directory).filter(name => name.endsWith('.json')).length, 2);
  } finally { await f.cleanup(); }
});

test('native tools check grants before lookup and expose a log body only once', async () => {
  const f = fixture();
  try {
    f.observe({ fromLine: 0, lines: ['unique-output'], totalLines: 1, complete: true, exitCode: 0 });
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'succeeded');
    assert.deepEqual(availableJobTools(new Set()), []);
    assert.equal(availableJobTools(new Set(['read_process_output', 'list_sessions'])).some(tool => tool.name === 'start_relay_job'), false);
    await assert.rejects(() => callJobTool(f.service, 'a', new Set(), 'get_relay_job', { jobId: job.jobId }), /tool not available/);
    const forbidden = await callJobTool(f.service, 'b', grants, 'get_relay_job', { jobId: job.jobId });
    assert.equal(forbidden.isError, true);
    assert.equal(forbidden.structuredContent?.code, 'not_found');
    const result = await callJobTool(f.service, 'a', grants, 'read_relay_job_log', { jobId: job.jobId });
    assert.equal(result.content[0].type === 'text' && result.content[0].text, 'unique-output');
    assert.equal('text' in result.structuredContent!, false);
    assert.equal(result.structuredContent?.bytesReturned, 13);
    await assert.rejects(() => callJobTool(f.service, 'a', grants, 'start_relay_job', { ...input, origin: 'ui' }), /Unknown managed job argument/);
  } finally { await f.cleanup(); }
});


test('a second service cannot reconcile, clean or dispatch in a live writer store', async () => {
  const f = fixture();
  let recovered: ReturnType<typeof createJobService> | undefined;
  try {
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'running');
    const before = fs.readFileSync(path.join(f.directory, job.jobId + '.json'), 'utf8');
    const orphan = path.join(f.directory, '00000000-0000-0000-0000-000000000001.log');
    const temporary = path.join(f.directory, '00000000-0000-0000-0000-000000000002.json.00000000-0000-0000-0000-000000000003.tmp');
    fs.writeFileSync(orphan, 'orphan');
    fs.writeFileSync(temporary, 'partial');
    fs.writeFileSync(path.join(f.directory, 'notes.json'), 'preserve');
    assert.throws(() => createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 }), /live writer/);
    assert.equal(fs.readFileSync(path.join(f.directory, job.jobId + '.json'), 'utf8'), before);
    assert.equal(fs.existsSync(orphan), true);
    assert.equal(fs.existsSync(temporary), true);
    assert.equal(f.service.start('a', input).jobId, job.jobId);
    assert.equal(f.starts(), 1);
    await f.service.close();
    recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
    assert.equal(fs.existsSync(orphan), false);
    assert.equal(fs.existsSync(temporary), false);
    assert.equal(fs.existsSync(path.join(f.directory, 'notes.json')), true);
    assert.equal(recovered.start('a', input).jobId, job.jobId);
    assert.equal(recovered.get('a', { jobId: job.jobId }).state, 'tracking_lost');
    assert.equal(f.starts(), 1);
  } finally { await recovered?.close(); await f.cleanup(); }
});

test('close is idempotent and holds ownership until accepted launch callbacks settle', async () => {
  let release: (value: Awaited<ReturnType<JobExecutor['start']>>) => void;
  const f = fixture({ start: () => new Promise(resolve => { release = resolve; }) });
  let recovered: ReturnType<typeof createJobService> | undefined;
  try {
    const job = f.service.start('a', input);
    const closing = f.service.close();
    assert.equal(f.service.close(), closing);
    assert.throws(() => createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 }), /live writer/);
    release!({ kind: 'started', execution: { pid: 1, generation: 1, startedAfter: Date.now(), startedBefore: Date.now() } });
    await closing;
    recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
    const saved = fs.readFileSync(path.join(f.directory, job.jobId + '.json'), 'utf8');
    f.service.upstreamLost();
    await f.service.collect();
    await f.service.cancel('a', job.jobId);
    assert.equal(fs.readFileSync(path.join(f.directory, job.jobId + '.json'), 'utf8'), saved);
    assert.equal(recovered.start('a', input).jobId, job.jobId);
    assert.equal(recovered.get('a', { jobId: job.jobId }).state, 'tracking_lost');
  } finally { await recovered?.close(); await f.cleanup(); }
});

test('close holds ownership through outstanding collector and cancellation responses', async t => {
  for (const operation of ['observe', 'cancel'] as const) {
    await t.test(operation, async () => {
      let release: () => void = () => {};
      let entered = false;
      const overrides: Partial<JobExecutor> = operation === 'observe'
        ? { observe: (execution, cursor) => new Promise(resolve => {
          entered = true;
          release = () => resolve({ execution, fromLine: cursor.line, lines: ['late'], totalLines: cursor.line + 1,
            evictedLines: cursor.evictedLines, complete: true, waitingForInput: false, exitCode: 0 });
        }) }
        : { cancel: () => new Promise(resolve => { entered = true; release = () => resolve('terminated'); }) };
      const f = fixture(overrides);
      let recovered: ReturnType<typeof createJobService> | undefined;
      try {
        const job = f.service.start('a', input);
        await settle(() => f.service.get('a', { jobId: job.jobId }).state === 'running');
        const cancelling = operation === 'cancel' ? f.service.cancel('a', job.jobId) : undefined;
        await settle(() => entered);
        const closing = f.service.close();
        assert.throws(() => createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 }), /live writer/);
        release();
        await cancelling;
        await closing;
        recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
        assert.equal(recovered.get('a', { jobId: job.jobId }).state, 'tracking_lost');
        assert.equal(recovered.readLog('a', job.jobId).text, '');
      } finally { release(); await recovered?.close(); await f.cleanup(); }
    });
  }
});

test('failed startup releases only its own writer claim', async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-job-corrupt-test-'));
  const filename = path.join(store, '00000000-0000-0000-0000-000000000001.json');
  fs.writeFileSync(filename, '{}');
  const executor: JobExecutor = {
    generation: () => 1,
    async start() { throw new Error('must not dispatch'); },
    async observe() { throw new Error('must not observe'); },
    async cancel() { throw new Error('must not cancel'); },
  };
  let service: ReturnType<typeof createJobService> | undefined;
  try {
    assert.throws(() => createJobService({ directory: store, executor, pollIntervalMs: 0 }), /Invalid managed job record/);
    assert.equal(fs.existsSync(path.join(store, '.writer-lock')), false);
    fs.unlinkSync(filename);
    service = createJobService({ directory: store, executor, pollIntervalMs: 0 });
    assert.equal(service.snapshot().total, 0);
  } finally { await service?.close(); fs.rmSync(store, { recursive: true, force: true }); }
});

test('post-publication directory fsync failure keeps one reserved key without dispatch on retry or reopen', async t => {
  const f = fixture();
  let recovered: ReturnType<typeof createJobService> | undefined;
  const sync = fs.fsyncSync;
  try {
    const fault = t.mock.method(fs, 'fsyncSync', descriptor => {
      if (fs.fstatSync(descriptor).isDirectory()) throw new Error('injected directory fsync failure');
      return sync(descriptor);
    });
    assert.throws(() => f.service.start('a', input), /No command was submitted/);
    const reserved = f.service.get('a', { requestKey: input.requestKey });
    assert.equal(reserved.state, 'rejected');
    assert.equal(f.service.start('a', input).jobId, reserved.jobId);
    assert.equal(f.starts(), 0);
    assert.equal(fs.readdirSync(f.directory).filter(name => name.endsWith('.json')).length, 1);
    assert.equal(fs.readdirSync(f.directory).some(name => name.endsWith('.tmp')), false);
    fault.mock.restore();
    await f.service.close();
    recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
    assert.equal(recovered.start('a', input).jobId, reserved.jobId);
    assert.equal(recovered.snapshot().total, 1);
    assert.equal(f.starts(), 0);
  } finally { t.mock.restoreAll(); await recovered?.close(); await f.cleanup(); }
});

test('interrupted pruning removes logs before metadata and restart marks missing text honestly', async t => {
  const f = fixture({}, { maxJobs: 1 });
  let recovered: ReturnType<typeof createJobService> | undefined;
  const unlink = fs.unlinkSync;
  try {
    f.observe({ fromLine: 0, lines: ['saved'], totalLines: 1, complete: true, exitCode: 0 });
    const job = f.service.start('a', input);
    await settle(() => f.service.get('a', { jobId: job.jobId }).log.collectionStopped);
    const recordPath = path.join(f.directory, job.jobId + '.json');
    const logPath = path.join(f.directory, job.jobId + '.log');
    const fault = t.mock.method(fs, 'unlinkSync', filename => {
      if (filename === recordPath) throw new Error('injected metadata removal failure');
      return unlink(filename);
    });
    assert.throws(() => f.service.start('a', { ...input, requestKey: 'second' }), /metadata removal/);
    assert.equal(f.starts(), 1);
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.existsSync(recordPath), true);
    assert.equal(f.service.readLog('a', job.jobId).text, '');
    assert.equal(f.service.get('a', { jobId: job.jobId }).log.hasGaps, true);
    fault.mock.restore();
    await f.service.close();
    recovered = createJobService({ directory: f.directory, executor: f.executor, pollIntervalMs: 0 });
    const record = recovered.get('a', { jobId: job.jobId });
    assert.equal(record.state, 'succeeded');
    assert.equal(record.log.bytes, 0);
    assert.equal(record.log.hasGaps, true);
    assert.equal(recovered.start('a', input).jobId, job.jobId);
    assert.equal(f.starts(), 1);
  } finally { t.mock.restoreAll(); await recovered?.close(); await f.cleanup(); }
});
