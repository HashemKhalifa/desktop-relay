import { CompatibilityCallToolResultSchema, type CompatibilityCallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Upstream } from './upstream.ts';
import { jobError, type JobExecution, type JobExecutor, type JobObservation } from './jobs.ts';

const PAGE_LINES = 256;
const FROM_BEGINNING = -2147483647;

interface SessionFact {
  pid: number;
  type: string;
  runtimeMinMs?: number;
  runtimeMaxMs?: number;
  isBlocked?: boolean;
}

interface SessionSnapshot {
  sessions: SessionFact[];
  requestedAt: number;
  receivedAt: number;
}

interface OutputPage {
  lines: string[];
  fromLine: number;
  totalLines: number;
  evictedLines: number;
  complete: boolean;
  exitCode?: number | null;
  signal?: string;
  uncertainOutput: boolean;
}

export interface JobToolCaller {
  generation(): number;
  call(name: string, args: Record<string, unknown>, generation: number): Promise<CompatibilityCallToolResult>;
}

function textResult(result: CompatibilityCallToolResult): string {
  if (!Array.isArray(result.content) || result.content.length !== 1 || result.content[0].type !== 'text') {
    throw jobError('observation_invalid', 'Unexpected process response format');
  }
  return result.content[0].text;
}

function readSessions(result: CompatibilityCallToolResult): SessionFact[] {
  if (result.isError) throw jobError('observation_invalid', 'Active process inventory is unavailable');
  const values = result.structuredContent?.sessions;
  if (Array.isArray(values)) {
    if (values.some(value => !value || !Number.isSafeInteger(value.pid) || typeof value.type !== 'string'
      || (value.type === 'process' && (!Number.isFinite(value.runtimeMs) || value.runtimeMs < 0 || typeof value.isBlocked !== 'boolean')))) {
      throw jobError('observation_invalid', 'Invalid active process inventory');
    }
    return values.map(value => ({ pid: value.pid, type: value.type, isBlocked: value.isBlocked,
      ...(value.type === 'process' ? { runtimeMinMs: value.runtimeMs, runtimeMaxMs: value.runtimeMs } : {}) }));
  }
  // Pinned Commander strips these internal structured facts from MCP results.
  const text = textResult(result);
  if (text === 'No active sessions') return [];
  return text.split('\n').map(line => {
    const process = /^PID: (\d+), Blocked: (true|false), Runtime: (\d+)s$/.exec(line);
    if (process) {
      const seconds = Number(process[3]);
      if (!Number.isSafeInteger(seconds) || seconds < 0) throw jobError('observation_invalid', 'Invalid active process runtime');
      return { pid: Number(process[1]), type: 'process', isBlocked: process[2] === 'true',
        runtimeMinMs: Math.max(0, seconds * 1000 - 500), runtimeMaxMs: seconds * 1000 + 500 };
    }
    const virtual = /^PID: (-?\d+) \(node:local\), Timeout: \d+ms$/.exec(line);
    if (virtual) return { pid: Number(virtual[1]), type: 'node:local' };
    throw jobError('observation_invalid', 'Invalid active process inventory framing');
  });
}

function verifyIdentity(execution: JobExecution, snapshot: SessionSnapshot): { execution: JobExecution; active?: SessionFact } {
  const active = snapshot.sessions.find(session => session.pid === execution.pid);
  if (!active) return { execution };
  if (active.type !== 'process' || active.runtimeMinMs === undefined || active.runtimeMaxMs === undefined) throw jobError('tracking_lost', 'Process identity changed');
  const startedAfter = Math.max(execution.startedAfter, snapshot.requestedAt - active.runtimeMaxMs);
  const startedBefore = Math.min(execution.startedBefore, snapshot.receivedAt - active.runtimeMinMs);
  if (startedAfter > startedBefore) throw jobError('tracking_lost', 'PID now identifies a different process session');
  return { execution: { ...execution, startedAfter, startedBefore }, active };
}

