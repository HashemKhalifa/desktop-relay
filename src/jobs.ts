import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireJobStoreLease, cleanupJobArtifacts, JOB_RECORD_NAME, writeJobRecord } from './job-store.ts';

export type JobState = 'starting' | 'running' | 'waiting_for_input' | 'cancelling'
  | 'succeeded' | 'failed' | 'cancelled' | 'rejected' | 'tracking_lost' | 'outcome_unknown';

export interface JobSummary {
  jobId: string;
  label: string;
  state: JobState;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  signal?: string;
  message?: string;
  log: { bytes: number; limited: boolean; hasGaps: boolean; collectionStopped: boolean };
}

export interface JobCommand {
  command: string;
  shell?: string;
}

export interface JobExecution {
  pid: number;
  generation: number;
  startedAfter: number;
  startedBefore: number;
}

export interface JobObservation {
  fromLine: number;
  lines: string[];
  totalLines: number;
  evictedLines: number;
  complete: boolean;
  exitCode?: number | null;
  signal?: string;
  waitingForInput: boolean;
  uncertainOutput?: boolean;
  execution: JobExecution;
}

export interface JobExecutor {
  generation(): number;
  start(command: JobCommand): Promise<{ kind: 'started'; execution: JobExecution } | { kind: 'rejected' }>;
  observe(execution: JobExecution, cursor: { line: number; evictedLines: number }): Promise<JobObservation>;
  cancel(execution: JobExecution): Promise<'terminated' | 'already_finished' | 'unknown'>;
}

export interface StartJob extends JobCommand {
  label: string;
  requestKey: string;
}

interface JobRecord extends JobSummary {
  version: 1;
  principalId: string;
  requestKey: string;
  fingerprint: string;
  execution?: JobExecution;
  line: number;
  openLine: string;
  evictedLines: number;
  cancelRequested: boolean;
  closedAt?: string;
}

export interface JobLogPage {
  job: JobSummary;
  cursor: number;
  nextCursor: number;
  text: string;
  hasMore: boolean;
}

export interface JobService {
  start(principalId: string, command: StartJob): JobSummary;
  get(principalId: string, lookup: { jobId?: string; requestKey?: string }): JobSummary;
  list(principalId: string): { total: number; jobs: JobSummary[] };
  readLog(principalId: string, jobId: string, cursor?: number, maxBytes?: number): JobLogPage;
  readOperatorLog(jobId: string, cursor?: number, maxBytes?: number): JobLogPage;
  cancel(principalId: string, jobId: string): Promise<JobSummary>;
  snapshot(): { total: number; jobs: JobSummary[] };
  upstreamLost(): void;
  close(): Promise<void>;
  collect(): Promise<void>;
}

export interface JobServiceOptions {
  directory: string;
  executor: JobExecutor;
  maxJobs?: number;
  maxActiveJobs?: number;
  maxLogBytes?: number;
  retentionMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  audit?: (event: string, fields: Record<string, unknown>) => void;
}

const STATES: JobState[] = ['starting', 'running', 'waiting_for_input', 'cancelling', 'succeeded', 'failed',
  'cancelled', 'rejected', 'tracking_lost', 'outcome_unknown'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_KEY = /^[A-Za-z0-9._:/-]{1,160}$/;

function hasObservedOutcome(state: JobState): boolean {
  return ['succeeded', 'failed', 'cancelled', 'rejected'].includes(state);
}

export function jobError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function summary(record: JobRecord): JobSummary {
  const { jobId, label, state, createdAt, updatedAt, startedAt, finishedAt, exitCode, signal, message, log } = record;
  return { jobId, label, state, createdAt, updatedAt, ...(startedAt ? { startedAt } : {}),
    ...(finishedAt ? { finishedAt } : {}), ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal ? { signal } : {}), ...(message ? { message } : {}), log: { ...log } };
}

function boundedInteger(value: number, name: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(name + ' is outside its supported range');
  return value;
}

