import { projectJobSummary, type DashboardJob } from './dashboard-model.ts';

export const JOB_LOG_PAGE_BYTES = 12 * 1024;

export interface DashboardLogRequest {
  jobId: string;
  cursor: number;
}

export interface DashboardLogPage {
  job: DashboardJob;
  cursor: number;
  nextCursor: number;
  text: string;
  hasMore: boolean;
  log: { bytes: number; limited: boolean; hasGaps: boolean; collectionStopped: boolean };
}

export interface DashboardLogReader {
  (jobId: string, cursor: number, maxBytes: number): unknown | Promise<unknown>;
}

function object(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
}

function invalid(code: 'invalid_arguments' | 'invalid_result'): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

export function parseLogRequest(query: URLSearchParams): DashboardLogRequest {
  if ([...query.keys()].some(key => key !== 'jobId' && key !== 'cursor') || query.getAll('jobId').length !== 1 || query.getAll('cursor').length > 1) throw invalid('invalid_arguments');
  const jobId = query.get('jobId') ?? '';
  const cursorText = query.get('cursor') ?? '0';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(jobId) || !/^(0|[1-9][0-9]*)$/.test(cursorText)) throw invalid('invalid_arguments');
  const cursor = Number(cursorText);
  if (!Number.isSafeInteger(cursor)) throw invalid('invalid_arguments');
  return { jobId, cursor };
}

export function projectLogPage(input: unknown, request: DashboardLogRequest): DashboardLogPage {
  const value = object(input);
  const rawJob = object(value.job);
  const job = projectJobSummary(rawJob);
  const log = object(rawJob.log);
  if (!job || job.jobId !== request.jobId || value.cursor !== request.cursor || typeof value.text !== 'string'
    || typeof value.nextCursor !== 'number' || !Number.isSafeInteger(value.nextCursor) || value.nextCursor < request.cursor
    || typeof value.hasMore !== 'boolean' || typeof log.bytes !== 'number' || !Number.isSafeInteger(log.bytes) || log.bytes < value.nextCursor
    || typeof log.limited !== 'boolean' || typeof log.hasGaps !== 'boolean' || typeof log.collectionStopped !== 'boolean') throw invalid('invalid_result');
  const bytes = Buffer.byteLength(value.text);
  if (bytes > JOB_LOG_PAGE_BYTES || value.nextCursor !== request.cursor + bytes || value.hasMore !== (value.nextCursor < log.bytes)) throw invalid('invalid_result');
  return {
    job, cursor: request.cursor, nextCursor: value.nextCursor, text: value.text, hasMore: value.hasMore,
    log: { bytes: log.bytes, limited: log.limited, hasGaps: log.hasGaps, collectionStopped: log.collectionStopped },
  };
}

export function logError(error: unknown): { status: number; error: { code: string; message: string } } {
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (code === 'invalid_arguments') return { status: 400, error: { code: 'invalid_arguments', message: 'Invalid job ID or saved-log cursor.' } };
  if (code === 'not_found') return { status: 404, error: { code: 'not_found', message: 'This job log is not retained on this relay.' } };
  return { status: 500, error: { code: 'read_failed', message: 'The saved log page could not be read.' } };
}

export function renderLogViewer(): string {
  return `<section class="panel job-log-viewer" id="job-log-viewer" aria-labelledby="job-log-title" hidden>
<div class="panel-header"><div><h2 id="job-log-title" tabindex="-1">Saved job log</h2><p id="job-log-summary"></p></div><button type="button" class="log-button" data-job-log-action="close">Close viewer</button></div>
<div class="log-controls"><button type="button" class="log-button" data-job-log-action="start">Start</button><button type="button" class="log-button" data-job-log-action="refresh">Refresh page</button><button type="button" class="log-button" data-job-log-action="next">Next page</button><span>Up to 12 KiB per page · reads on request</span></div>
<p id="job-log-status" class="log-status" role="status" aria-live="polite"></p>
<pre id="job-log-output" class="job-log-output" tabindex="0" aria-label="Saved job output"></pre>
<div class="notes"><p>Only this page is kept in the viewer. Reading or closing it does not run, retry or stop the job. Saved logs can contain sensitive command output.</p></div>
</section>`;
}
