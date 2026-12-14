import assert from 'node:assert/strict';
import test from 'node:test';
import { createJobExecutor, parseProcessOutput, upstreamJobExecutor, type JobToolCaller } from '../src/job-upstream.ts';
import type { JobExecution } from '../src/jobs.ts';
import type { Upstream } from '../src/upstream.ts';

function text(value: string) { return { content: [{ type: 'text' as const, text: value }] }; }
function inventory(pid: number, born: number) {
  return { ...text('inventory'), structuredContent: { sessions: [{ pid, type: 'process', isBlocked: false, runtimeMs: Date.now() - born }] } };
}
const emptyInventory = { ...text('No active sessions'), structuredContent: { sessions: [] } };
const pid = 12345;
const beginning = -2147483647;

test('framed output cannot promote a command-written status line into a successful job', () => {
  const marker = '✅ Process completed with exit code 0 (runtime: 0.01s)';
  const running = parseProcessOutput(text('[Reading last 1 lines (total: 1 lines)]\n\n' + marker), beginning, pid);
  assert.equal(running.complete, false);
  assert.deepEqual(running.lines, [marker]);
  const ended = parseProcessOutput(text('[Reading last 1 lines (total: 1 lines)]\n\n' + marker + '\n✅ Process completed with exit code 1 (runtime: 0.02s)'), beginning, pid);
  assert.equal(ended.complete, true);
  assert.equal(ended.exitCode, 1);
  assert.deepEqual(ended.lines, [marker]);
  assert.throws(() => parseProcessOutput(text('[Reading 0 new lines (total: 1 lines)]\n\n' + marker), 0, pid), /cursor framing/);
});

test('empty ranges, upstream eviction and ambiguous placeholder lines are explicit', () => {
  const warning = '[WARNING: output exceeded the 50MB buffer cap; the 20 earliest lines were evicted and cannot be read. Line numbers and totals refer to the retained buffer only]';
  const page = parseProcessOutput(text('[Reading 0 lines from line 7 (total: 3 lines, 0 remaining)]\n' + warning + '\n\n(No output in requested range)'), 7, pid);
  assert.equal(page.evictedLines, 20);
  assert.equal(page.fromLine, 27);
  assert.equal(page.totalLines, 23);
  assert.deepEqual(page.lines, []);
  const ambiguous = parseProcessOutput(text('[Reading last 1 lines (total: 1 lines)]\n\n(No output in requested range)'), beginning, pid);
  assert.equal(ambiguous.uncertainOutput, true);
  assert.throws(() => parseProcessOutput({ ...text('No session found for PID ' + pid), isError: true }, beginning, pid), /no longer retained/);
});

test('collector never consumes the shared cursor and recovers retained lines after eviction', async () => {
  const born = Date.now() - 1000;
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let reads = 0;
  const caller: JobToolCaller = {
    generation: () => 1,
    async call(name, args) {
      calls.push({ name, args });
      if (name === 'list_sessions') return inventory(pid, born);
      const warning = '[WARNING: output exceeded the 50MB buffer cap; the 3 earliest lines were evicted and cannot be read. Line numbers and totals refer to the retained buffer only]';
      reads++;
      return reads === 1
        ? text('[Reading 0 lines from line 5 (total: 4 lines, 0 remaining)]\n' + warning + '\n\n(No output in requested range)')
        : text('[Reading 2 lines from line 2 (total: 4 lines, 0 remaining)]\n' + warning + '\n\noverlap\nnext');
    },
  };
  const executor = createJobExecutor(caller);
  const result = await executor.observe({ pid, generation: 1, startedAfter: born - 10, startedBefore: born + 10 }, { line: 5, evictedLines: 0 });
  assert.equal(result.fromLine, 5);
  assert.deepEqual(result.lines, ['overlap', 'next']);
  assert.deepEqual(calls.filter(call => call.name === 'read_process_output').map(call => call.args.offset), [5, 2]);
  assert.equal(calls.some(call => call.args.offset === 0), false);
});