function readRecord(filename: string): JobRecord {
  const record = JSON.parse(fs.readFileSync(filename, 'utf8')) as JobRecord;
  if (record.version !== 1 || !UUID.test(record.jobId) || path.basename(filename) !== record.jobId + '.json'
    || typeof record.principalId !== 'string' || !record.principalId || !REQUEST_KEY.test(record.requestKey)
    || !/^[a-f0-9]{64}$/.test(record.fingerprint) || !STATES.includes(record.state)
    || typeof record.label !== 'string' || typeof record.openLine !== 'string'
    || !Number.isSafeInteger(record.line) || record.line < 0
    || !Number.isSafeInteger(record.evictedLines) || record.evictedLines < 0
    || !record.log || !Number.isSafeInteger(record.log.bytes) || record.log.bytes < 0
    || !Number.isFinite(Date.parse(record.createdAt)) || !Number.isFinite(Date.parse(record.updatedAt))) {
    throw new Error('Invalid managed job record: ' + path.basename(filename));
  }
  return record;
}

export function createJobService(options: JobServiceOptions): JobService {
  const directory = options.directory;
  if (!path.isAbsolute(directory)) throw new Error('Managed job directory must be an absolute path');
  const executor = options.executor;
  const now = options.now ?? Date.now;
  const maxJobs = boundedInteger(options.maxJobs ?? 200, 'maxJobs', 1, 2000);
  const maxActiveJobs = boundedInteger(options.maxActiveJobs ?? Math.min(32, maxJobs), 'maxActiveJobs', 1, maxJobs);
  const maxLogBytes = boundedInteger(options.maxLogBytes ?? 1024 * 1024, 'maxLogBytes', 64, 16 * 1024 * 1024);
  const retentionMs = boundedInteger(options.retentionMs ?? 7 * 24 * 60 * 60_000, 'retentionMs', 1000, 90 * 24 * 60 * 60_000);
  const intervalMs = boundedInteger(options.pollIntervalMs ?? 2000, 'pollIntervalMs', 0, 60_000);
  const records = new Map<string, JobRecord>();
  const pending = new Map<string, Promise<void>>();
  const launching = new Map<string, Promise<void>>();
  const cancelling = new Map<string, Promise<JobSummary>>();
  let stopped = false;
  let closing: Promise<void> | undefined;
  const lease = acquireJobStoreLease(directory);

  try {
    const keys = new Set<string>();
    for (const filename of fs.readdirSync(directory).filter(name => JOB_RECORD_NAME.test(name))) {
      const recordPath = path.join(directory, filename);
      if (!fs.lstatSync(recordPath).isFile()) throw new Error('Unrecognized managed job record');
      const record = readRecord(recordPath);
      const key = JSON.stringify([record.principalId, record.requestKey]);
      if (keys.has(key)) throw new Error('Managed job history contains duplicate submission keys; reconcile the records before starting');
      keys.add(key);
      const logPath = path.join(directory, record.jobId + '.log');
      const size = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
      if (size > maxLogBytes) throw new Error('Managed job log exceeds configured limit');
      let changed = size !== record.log.bytes;
      if (size < record.log.bytes) record.log.hasGaps = true;
      record.log.bytes = size;
      if (!record.closedAt) {
        if (hasObservedOutcome(record.state)) {
          record.log.hasGaps = true;
          record.message = 'Relay restarted after the observed outcome; remaining output collection was interrupted.';
        } else {
          record.state = 'tracking_lost';
          record.message = 'Relay restarted. Execution outcome is unknown; do not replay this submission.';
        }
        record.updatedAt = new Date(now()).toISOString();
        record.closedAt = record.updatedAt;
        record.log.collectionStopped = true;
        changed = true;
      }
      if (changed) writeJobRecord(directory, record, lease);
      records.set(record.jobId, record);
    }
    const cleanup = cleanupJobArtifacts(directory, new Set(records.keys()), lease);
    if (cleanup.temporaryFiles || cleanup.orphanLogs) options.audit?.('job.store_cleanup', cleanup);
  } catch (error) {
    lease.release();
    throw error;
  }

  function persist(record: JobRecord): void {
    record.updatedAt = new Date(now()).toISOString();
    writeJobRecord(directory, record, lease);
  }

  function transition(record: JobRecord, state: JobState, message?: string): void {
    const changed = record.state !== state;
    record.state = state;
    record.message = message;
    persist(record);
    if (changed) options.audit?.('job.state', { jobId: record.jobId, principalId: record.principalId, state });
  }

  function finishTracking(record: JobRecord): void {
    record.closedAt = new Date(now()).toISOString();
    record.log.collectionStopped = true;
    persist(record);
  }

  function loseTracking(record: JobRecord, message: string): void {
    if (record.closedAt) return;
    record.closedAt = new Date(now()).toISOString();
    record.log.collectionStopped = true;
    if (hasObservedOutcome(record.state)) {
      record.log.hasGaps = true;
      transition(record, record.state, 'The observed outcome is preserved; remaining output collection was interrupted.');
    } else transition(record, 'tracking_lost', message);
  }

  function prune(makeRoom = false): void {
    lease.assertOwned();
    const removable = [...records.values()].filter(record => record.closedAt)
      .sort((a, b) => Date.parse(a.closedAt!) - Date.parse(b.closedAt!));
    for (const record of removable) {
      const retainedLimit = makeRoom ? maxJobs - 1 : maxJobs;
      if (now() - Date.parse(record.closedAt!) < retentionMs && records.size <= retainedLimit) continue;
      const logPath = path.join(directory, record.jobId + '.log');
      if (fs.existsSync(logPath)) fs.unlinkSync(logPath);
      if (record.log.bytes) record.log.hasGaps = true;
      record.log.bytes = 0;
      const recordPath = path.join(directory, record.jobId + '.json');
      if (fs.existsSync(recordPath)) fs.unlinkSync(recordPath);
      records.delete(record.jobId);
    }
  }

  try { prune(); }
  catch (error) { lease.release(); throw error; }

  function owned(principalId: string, lookup: { jobId?: string; requestKey?: string }): JobRecord {
    if (Boolean(lookup.jobId) === Boolean(lookup.requestKey)) throw jobError('invalid_arguments', 'Provide exactly one jobId or requestKey');
    const record = lookup.jobId ? records.get(lookup.jobId)
      : [...records.values()].find(candidate => candidate.principalId === principalId && candidate.requestKey === lookup.requestKey);
    if (!record || record.principalId !== principalId) throw jobError('not_found', 'Job not found on this relay for this principal');
    return record;
  }

  function append(record: JobRecord, text: string): void {
    if (!text || record.log.limited) return;
    lease.assertOwned();
    const bytes = Buffer.from(text);
    let count = Math.min(bytes.length, maxLogBytes - record.log.bytes);
    while (count > 0 && count < bytes.length && (bytes[count] & 0xc0) === 0x80) count--;
    if (count) {
      const descriptor = fs.openSync(path.join(directory, record.jobId + '.log'), 'a', 0o600);
      try {
        fs.writeFileSync(descriptor, bytes.subarray(0, count));
        fs.fsyncSync(descriptor);
      } finally { fs.closeSync(descriptor); }
      record.log.bytes += count;
    }
    if (count < bytes.length || record.log.bytes === maxLogBytes) record.log.limited = true;
  }

  function collectLines(record: JobRecord, observation: JobObservation): void {
    const { fromLine, lines } = observation;
    if (record.log.limited) {
      record.line = Math.max(record.line, fromLine + Math.max(0, lines.length - 1));
      record.openLine = '';
      record.evictedLines = observation.evictedLines;
      return;
    }
    if (observation.uncertainOutput && !record.log.hasGaps) {
      record.log.hasGaps = true;
      append(record, '\n[Relay: upstream represented a blank or literal placeholder line ambiguously]\n');
    }
    if (fromLine > record.line) {
      record.log.hasGaps = true;
      append(record, '\n[Relay: upstream output gap before line ' + fromLine + ']\n');
      record.line = fromLine;
      record.openLine = '';
    }
    if (fromLine < record.line) throw jobError('observation_invalid', 'Output position moved backwards');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const position = fromLine + index;
      if (position === record.line) {
        if (!line.startsWith(record.openLine)) throw jobError('observation_invalid', 'An observed output line changed');
        append(record, line.slice(record.openLine.length));
      } else {
        append(record, '\n' + line);
      }
      record.line = position;
      record.openLine = record.log.limited ? '' : line;
    }
    record.evictedLines = observation.evictedLines;
  }

  async function observe(record: JobRecord): Promise<void> {
    if (record.closedAt || !record.execution || stopped) return;
    if (record.execution.generation !== executor.generation()) {
      loseTracking(record, 'The process owner changed. Execution outcome is unknown; do not replay this submission.');
      return;
    }
    try {
      for (let page = 0; page < 4; page++) {
        const observation = await executor.observe(record.execution, { line: record.line, evictedLines: record.evictedLines });
        if (record.closedAt || stopped || record.execution.generation !== executor.generation()) return;
        record.execution = observation.execution;
        collectLines(record, observation);
        if (observation.complete) {
          record.finishedAt ??= new Date(now()).toISOString();
          record.exitCode = observation.exitCode;
          record.signal = observation.signal;
          if (record.state !== 'cancelled') {
            const state = observation.exitCode === 0 ? 'succeeded'
              : typeof observation.exitCode === 'number' || observation.signal ? 'failed' : 'outcome_unknown';
            transition(record, state, state === 'outcome_unknown' ? 'The process ended, but its exit status was not verified.' : undefined);
          }
        } else if (record.cancelRequested) transition(record, 'cancelling');
        else transition(record, observation.waitingForInput ? 'waiting_for_input' : 'running');
        const readThrough = observation.fromLine + observation.lines.length;
        if (observation.complete && readThrough >= observation.totalLines) {
          finishTracking(record);
          return;
        }
        if (readThrough >= observation.totalLines || observation.lines.length === 0) return;
      }
    } catch (error) {
      if (record.closedAt || stopped) return;
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      options.audit?.('job.observation_error', { jobId: record.jobId, code: typeof code === 'string' ? code : 'observation_failed',
        ...(code === 'observation_invalid' || code === 'tracking_lost' ? { detail: (error as Error).message } : {}) });
      if (hasObservedOutcome(record.state) || code === 'tracking_lost' || record.execution.generation !== executor.generation()) {
        loseTracking(record, 'Process identity or output tracking was lost. Execution outcome is unknown.');
      } else {
        record.closedAt = new Date(now()).toISOString();
        record.log.collectionStopped = true;
        transition(record, 'outcome_unknown', 'Could not verify process output or outcome. The command was not replayed.');
      }
    }
  }

  function collectOne(record: JobRecord): Promise<void> {
    const existing = pending.get(record.jobId);
    if (existing) return existing;
    const work = observe(record).finally(() => pending.delete(record.jobId));
    pending.set(record.jobId, work);
    return work;
  }

  async function launch(record: JobRecord, command: JobCommand): Promise<void> {
    try {
      if (record.closedAt || stopped) return;
      const result = await executor.start(command);
      if (record.closedAt || stopped) return;
      if (result.kind === 'rejected') {
        record.finishedAt = new Date(now()).toISOString();
        transition(record, 'rejected', 'Desktop Commander refused the command; it was not started.');
        finishTracking(record);
        return;
      }
      if (result.execution.generation !== executor.generation()) {
        loseTracking(record, 'The process owner changed during submission. Do not replay this submission.');
        return;
      }
      record.execution = result.execution;
      record.startedAt = new Date(result.execution.startedAfter).toISOString();
      transition(record, record.cancelRequested ? 'cancelling' : 'running');
      if (record.cancelRequested) await cancel(record.principalId, record.jobId);
      else await collectOne(record);
    } catch {
      if (record.closedAt || stopped) return;
      record.closedAt = new Date(now()).toISOString();
      record.log.collectionStopped = true;
      transition(record, 'outcome_unknown', 'Submission did not return a verified process handle. Look up this requestKey; do not replay it.');
    }
  }

  function start(principalId: string, input: StartJob): JobSummary {
    if (stopped) throw jobError('unavailable', 'Job tracking is stopped');
    if (!principalId || typeof input.label !== 'string' || !input.label.trim() || input.label.length > 120
      || /[\u0000-\u001f]/.test(input.label) || !REQUEST_KEY.test(input.requestKey)
      || typeof input.command !== 'string' || !input.command.trim() || input.command.length > 128 * 1024
      || input.command.includes('\0') || input.command.trim() === 'node:local'
      || (input.shell !== undefined && (typeof input.shell !== 'string' || !path.isAbsolute(input.shell) || input.shell.includes('\0')))) {
      throw jobError('invalid_arguments', 'Use a label, a requestKey (1–160 letters/digits/._:/-), and a nonempty shell command; interactive node:local is unsupported');
    }
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ command: input.command, shell: input.shell ?? null })).digest('hex');
    const existing = [...records.values()].find(record => record.principalId === principalId && record.requestKey === input.requestKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw jobError('conflict', 'This requestKey already identifies a different command');
      return summary(existing);
    }
    prune(true);
    if (records.size >= maxJobs || [...records.values()].filter(record => !record.closedAt).length >= maxActiveJobs) {
      throw jobError('capacity', 'Managed job capacity reached; no command was started');
    }
    const timestamp = new Date(now()).toISOString();
    const record: JobRecord = {
      version: 1, jobId: crypto.randomUUID(), principalId, requestKey: input.requestKey, fingerprint,
      label: input.label.trim(), state: 'starting', createdAt: timestamp, updatedAt: timestamp,
      log: { bytes: 0, limited: false, hasGaps: false, collectionStopped: false },
      line: 0, openLine: '', evictedLines: 0, cancelRequested: false,
    };
    records.set(record.jobId, record);
    try { writeJobRecord(directory, record, lease); }
    catch {
      record.state = 'rejected';
      record.finishedAt = timestamp;
      record.closedAt = timestamp;
      record.log.collectionStopped = true;
      record.message = 'The receipt could not be synchronized. No command was submitted; this request key remains reserved.';
      try { writeJobRecord(directory, record, lease); } catch { /* Preserve the in-memory reservation even when storage is unavailable. */ }
      options.audit?.('job.persistence_error', { jobId: record.jobId, principalId });
      throw jobError('persistence_failed', 'Could not save the job receipt. No command was submitted; look up this requestKey before retrying.');
    }
    options.audit?.('job.created', { jobId: record.jobId, principalId });
    const work = launch(record, { command: input.command, shell: input.shell }).catch(() => {
      options.audit?.('job.persistence_error', { jobId: record.jobId, principalId });
    }).finally(() => launching.delete(record.jobId));
    launching.set(record.jobId, work);
    return summary(record);
  }

  async function cancel(principalId: string, jobId: string): Promise<JobSummary> {
    const record = owned(principalId, { jobId });
    if (stopped || record.closedAt || hasObservedOutcome(record.state)) return summary(record);
    const existing = cancelling.get(jobId);
    if (existing) return existing;
    record.cancelRequested = true;
    transition(record, 'cancelling');
    if (!record.execution) return summary(record);
    const work = (async () => {
      await pending.get(jobId);
      if (record.closedAt || !record.execution || stopped) return summary(record);
      try {
        const outcome = await executor.cancel(record.execution);
        if (record.closedAt || stopped) return summary(record);
        if (outcome === 'terminated') {
          record.finishedAt = new Date(now()).toISOString();
          transition(record, 'cancelled', 'Desktop Commander confirmed termination of the owned process tree.');
          await collectOne(record);
          if (!record.closedAt && record.state === 'cancelled') finishTracking(record);
        } else if (outcome === 'already_finished') {
          await collectOne(record);
          if (!record.closedAt) loseTracking(record, 'No active owned session remains, but its final outcome could not be verified.');
        } else {
          loseTracking(record, 'Could not confirm termination of the owned process. No additional termination was attempted.');
        }
      } catch {
        if (!record.closedAt && !stopped) loseTracking(record, 'Termination outcome is unknown. The command was not replayed.');
      }
      return summary(record);
    })().finally(() => cancelling.delete(jobId));
    cancelling.set(jobId, work);
    return work;
  }

  function list(principalId?: string): { total: number; jobs: JobSummary[] } {
    const rows = [...records.values()].filter(record => principalId === undefined || record.principalId === principalId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.jobId.localeCompare(a.jobId));
    return { total: rows.length, jobs: rows.slice(0, 50).map(summary) };
  }

  async function collect(): Promise<void> {
    if (stopped) return;
    const candidates = [...records.values()].filter(record => record.execution && !record.closedAt && !cancelling.has(record.jobId));
    let next = 0;
    await Promise.allSettled(Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (next < candidates.length) await collectOne(candidates[next++]);
    }));
    if (!stopped) prune();
  }

  function stopTracking(): void {
    for (const record of records.values()) loseTracking(record, 'The process owner stopped. Execution outcome is unknown; do not replay this submission.');
  }

  function upstreamLost(): void {
    if (!stopped) stopTracking();
  }

  const timer = intervalMs ? setInterval(() => void collect().catch(() => {}), intervalMs) : undefined;
  timer?.unref();

  const service: JobService = {
    start, cancel, collect, upstreamLost,
    get(principalId, lookup) { return summary(owned(principalId, lookup)); },
    list(principalId) { return list(principalId); },
    snapshot() { return list(); },
    readOperatorLog(jobId, cursor, maxBytes) {
      const record = records.get(jobId);
      if (!record) throw jobError('not_found', 'Job not found on this relay');
      return service.readLog(record.principalId, jobId, cursor, maxBytes);
    },
    readLog(principalId, jobId, cursor = 0, maxBytes = 8192) {
      const record = owned(principalId, { jobId });
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > record.log.bytes
        || !Number.isSafeInteger(maxBytes) || maxBytes < 4 || maxBytes > 12 * 1024) {
        throw jobError('invalid_arguments', 'Use a valid log cursor and maxBytes between 4 and 12288');
      }
      const filename = path.join(directory, jobId + '.log');
      const bytes = record.log.bytes ? fs.readFileSync(filename) : Buffer.alloc(0);
      if (cursor < bytes.length && (bytes[cursor] & 0xc0) === 0x80) throw jobError('invalid_arguments', 'Cursor must be a UTF-8 byte boundary');
      let end = Math.min(cursor + maxBytes, bytes.length);
      while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      return { job: summary(record), cursor, nextCursor: end, text: bytes.subarray(cursor, end).toString('utf8'), hasMore: end < bytes.length };
    },
    close() {
      if (closing) return closing;
      if (timer) clearInterval(timer);
      stopped = true;
      let trackingError: unknown;
      try { stopTracking(); } catch (error) { trackingError = error; }
      closing = (async () => {
        await Promise.allSettled([...launching.values(), ...pending.values(), ...cancelling.values()]);
        if (!lease.release()) options.audit?.('job.store_ownership_lost', {});
        if (trackingError) throw trackingError;
      })();
      return closing;
    },
  };
  return service;
}
