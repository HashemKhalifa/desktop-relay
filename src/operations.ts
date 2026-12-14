import fs from 'node:fs';

export interface OperationSummary {
  operationId: string;
  tool: string;
  audience: 'model' | 'app' | 'unknown';
  state: 'running' | 'returned' | 'tool_error' | 'outcome_unknown' | 'denied';
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationMs?: number;
  reason?: 'tool_error' | 'request_failed' | 'request_cancelled' | 'session_changed' | 'access_denied' | 'legacy_widget' | 'response_unrecorded';
}

export interface ActiveOperations {
  active: OperationSummary[];
  activeCount: number;
  truncated: boolean;
}

export interface RecentOperations {
  items: OperationSummary[];
  truncated: boolean;
  bytesRead: number;
}

const MAX_TAIL_BYTES = 256 * 1024;
const MAX_RECENT = 40;
const REASONS = new Set(['tool_error', 'request_failed', 'request_cancelled', 'session_changed', 'access_denied', 'legacy_widget', 'response_unrecorded']);

function text(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

function audience(value: unknown): OperationSummary['audience'] {
  return value === 'model' ? 'model' : value === 'app' || value === 'legacy-ui' ? 'app' : 'unknown';
}

function duration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, Number.MAX_SAFE_INTEGER) : undefined;
}

function summarize(event: string, fields: Record<string, unknown>, at: string, operationId: string, previous?: OperationSummary): OperationSummary | undefined {
  const tool = text(fields.tool, 128);
  if (!tool) return;
  const milliseconds = duration(fields.ms);
  const state = event === 'tool.call' ? 'outcome_unknown'
    : event === 'tool.denied' ? 'denied'
    : event === 'tool.error' ? 'outcome_unknown'
    : fields.isError === true ? 'tool_error'
    : fields.isError === false ? 'returned' : 'outcome_unknown';
  const startedAt = previous?.startedAt ?? (milliseconds === undefined ? at : new Date(Math.max(0, Date.parse(at) - milliseconds)).toISOString());
  const reason = event === 'tool.call' ? 'response_unrecorded'
    : event === 'tool.denied' ? fields.reason === 'legacy-widget' ? 'legacy_widget' : 'access_denied'
    : state === 'tool_error' ? 'tool_error'
    : state === 'outcome_unknown' ? REASONS.has(String(fields.reason)) ? fields.reason as OperationSummary['reason'] : 'request_failed'
    : undefined;
  return {
    operationId, tool, audience: audience(fields.audience ?? previous?.audience), state, startedAt, updatedAt: at,
    ...(event === 'tool.call' ? {} : { finishedAt: at }),
    ...(milliseconds === undefined ? {} : { durationMs: milliseconds }),
    ...(reason === undefined ? {} : { reason }),
  };
}

export function createOperationTracker(limit = 128): {
  record(event: string, fields: Record<string, unknown>, at?: string): void;
  snapshot(): ActiveOperations;
} {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('operation limit must be a positive integer');
  const active = new Map<string, OperationSummary>();
  let truncated = false;
  return {
    record(event, fields, at = new Date().toISOString()) {
      if (event === 'upstream.state' && (fields.state === 'dead' || fields.state === 'down')) {
        active.clear();
        return;
      }
      const operationId = text(fields.operationId, 128);
      if (!operationId || Number.isNaN(Date.parse(at))) return;
      if (event === 'tool.result' || event === 'tool.error') {
        active.delete(operationId);
        return;
      }
      if (event !== 'tool.call' || active.has(operationId)) return;
      const operation = summarize(event, fields, at, operationId);
      if (!operation) return;
      if (active.size >= limit) {
        truncated = true;
        return;
      }
      active.set(operationId, { ...operation, state: 'running', reason: undefined });
    },
    snapshot() {
      return { active: [...active.values()].map(item => ({ ...item })).sort((a, b) => b.startedAt.localeCompare(a.startedAt)), activeCount: active.size, truncated };
    },
  };
}

function readTail(file: string, maxBytes: number): { lines: string[]; truncated: boolean; bytesRead: number } {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lines: [], truncated: false, bytesRead: 0 };
    throw error;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const offset = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, offset);
    let contents = buffer.subarray(0, bytesRead).toString('utf8');
    if (offset > 0) {
      const newline = contents.indexOf('\n');
      contents = newline === -1 ? '' : contents.slice(newline + 1);
    }
    return { lines: contents.split('\n'), truncated: offset > 0, bytesRead };
  } finally {
    fs.closeSync(fd);
  }
}

export function collectRecentOperations(auditPath: string, options: { maxBytes?: number; maxEntries?: number } = {}): RecentOperations {
  const maxBytes = options.maxBytes ?? MAX_TAIL_BYTES;
  const maxEntries = options.maxEntries ?? MAX_RECENT;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_TAIL_BYTES) throw new Error('invalid audit tail limit');
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_RECENT) throw new Error('invalid recent operation limit');
  const entries = new Map<string, OperationSummary>();
  let truncated = false;
  let bytesRead = 0;
  let legacyIndex = 0;
  for (const file of [`${auditPath}.1`, auditPath]) {
    const tail = readTail(file, maxBytes);
    truncated ||= tail.truncated;
    bytesRead += tail.bytesRead;
    for (const line of tail.lines) {
      let row: Record<string, unknown>;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || typeof row !== 'object' || typeof row.ts !== 'string' || Number.isNaN(Date.parse(row.ts))) continue;
      const event = row.event;
      if (event !== 'tool.call' && event !== 'tool.result' && event !== 'tool.error' && event !== 'tool.denied') continue;
      const id = text(row.operationId, 128);
      if (!id && event === 'tool.call') continue;
      const operationId = id ?? `legacy-${legacyIndex++}`;
      const operation = summarize(event, row, new Date(row.ts).toISOString(), operationId, entries.get(operationId));
      if (!operation) continue;
      entries.delete(operationId);
      entries.set(operationId, operation);
      if (entries.size > maxEntries * 4) {
        entries.delete(entries.keys().next().value!);
        truncated = true;
      }
    }
  }
  const items = [...entries.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { items: items.slice(0, maxEntries), truncated: truncated || items.length > maxEntries, bytesRead };
}
