# Operations dashboard

Open the existing local dashboard with `bin/dc-relayctl dashboard`. Its loopback
listener and local sign-in remain unchanged. The page now shows current work and
recent outcomes before the usage counters.

## What the page means

- **Active tool requests** come from the running Relay's in-memory request tracker.
  They are requests still awaiting a response, not a count of background jobs.
- **Managed jobs** come from a read-only job-service snapshot. The dashboard shows
  labels, job IDs, observed states, timestamps and exit codes. It does not poll
  process output, consume log cursors, or run, retry or cancel work.
- **Recent tool outcomes** come from the retained audit files. Forwarded calls and
  explicit file previews have an `operationId`, shared with their result or
  request error, so simultaneous calls to the same tool remain distinct.
- **Response returned** means the tool returned without `isError`. It does not
  imply a background process finished. Check that process's managed-job state.
- **Outcome unconfirmed** means a confirmed response is unavailable. A cancelled
  request, connection change, missing audit record or old log is not proof that
  the underlying command stopped, failed or can safely be retried.
- **MCP protocol sessions** are connections. They are never presented as machines
  or running jobs.

Optional runtime fields show a configurable device name, installation ID,
version, build revision and start time. A count scoped to `this-relay` reports
that instance only. It is not a count of all machines connected to a client.
The dashboard has no machine-name defaults derived from a person's hostname and
no fixed fleet, website, browser profile or application integration.

## Bounded, read-only views

The active-request tracker retains at most 128 operations. If that limit is
reached, it explicitly marks the view as incomplete. Upstream loss clears its
live observations; records from a previous daemon are never assumed to be active.

Recent-operation collection reads at most 256 KiB from each of the current and
previous audit files, retaining at most 40 summaries and displaying at most 20.
Older, truncated and malformed rows can be missing. Historical rows without an
operation ID can show completed results, but their calls are not paired by tool
name or guessed to still be running.

The job section displays up to 12 of the bounded summaries supplied by the job
service and states the retained total. It is not a complete job-history browser.
Usage totals keep their existing current-plus-previous-file scope.

Refreshing reads metadata only. The page refreshes every ten seconds while
visible and on return to the window. Expanded explanations remain open across
refreshes. When refresh fails, the page labels the previously received snapshot
as stale instead of presenting it as current state.

## Data and rendering

Dashboard runtime data is projected onto an explicit allowlist before returning
it over HTTP. Command text, working directories, tool arguments, output, principal
IDs and credentials are excluded. Job labels are supplied by their callers.
Labels and other text are escaped before HTML rendering. Snapshot JSON and HTML
remain behind the dashboard's local authentication and origin/host checks; the
unauthenticated shell page contains no runtime data.

The changes add no scheduler or execution service. Job ownership stays in the job
service, request execution stays in Relay's existing dispatch path, and the page
only presents their observations.

## Verification

`pnpm check` covers audit correlation, independent readers, bounded retention,
uncertain outcomes, safe summary projection and local HTTP authorization. MCP
integration tests exercise concurrent identical tool calls, errors and request
cancellation. UI verification should use an isolated browser profile and a
scratch dashboard instance, including mobile layout and a failed refresh; never
point test fixtures at an installed configuration or browser session.