// Parse the upstream framing using its declared line count. Command output is never searched for status markers.
export function parseProcessOutput(result: CompatibilityCallToolResult, offset: number, pid: number): OutputPage {
  const text = textResult(result);
  if (result.isError) {
    if (text === 'No session found for PID ' + pid) throw jobError('tracking_lost', 'Process output is no longer retained');
    throw jobError('observation_invalid', 'Process output could not be read');
  }
  const divider = text.indexOf('\n\n');
  if (divider < 0) throw jobError('observation_invalid', 'Missing process output framing');
  const headers = text.slice(0, divider).split('\n');
  const absolute = /^\[Reading (\d+) lines from line (\d+) \(total: (\d+) lines, (\d+) remaining\)\]$/.exec(headers[0]);
  const tail = /^\[Reading last (\d+) lines \(total: (\d+) lines\)\]$/.exec(headers[0]);
  if ((offset > 0 && !absolute) || (offset < 0 && !tail) || offset === 0) throw jobError('observation_invalid', 'Unexpected output cursor framing');
  const count = Number((absolute ?? tail)![1]);
  const total = Number(absolute ? absolute[3] : tail![2]);
  const from = absolute ? Number(absolute[2]) : Math.max(0, total + offset);
  if (![count, total, from].every(Number.isSafeInteger) || count > PAGE_LINES || from < 0 || (count > 0 && from + count > total)
    || (absolute && (from !== offset || Number(absolute[4]) !== Math.max(0, total - from - count)))) {
    throw jobError('observation_invalid', 'Invalid output range');
  }
  let evicted = 0;
  if (headers.length === 2) {
    const warning = /^\[WARNING: output exceeded the \d+MB buffer cap; the (\d+) earliest lines were evicted and cannot be read\. Line numbers and totals refer to the retained buffer only\]$/.exec(headers[1]);
    if (!warning) throw jobError('observation_invalid', 'Unexpected output warning');
    evicted = Number(warning[1]);
  } else if (headers.length !== 1) throw jobError('observation_invalid', 'Unexpected output framing');
  if (!Number.isSafeInteger(evicted) || evicted < 0) throw jobError('observation_invalid', 'Invalid output eviction count');

  const body = text.slice(divider + 2).split('\n');
  const noOutput = '(No output in requested range)';
  if ((!count && body[0] !== noOutput) || body.length < Math.max(count, 1)) throw jobError('observation_invalid', 'Truncated output body');
  const lines = count ? body.slice(0, count) : [];
  const footer = body.slice(Math.max(count, 1)).join('\n');
  const completion = /^✅ Process completed with (?:exit code (-?\d+|null)|signal ([A-Za-z0-9]+))(?: \(runtime: [\d.]+s\))?$/.exec(footer);
  if (footer && !completion && !footer.startsWith('🔄 ')) throw jobError('observation_invalid', 'Unexpected process status footer');
  const exitCode = completion?.[1] !== undefined ? (completion[1] === 'null' ? null : Number(completion[1])) : undefined;
  if (exitCode !== undefined && exitCode !== null && !Number.isSafeInteger(exitCode)) throw jobError('observation_invalid', 'Invalid exit code');
  return {
    lines, fromLine: from + evicted, totalLines: total + evicted, evictedLines: evicted,
    complete: Boolean(completion), ...(completion ? { exitCode: exitCode ?? null } : {}),
    ...(completion?.[2] ? { signal: completion[2] } : {}),
    uncertainOutput: count === 1 && lines[0] === noOutput,
  };
}

