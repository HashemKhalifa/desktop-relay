import type { ActiveOperations, OperationSummary } from './operations.ts';

export interface DashboardJob {
  jobId: string;
  label: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
}

export interface DashboardRuntimeStatus {
  upstream: string;
  sessions: number;
  activePosts: number;
  pid: number;
  generation: number;
  operations?: ActiveOperations;
  jobs?: { total: number; jobs: DashboardJob[]; truncated?: boolean };
  device?: { deviceId: string; displayName: string };
  scope?: 'this-relay';
  reportedDeviceCount?: 1;
  version?: string;
  build?: { revision: string | null; dirty: boolean | null };
  startedAt?: string;
  jobLogsAvailable?: boolean;
}

const JOB_STATES = new Set(['starting', 'running', 'waiting_for_input', 'cancelling', 'succeeded', 'failed', 'cancelled', 'rejected', 'tracking_lost', 'outcome_unknown']);
const OPERATION_STATES = new Set(['running', 'returned', 'tool_error', 'outcome_unknown', 'denied']);
const OPERATION_REASONS = new Set(['tool_error', 'request_failed', 'request_cancelled', 'session_changed', 'access_denied', 'legacy_widget', 'response_unrecorded']);
const MAX_ITEMS = 40;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

function integer(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function timestamp(value: unknown): string | undefined {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;
}

export function projectJobSummary(input: unknown): DashboardJob | undefined {
  const value = object(input);
  const jobId = text(value.jobId, 128);
  const label = text(value.label, 200);
  const createdAt = timestamp(value.createdAt);
  const updatedAt = timestamp(value.updatedAt);
  if (!jobId || !label || !createdAt || !updatedAt || !JOB_STATES.has(String(value.state))) return;
  const startedAt = timestamp(value.startedAt);
  const finishedAt = timestamp(value.finishedAt);
  return {
    jobId, label, state: String(value.state), createdAt, updatedAt,
    ...(startedAt ? { startedAt } : {}), ...(finishedAt ? { finishedAt } : {}),
    ...(value.exitCode === null || typeof value.exitCode === 'number' && Number.isSafeInteger(value.exitCode) ? { exitCode: value.exitCode as number | null } : {}),
  };
}

function operationSummary(input: unknown): OperationSummary | undefined {
  const value = object(input);
  const operationId = text(value.operationId, 128);
  const tool = text(value.tool, 128);
  const startedAt = timestamp(value.startedAt);
  const updatedAt = timestamp(value.updatedAt);
  if (!operationId || !tool || !startedAt || !updatedAt || !OPERATION_STATES.has(String(value.state))) return;
  const finishedAt = timestamp(value.finishedAt);
  return {
    operationId, tool, state: value.state as OperationSummary['state'], startedAt, updatedAt,
    audience: value.audience === 'model' || value.audience === 'app' ? value.audience : 'unknown',
    ...(finishedAt ? { finishedAt } : {}),
    ...(typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0 ? { durationMs: value.durationMs } : {}),
    ...(OPERATION_REASONS.has(String(value.reason)) ? { reason: value.reason as OperationSummary['reason'] } : {}),
  };
}

export function projectRuntimeStatus(input: unknown): DashboardRuntimeStatus {
  const value = object(input);
  const status: DashboardRuntimeStatus = {
    upstream: ['running', 'starting', 'down', 'dead'].includes(String(value.upstream)) ? String(value.upstream) : 'unknown',
    sessions: integer(value.sessions), activePosts: integer(value.activePosts), pid: integer(value.pid), generation: integer(value.generation),
  };
  if (value.operations !== undefined) {
    const operations = object(value.operations);
    const active = Array.isArray(operations.active) ? operations.active : [];
    status.operations = { active: active.slice(0, MAX_ITEMS).map(operationSummary).filter((item): item is OperationSummary => item !== undefined), activeCount: Math.max(integer(operations.activeCount), active.length), truncated: operations.truncated === true || active.length > MAX_ITEMS };
  }
  if (value.jobs !== undefined) {
    const snapshot = object(value.jobs);
    const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
    const summaries = jobs.slice(0, MAX_ITEMS).map(projectJobSummary).filter((item): item is DashboardJob => item !== undefined);
    status.jobs = { total: Math.max(integer(snapshot.total), summaries.length), jobs: summaries, truncated: snapshot.truncated === true || jobs.length > MAX_ITEMS || integer(snapshot.total) > summaries.length };
  }
  const device = object(value.device);
  const deviceId = text(device.deviceId, 128);
  const displayName = typeof device.displayName === 'string' && [...device.displayName].length <= 80
    ? text(device.displayName, 160) : undefined;
  if (deviceId && displayName) status.device = { deviceId, displayName };
  if (value.scope === 'this-relay' && value.reportedDeviceCount === 1) {
    status.scope = 'this-relay';
    status.reportedDeviceCount = 1;
  }
  const version = text(value.version, 64);
  if (version) status.version = version;
  const build = object(value.build);
  if (value.build !== undefined) status.build = {
    revision: typeof build.revision === 'string' && /^[a-f0-9]{7,64}$/i.test(build.revision) ? build.revision : null,
    dirty: typeof build.dirty === 'boolean' ? build.dirty : null,
  };
  const startedAt = timestamp(value.startedAt);
  if (startedAt) status.startedAt = startedAt;
  if (typeof value.jobLogsAvailable === 'boolean') status.jobLogsAvailable = value.jobLogsAvailable;
  return status;
}
