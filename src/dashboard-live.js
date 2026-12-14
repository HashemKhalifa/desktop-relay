const status = document.getElementById('connection-status');
let running = false;

async function refresh() {
  if (running) return;
  running = true;
  try {
    const key = location.hash.slice(1);
    if (key) {
      history.replaceState(null, '', '/');
      const response = await fetch('/session', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('Open again with dc-relayctl dashboard');
    }
    const response = await fetch('/snapshot', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (response.status === 401) throw new Error('Open again with dc-relayctl dashboard');
    if (!response.ok) throw new Error('Disconnected · retrying');
    const snapshot = await response.json();
    if (snapshot.marker !== 'desktop-relay-dashboard') throw new Error('Invalid dashboard response');
    const next = new DOMParser().parseFromString(snapshot.html, 'text/html').querySelector('main');
    if (!next) throw new Error('Invalid dashboard response');
    const expanded = new Set([...document.querySelectorAll('details[data-preserve-open][open]')].map(element => element.id));
    for (const element of next.querySelectorAll('details[data-preserve-open]')) element.open = expanded.has(element.id);
    const logViewer = document.getElementById('job-log-viewer');
    const focusedLogElement = logViewer?.contains(document.activeElement) ? document.activeElement : null;
    const logOutput = logViewer?.querySelector('#job-log-output');
    const logScroll = logOutput ? { top: logOutput.scrollTop, left: logOutput.scrollLeft } : null;
    const selection = window.getSelection();
    const logSelection = selection?.anchorNode && selection.focusNode && logViewer?.contains(selection.anchorNode) && logViewer.contains(selection.focusNode)
      ? { anchorNode: selection.anchorNode, anchorOffset: selection.anchorOffset, focusNode: selection.focusNode, focusOffset: selection.focusOffset } : null;
    if (logViewer) next.querySelector('#job-log-viewer')?.replaceWith(logViewer);
    document.querySelector('main').replaceWith(next);
    if (focusedLogElement?.isConnected) focusedLogElement.focus({ preventScroll: true });
    if (logSelection?.anchorNode.isConnected && logSelection.focusNode.isConnected) {
      selection.setBaseAndExtent(logSelection.anchorNode, logSelection.anchorOffset, logSelection.focusNode, logSelection.focusOffset);
    }
    if (logOutput && logScroll) {
      logOutput.scrollTop = logScroll.top;
      logOutput.scrollLeft = logScroll.left;
    }
    status.textContent = `${snapshot.status.upstream === 'running' ? 'Connected' : 'Upstream ' + snapshot.status.upstream} · ${snapshot.status.sessions} MCP protocol ${snapshot.status.sessions === 1 ? 'session' : 'sessions'}`;
    status.dataset.state = snapshot.status.upstream === 'running' ? 'connected' : 'offline';
  } catch (error) {
    status.textContent = error.name === 'TimeoutError' || error instanceof TypeError ? 'Disconnected · retrying' : error.message;
    status.dataset.state = 'offline';
    const snapshotStatus = document.getElementById('snapshot-status');
    if (snapshotStatus) snapshotStatus.textContent = 'Showing the last received snapshot. Live state could not be refreshed.';
    const message = document.getElementById('loading-message');
    if (message) {
      document.querySelector('main h1').textContent = 'Operations unavailable';
      message.textContent = status.textContent === 'Open again with dc-relayctl dashboard'
        ? 'Dashboard sign-in expired or is missing. Run bin/dc-relayctl dashboard on this device to reconnect. Your history is preserved.'
        : 'Cannot load the relay snapshot. Retrying automatically; current work and usage are unavailable.';
    }
  } finally {
    running = false;
  }
}

void refresh();
function refreshVisible() {
  if (!document.hidden) void refresh();
}

document.addEventListener('visibilitychange', refreshVisible);
window.addEventListener('focus', refreshVisible);
setInterval(refreshVisible, 10000);