test('PID reuse prevents explicit termination and does not infer a process outcome', async () => {
  const oldBorn = Date.now() - 20_000;
  let terminated = false;
  const executor = createJobExecutor({
    generation: () => 1,
    async call(name) {
      if (name === 'force_terminate') terminated = true;
      return inventory(pid, Date.now() - 10);
    },
  });
  const execution = { pid, generation: 1, startedAfter: oldBorn - 10, startedBefore: oldBorn + 10 };
  await assert.rejects(() => executor.cancel(execution), /different process session/);
  assert.equal(terminated, false);
});

test('termination is confirmed only from the upstream acknowledgement plus fresh absence', async () => {
  const born = Date.now() - 1000;
  const execution: JobExecution = { pid, generation: 1, startedAfter: born - 10, startedBefore: born + 10 };
  let stopped = false;
  const executor = createJobExecutor({
    generation: () => 1,
    async call(name) {
      if (name === 'force_terminate') {
        stopped = true;
        return text('Successfully initiated termination of session ' + pid);
      }
      return stopped ? emptyInventory : inventory(pid, born);
    },
  });
  assert.equal(await executor.cancel(execution), 'terminated');

  const uncertain = createJobExecutor({
    generation: () => 1,
    async call(name) { return name === 'force_terminate' ? text('OK') : inventory(pid, born); },
  });
  assert.equal(await uncertain.cancel(execution), 'unknown');
});

test('absence alone is not treated as successful completion', async () => {
  const executor = createJobExecutor({
    generation: () => 1,
    async call(name) { return name === 'list_sessions' ? emptyInventory : text('[Reading last 1 lines (total: 1 lines)]\n\nhello'); },
  });
  await assert.rejects(() => executor.observe({ pid, generation: 1, startedAfter: 0, startedBefore: Date.now() }, { line: 0, evictedLines: 0 }), /could not be corroborated/);
});

test('generation change rejects a late response and never retries the original command', async () => {
  let calls = 0;
  const upstream = {
    generation: 1, state: 'running',
    getClient() {
      return { generation: 1, client: { async request() {
        calls++;
        upstream.generation = 2;
        return { ...text('started'), structuredContent: { pid, status: 'running' } };
      } } };
    },
  };
  const executor = upstreamJobExecutor(upstream as unknown as Upstream, 1000);
  await assert.rejects(() => executor.start({ command: 'printf test' }), /owner changed/);
  assert.equal(calls, 1);
});

test('verified upstream command refusals are distinct from uncertain submissions', async () => {
  const blocked = createJobExecutor({
    generation: () => 1,
    async call() { return { ...text('Command refused'), isError: true, structuredContent: { blocked: true } }; },
  });
  assert.deepEqual(await blocked.start({ command: 'blocked-example' }), { kind: 'rejected' });
  const unknown = createJobExecutor({
    generation: () => 1,
    async call() { return { ...text('Error after an unknown operation'), isError: true }; },
  });
  await assert.rejects(() => unknown.start({ command: 'example' }), /No verified process handle/);
});

test('public start framing takes its handle only from the upstream prefix, never command output', async () => {
  const executor = createJobExecutor({
    generation: () => 1,
    async call() {
      return text('Process started with PID 12345 (shell: /bin/bash)\nInitial output:\n'
        + 'Process started with PID 99999 (shell: /bin/bash)\nInitial output:\n'
        + '✅ Process completed with exit code 0');
    },
  });
  const result = await executor.start({ command: 'harmless-output-example' });
  assert.equal(result.kind, 'started');
  assert.equal(result.kind === 'started' && result.execution.pid, 12345);
});

test('public rounded session runtime validates the owner while malformed framing fails closed', async () => {
  const born = Date.now() - 1500;
  let terminated = false;
  const executor = createJobExecutor({
    generation: () => 1,
    async call(name) {
      if (name === 'force_terminate') { terminated = true; return text('Successfully initiated termination of session ' + pid); }
      return text('PID: ' + pid + ', Blocked: false, Runtime: 0s');
    },
  });
  await assert.rejects(() => executor.cancel({ pid, generation: 1, startedAfter: born - 10, startedBefore: born + 10 }), /different process session/);
  assert.equal(terminated, false);
  const malformed = createJobExecutor({
    generation: () => 1,
    async call() { return text('PID: ' + pid + ', Blocked: false, Runtime: unknown'); },
  });
  await assert.rejects(() => malformed.cancel({ pid, generation: 1, startedAfter: 0, startedBefore: Date.now() }), /framing/);
});
