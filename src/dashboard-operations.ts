import { projectRuntimeStatus, type DashboardJob, type DashboardRuntimeStatus } from './dashboard-model.ts';
import type { OperationSummary, RecentOperations } from './operations.ts';
import { renderLogViewer } from './dashboard-logs.ts';

const JOB_LABELS: Record<string, string> = {
  starting: 'Starting', running: 'Running', waiting_for_input: 'Waiting for input', cancelling: 'Stop requested',
  succeeded: 'Succeeded', failed: 'Failed', cancelled: 'Stopped', rejected: 'Not started',
  tracking_lost: 'Tracking lost', outcome_unknown: 'Outcome unknown',
};
const OPERATION_LABELS: Record<OperationSummary['state'], string> = {
  running: 'In progress', returned: 'Response returned', tool_error: 'Tool error', outcome_unknown: 'Outcome unconfirmed', denied: 'Denied',
};
const REASONS: Record<string, string> = {
  tool_error: 'The tool returned an error.',
  request_failed: 'The request ended without a confirmed response. Check the original work before retrying.',
  request_cancelled: 'The request was cancelled. This does not confirm that its command stopped.',
  session_changed: 'The connection changed before the response could be confirmed. Check the original work before retrying.',
  access_denied: 'The tool was not permitted for this request.',
  legacy_widget: 'An automatic preview request was rejected.',
  response_unrecorded: 'No outcome appears in the retained audit window. This does not establish whether the work is still running.',
};

function html(value: string | number): string {
  return String(value).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

function elapsed(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)} s`;
  if (milliseconds < 3_600_000) return `${Math.floor(milliseconds / 60_000)} min ${Math.floor(milliseconds / 1000) % 60} s`;
  return `${Math.floor(milliseconds / 3_600_000)} h ${Math.floor(milliseconds / 60_000) % 60} min`;
}

function time(iso: string): string {
  return `<time datetime="${html(iso)}">${html(new Date(iso).toLocaleString())}</time>`;
}

function tone(state: string): string {
  return ['tool_error', 'failed', 'denied', 'rejected'].includes(state) ? 'error'
    : ['outcome_unknown', 'tracking_lost', 'waiting_for_input'].includes(state) ? 'attention'
    : ['succeeded', 'returned', 'cancelled'].includes(state) ? 'done' : 'active';
}

function operationRow(operation: OperationSummary, now: Date): string {
  const duration = operation.state === 'running' ? Math.max(0, now.getTime() - Date.parse(operation.startedAt)) : operation.durationMs;
  const reason = operation.reason ? REASONS[operation.reason] : undefined;
  return `<li class="work-item" data-operation-id="${html(operation.operationId)}"><div class="work-heading"><strong>${html(operation.tool)}</strong><span class="work-state" data-tone="${tone(operation.state)}">${OPERATION_LABELS[operation.state]}</span></div><div class="work-meta"><span>${operation.audience === 'app' ? 'Preview request' : operation.audience === 'model' ? 'Agent request' : 'Request source unavailable'}</span>${duration === undefined ? '' : `<span>${elapsed(duration)}</span>`}<span>${time(operation.finishedAt ?? operation.startedAt)}</span></div>${reason ? `<p class="work-detail">${html(reason)}</p>` : ''}</li>`;
}

function jobRow(job: DashboardJob, now: Date, canReadLogs: boolean): string {
  const live = ['starting', 'running', 'waiting_for_input', 'cancelling'].includes(job.state);
  const duration = live ? Math.max(0, now.getTime() - Date.parse(job.startedAt ?? job.createdAt))
    : job.startedAt && job.finishedAt ? Math.max(0, Date.parse(job.finishedAt) - Date.parse(job.startedAt)) : undefined;
  return `<li class="work-item" data-job-id="${html(job.jobId)}"><div class="work-heading"><strong>${html(job.label)}</strong><span class="work-state" data-tone="${tone(job.state)}">${html(JOB_LABELS[job.state])}</span></div><div class="work-meta">${duration === undefined ? '' : `<span>${elapsed(duration)}</span>`}${typeof job.exitCode === 'number' ? `<span>Exit ${job.exitCode}</span>` : ''}<span>Updated ${time(job.updatedAt)}</span></div><code class="job-id">${html(job.jobId)}</code>${canReadLogs ? `<button type="button" class="log-button log-open" data-job-log-id="${html(job.jobId)}" data-job-label="${html(job.label)}" aria-controls="job-log-viewer">View saved log</button>` : ''}${job.state === 'tracking_lost' || job.state === 'outcome_unknown' ? '<p class="work-detail">Execution needs reconciliation before retrying.</p>' : ''}</li>`;
}

export function renderOperations(recent: RecentOperations, now: Date, input?: DashboardRuntimeStatus): string {
  const status = input ? projectRuntimeStatus(input) : undefined;
  const active = status?.operations?.active ?? [];
  const activeIds = new Set(active.map(operation => operation.operationId));
  const history = recent.items.filter(operation => !activeIds.has(operation.operationId));
  const jobs = status?.jobs;
  const visibleJobs = jobs?.jobs.slice(0, 12) ?? [];
  const visibleActive = active.slice(0, 12);
  const visibleHistory = history.slice(0, 20);
  const name = status?.device?.displayName ?? 'Desktop Relay';
  const build = status?.build;
  const revision = build?.revision ? ` · ${html(build.revision.slice(0, 12))}` : '';
  const upstream = status?.upstream === 'running' ? 'Ready' : status?.upstream ? `Upstream ${status.upstream}` : 'Live status unavailable';
  const device = status?.device ? `<div class="runtime-identity"><strong>${html(name)}</strong><span>${status.scope === 'this-relay' && status.reportedDeviceCount === 1 ? '1 machine reported by this relay' : 'This relay instance'}</span><code>${html(status.device.deviceId)}</code></div>` : '';
  return `${device}<section class="metrics operations-metrics" aria-label="Current relay status">
