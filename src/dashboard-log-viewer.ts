import type { DashboardLogPage } from './dashboard-logs.ts';

interface Selection {
  jobId: string;
  label: string;
  cursor: number;
  nextCursor: number;
  hasMore: boolean;
}

const MAX_PAGE_BYTES = 12 * 1024;
let selected: Selection | undefined;
let pending: AbortController | undefined;
let requestNumber = 0;

function elements() {
  const viewer = document.getElementById('job-log-viewer');
  const title = document.getElementById('job-log-title');
  const summary = document.getElementById('job-log-summary');
  const status = document.getElementById('job-log-status');
  const output = document.getElementById('job-log-output');
  return viewer && title && summary && status && output ? { viewer, title, summary, status, output } : undefined;
}

function setBusy(busy: boolean): void {
  const nodes = elements();
  if (!nodes) return;
  nodes.viewer.setAttribute('aria-busy', String(busy));
  for (const button of nodes.viewer.querySelectorAll<HTMLButtonElement>('button[data-job-log-action]')) {
    const action = button.dataset.jobLogAction;
    button.disabled = action !== 'close' && (busy || !selected || action === 'start' && selected.cursor === 0 || action === 'next' && !selected.hasMore);
  }
}

function responseError(status: number): string {
  if (status === 401) return 'Dashboard sign-in expired. Open it again with dc-relayctl dashboard.';
  if (status === 404) return 'This job log is no longer retained on this relay.';
  if (status === 400) return 'This saved-log cursor is unavailable. Use Start to read from the beginning.';
  if (status === 503) return 'Saved job logs are unavailable on this relay.';
  return 'The saved log page could not be read. You can try Refresh page.';
}

function isLogPage(value: unknown, jobId: string, cursor: number): value is DashboardLogPage {
  if (value === null || typeof value !== 'object') return false;
  const page = value as Partial<DashboardLogPage>;
  return page.job?.jobId === jobId && typeof page.job.label === 'string' && typeof page.job.state === 'string'
    && page.cursor === cursor && typeof page.text === 'string' && new TextEncoder().encode(page.text).byteLength <= MAX_PAGE_BYTES
    && typeof page.nextCursor === 'number' && Number.isSafeInteger(page.nextCursor)
    && page.nextCursor === cursor + new TextEncoder().encode(page.text).byteLength && typeof page.hasMore === 'boolean'
    && typeof page.log?.bytes === 'number' && Number.isSafeInteger(page.log.bytes) && page.log.bytes >= page.nextCursor
    && typeof page.log.limited === 'boolean' && typeof page.log.hasGaps === 'boolean' && typeof page.log.collectionStopped === 'boolean';
}

async function readPage(cursor: number): Promise<void> {
  const nodes = elements();
  if (!selected || !nodes) return;
  const jobId = selected.jobId;
  const currentRequest = ++requestNumber;
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  setBusy(true);
  nodes.status.textContent = 'Reading saved log…';
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const query = new URLSearchParams({ jobId, cursor: String(cursor) });
    const response = await fetch(`/job-log?${query}`, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(responseError(response.status));
    const page: unknown = await response.json();
    if (!isLogPage(page, jobId, cursor)) throw new Error('The saved log response was invalid. No new output was displayed.');
    if (currentRequest !== requestNumber || selected?.jobId !== jobId) return;
    selected = { jobId, label: page.job.label, cursor: page.cursor, nextCursor: page.nextCursor, hasMore: page.hasMore };
    nodes.title.textContent = `Saved log · ${page.job.label}`;
    nodes.output.textContent = page.text;
    nodes.output.scrollTop = 0;
    nodes.summary.textContent = `Bytes ${page.cursor}–${page.nextCursor} of ${page.log.bytes} saved · ${page.job.state.replaceAll('_', ' ')}`;
    const notes = [page.text ? 'This page replaces the previous page.' : 'No saved output at this cursor.'];
    if (!page.hasMore) notes.push('No more saved output in this snapshot. Refresh page to check again.');
    if (page.log.hasGaps) notes.push('Saved output contains collection gaps.');
    if (page.log.limited) notes.push('Saved output reached its retention limit.');
    if (page.log.collectionStopped) notes.push('Log collection has stopped.');
    nodes.status.textContent = notes.join(' ');
  } catch (error) {
    if (currentRequest !== requestNumber) return;
    nodes.status.textContent = controller.signal.aborted
      ? 'The log read timed out. The displayed page was not updated.'
      : `${error instanceof Error ? error.message : 'The log read failed.'} The displayed page was not updated.`;
  } finally {
    clearTimeout(timeout);
    if (currentRequest === requestNumber) {
      pending = undefined;
      setBusy(false);
    }
  }
}

function openLog(button: HTMLButtonElement): void {
  const nodes = elements();
  const jobId = button.dataset.jobLogId;
  if (!nodes || !jobId) return;
  selected = { jobId, label: button.dataset.jobLabel ?? 'Job', cursor: 0, nextCursor: 0, hasMore: false };
  nodes.viewer.hidden = false;
  nodes.title.textContent = `Saved log · ${selected.label}`;
  nodes.summary.textContent = '';
  nodes.output.textContent = '';
  nodes.viewer.scrollIntoView({ block: 'start' });
  nodes.title.focus({ preventScroll: true });
  void readPage(0);
}

function closeLog(): void {
  const nodes = elements();
  const jobId = selected?.jobId;
  requestNumber++;
  pending?.abort();
  pending = undefined;
  selected = undefined;
  if (!nodes) return;
  nodes.output.textContent = '';
  nodes.summary.textContent = '';
  nodes.status.textContent = '';
  nodes.viewer.hidden = true;
  nodes.viewer.removeAttribute('aria-busy');
  if (jobId) document.querySelector<HTMLButtonElement>(`button[data-job-log-id="${CSS.escape(jobId)}"]`)?.focus();
}

document.addEventListener('click', event => {
  if (!(event.target instanceof Element)) return;
  const openButton = event.target.closest<HTMLButtonElement>('button[data-job-log-id]');
  if (openButton && !openButton.disabled) { openLog(openButton); return; }
  const button = event.target.closest<HTMLButtonElement>('button[data-job-log-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.jobLogAction;
  if (action === 'close') { closeLog(); return; }
  if (!selected) return;
  if (action === 'start') void readPage(0);
  if (action === 'refresh') void readPage(selected.cursor);
  if (action === 'next' && selected.hasMore) void readPage(selected.nextCursor);
});