export function createJobExecutor(caller: JobToolCaller): JobExecutor {
  async function sessions(generation: number): Promise<SessionSnapshot> {
    const requestedAt = Date.now();
    const result = await caller.call('list_sessions', {}, generation);
    return { sessions: readSessions(result), requestedAt, receivedAt: Date.now() };
  }

  return {
    generation: () => caller.generation(),
    async start(command) {
      const generation = caller.generation();
      const startedAfter = Date.now();
      const result = await caller.call('start_process', { command: command.command, ...(command.shell ? { shell: command.shell } : {}), timeout_ms: 1 }, generation);
      const startedBefore = Date.now();
      const text = textResult(result);
      if (result.isError && (result.structuredContent?.blocked === true
        || /^Error: Command not allowed: (?:\"[^\n]*\" is in the blockedCommands setting\.|the check for blocked commands failed \([^\n]*\), so nothing was run\.)$/.test(text))) return { kind: 'rejected' };
      const facts = result.structuredContent;
      const framed = /^Process started with PID ([1-9]\d*) \(shell: [^\n]*\)\nInitial output:\n/.exec(text);
      const pid = facts?.pid ?? (framed ? Number(framed[1]) : undefined);
      if (result.isError || !Number.isSafeInteger(pid) || Number(pid) <= 0
        || (facts && !['running', 'waiting_for_input', 'finished'].includes(String(facts.status)))) {
        throw jobError('submission_unknown', 'No verified process handle was returned');
      }
      return { kind: 'started', execution: { pid: Number(pid), generation, startedAfter, startedBefore } };
    },
    async observe(execution, cursor): Promise<JobObservation> {
      const inventory = await sessions(execution.generation);
      let identity = verifyIdentity(execution, inventory);
      const read = async (offset: number) => parseProcessOutput(await caller.call('read_process_output',
        { pid: execution.pid, offset, length: PAGE_LINES, timeout_ms: 1 }, execution.generation), offset, execution.pid);
      let relative = Math.max(0, cursor.line - cursor.evictedLines);
      let page = await read(relative === 0 ? FROM_BEGINNING : relative);
      // An eviction between reads changes relative positions. Recover retained overlap before declaring a gap.
      if (page.fromLine > cursor.line && cursor.line >= page.evictedLines) {
        relative = cursor.line - page.evictedLines;
        page = await read(relative === 0 ? FROM_BEGINNING : relative);
      }
      if (page.complete && identity.active) {
        identity = verifyIdentity(identity.execution, await sessions(execution.generation));
        if (identity.active) throw jobError('tracking_lost', 'Completion and active process identity disagree');
      }
      if (!page.complete && !identity.active) {
        throw jobError('tracking_lost', 'Process outcome could not be corroborated');
      }
      return { ...page, execution: identity.execution, waitingForInput: identity.active?.isBlocked === true };
    },
    async cancel(execution) {
      const identity = verifyIdentity(execution, await sessions(execution.generation));
      if (!identity.active) return 'already_finished';
      const result = await caller.call('force_terminate', { pid: execution.pid }, execution.generation);
      if (result.isError) return 'unknown';
      const text = textResult(result);
      if (text === 'No active session found for PID ' + execution.pid) return 'already_finished';
      if (text !== 'Successfully initiated termination of session ' + execution.pid) return 'unknown';
      const after = await sessions(execution.generation);
      return after.sessions.some(session => session.pid === execution.pid) ? 'unknown' : 'terminated';
    },
  };
}

export function upstreamJobExecutor(upstream: Upstream, deadlineMs: number): JobExecutor {
  return createJobExecutor({
    generation: () => upstream.generation,
    async call(name, args, expectedGeneration) {
      const { client, generation } = upstream.getClient();
      if (generation !== expectedGeneration) throw jobError('tracking_lost', 'The upstream process owner changed');
      const result = await client.request({ method: 'tools/call', params: { name, arguments: args } },
        CompatibilityCallToolResultSchema, { timeout: deadlineMs, maxTotalTimeout: deadlineMs });
      if (upstream.generation !== generation || upstream.state !== 'running') throw jobError('tracking_lost', 'The upstream process owner changed');
      return result;
    },
  });
}