<div class="metric"><span class="metric-label">Local execution</span><strong class="metric-text">${html(upstream)}</strong><span class="metric-note">${status ? `${status.sessions} MCP protocol ${status.sessions === 1 ? 'session' : 'sessions'} · ${status.activePosts} active HTTP ${status.activePosts === 1 ? 'request' : 'requests'}` : 'An exported report does not verify current execution.'}</span></div>
<div class="metric"><span class="metric-label">Observed active tool requests</span><strong data-metric="active-operations">${status?.operations ? status.operations.activeCount : '—'}</strong><span class="metric-note">${status?.operations?.truncated ? 'Operation tracking is bounded; additional requests may be active.' : 'Requests in progress, separate from background jobs.'}</span></div>
<div class="metric"><span class="metric-label">Retained managed jobs</span><strong data-metric="managed-jobs">${jobs ? jobs.total : '—'}</strong><span class="metric-note">${jobs ? 'Saved job summaries on this relay.' : 'Job status is unavailable.'}</span></div>
</section>
${status?.version || status?.startedAt ? `<div class="runtime-details">${status.version ? `<span>Version ${html(status.version)}${revision}${build?.dirty === true ? ' · local changes' : ''}</span>` : ''}${status.startedAt ? `<span>Started ${time(status.startedAt)}</span>` : ''}</div>` : ''}
<div class="work-columns">
<section class="panel" aria-labelledby="jobs-title"><div class="panel-header"><div><h2 id="jobs-title">Managed jobs</h2><p>${jobs ? `Showing ${visibleJobs.length} of ${jobs.total} retained ${jobs.total === 1 ? 'job' : 'jobs'}` : 'No live job snapshot'}</p></div></div>${visibleJobs.length ? `<ul class="work-list">${visibleJobs.map(job => jobRow(job, now, status?.jobLogsAvailable === true)).join('')}</ul>` : `<p class="empty-state">${jobs ? 'No managed jobs have been recorded.' : 'Job status is unavailable in this snapshot.'}</p>`}<div class="notes"><p>Only the newest retained summaries are shown; older jobs may still be active. Viewing this dashboard does not run, retry or cancel work.</p></div></section>
<section class="panel" aria-labelledby="active-title"><div class="panel-header"><div><h2 id="active-title">Active tool requests</h2><p>${visibleActive.length ? `Showing ${visibleActive.length} observed ${visibleActive.length === 1 ? 'request' : 'requests'}` : 'Live request state'}</p></div></div>${visibleActive.length ? `<ul class="work-list">${visibleActive.map(operation => operationRow(operation, now)).join('')}</ul>` : `<p class="empty-state">${status?.operations ? 'No active tool requests are currently observed.' : 'Live request state is unavailable in this snapshot.'}</p>`}<div class="notes"><p>A tool response can return while its background job continues. Check the job state for its execution outcome.</p></div></section>
</div>
${renderLogViewer()}
<section class="panel" aria-labelledby="recent-title"><div class="panel-header"><div><h2 id="recent-title">Recent tool outcomes</h2><p>${visibleHistory.length} ${visibleHistory.length === 1 ? 'outcome' : 'outcomes'} from the retained audit window</p></div></div>${visibleHistory.length ? `<ul class="work-list">${visibleHistory.map(operation => operationRow(operation, now)).join('')}</ul>` : '<p class="empty-state">No tool outcomes are available in the retained window.</p>'}<div class="notes"><details id="operations-retention" data-preserve-open><summary>Coverage and privacy</summary><p>The list reads at most 256 KiB from each of the current and previous audit files and shows up to 20 recent outcomes. ${recent.truncated || history.length > 20 ? 'Older operations are omitted from this view. ' : ''}An unconfirmed outcome is not evidence that a command failed or is still running.</p><p>Only tool names, request states, timestamps and durations are shown. Arguments, command text, process output and credentials are excluded. Managed job labels are supplied by their callers.</p></details></div></section>`;
}
