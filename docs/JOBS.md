# Managed jobs

Managed jobs add names, stable handles, independent log readers and saved outcomes
to Desktop Commander's process tools. They are generic local commands. They do
not schedule work, select a website, or depend on an application.

## Use

Submit a command with a caller-generated key:

```json
{
  "label": "Verify a change",
  "requestKey": "workflow-42:verification:1",
  "command": "pnpm check"
}
```

Call `start_relay_job` with that object. The result contains `job.jobId` and
the saved state. A `starting` receipt means the submission is reserved, not that
the command has already started or passed.

Use these tools afterward:

| Tool | Purpose |
| --- | --- |
| `get_relay_job` | Read saved state using exactly one of `jobId` or `requestKey`. |
| `list_relay_jobs` | Read the newest 50 owned jobs and the total retained count. |
| `read_relay_job_log` | Read collected text with an independent byte cursor. |
| `cancel_relay_job` | Explicitly request termination of the owned process. |

A caller supplies any working-directory change in the command, quoting paths for
the chosen shell. The optional `shell` is an absolute executable path; otherwise
Desktop Commander's configured shell is used. Interactive `node:local` sessions
remain available through the existing raw process tools and are not managed jobs.

A second client authenticated as the same principal can retrieve the same job.
The public handle is an opaque job ID, not an operating-system PID. Jobs are
local to the Relay instance that created them.

### Lost responses and submission keys

The private record is written and synchronized before the command is submitted.
Within retained history, submitting the same key and command returns the same
job, including a failed or uncertain job. A different command or shell with that
key returns a conflict. Keys are scoped to an authenticated principal.

If saving the initial receipt fails, the command is not submitted. Relay keeps
that key reserved in memory and attempts to save the rejection, including when
the rename succeeded but the following directory sync failed. Query the original
key before retrying. Storage that cannot save any record cannot preserve a new
reservation across a crash; no command is dispatched from that failed reservation.

After losing a response, query `get_relay_job` with the original `requestKey`.
Never infer that a command did not run from a disconnected request, missing
output, or an expired record. Keys cease deduplicating when their records expire
or are evicted by the documented history limit. This is not a permanent
exactly-once execution guarantee.

### Logs

Start with `cursor: 0`; continue with the returned `nextCursor`. Cursors are
UTF-8 byte positions in the saved collected text. Repeating a read does not
advance another reader. The text occurs once in MCP `content`; paging metadata,
job state and `bytesReturned` are in `structuredContent`.

A page defaults to 8 KiB and is capped at 12 KiB. Reads only access saved logs;
they do not call the process tools. The local operator dashboard may use a
separate in-process `readOperatorLog` callback after its own authentication.
That callback accepts retained job IDs, never paths, and uses the same pager.
It is not a remotely callable tool and does not change MCP principal isolation.

The collector uses non-consuming absolute/tail reads of the pinned upstream.
It revisits the unfinished last line and appends only newly observed text.
Upstream eviction is marked in the log and `job.log.hasGaps`. If an upstream
placeholder makes a blank line ambiguous, that is marked too. Logs represent
the upstream's UTF-8 line view, not byte-exact stdout/stderr streams or an
archive of all output. Trailing newline information is not supplied upstream.

Once a log reaches its byte limit, later text is not retained and
`job.log.limited` remains true. Previously saved byte positions remain stable.
`collectionStopped` means collection ended; it does not by itself mean that
the command succeeded or stopped.

## Observed states

| State | Meaning |
| --- | --- |
| `starting` | A durable receipt exists; submission is in progress. |
| `running` | The most recent valid observation showed an active process. |
| `waiting_for_input` | Upstream's output-based heuristic reports input waiting. |
| `cancelling` | Explicit cancellation is pending. |
| `succeeded` / `failed` | The process's completion framing supplied an exit outcome. |
| `cancelled` | Upstream acknowledged termination and a fresh inventory showed the owned session absent. |
| `rejected` | Relay could not save the receipt, or upstream refused the command before execution. |
| `outcome_unknown` | Submission or observation could not establish the outcome. |
| `tracking_lost` | The owner generation changed, identity disagreed, or tracking was lost. |

Completion is parsed only outside the declared output lines and corroborated
against active-session inventory. Command output that resembles a status line
does not determine the job outcome. Process absence alone is not success.

Canceling an MCP request does not stop the job. Cancellation through the job tool
checks the upstream generation and consistency of the observed process start
interval before calling Desktop Commander's existing termination operation.
Commander 0.3.5 strips its internal structured process facts from MCP results,
so this adapter validates its emitted public framing. Its session runtime is
rounded to seconds. This is a bounded start-time consistency check, not a kernel
process handle. The upstream PID-only termination API retains an
observation-to-termination race. Reparented descendants also remain subject to
upstream's documented process-tree limits. Malformed or missing framing is
uncertain; it is never guessed or used to replay a command.

## Ownership and permissions

Relay owns the receipt, submission key, saved metadata and collected logs.
Desktop Commander owns command checks, execution and process-tree termination.
Commands are forwarded unchanged; no hidden wrapper or alternate executor
bypasses upstream policy.

These native tools inherit existing grants:

| Operation | Required grants |
| --- | --- |
| Start | `start_process`, `read_process_output`, `list_sessions` |
| Read / list / logs | `read_process_output`, `list_sessions` |
| Cancel | `force_terminate`, `read_process_output`, `list_sessions` |

Every native call checks its grants before lookup. MCP reads, lookups, keys and
cancellation are principal-scoped. The local operator's authenticated dashboard
has a separate local-administration boundary.

Private records omit raw commands and working directories. They retain a command
fingerprint, user-supplied label/key, principal ownership and internal execution
tracking. Labels, keys and command output can still contain private information;
they belong in the private runtime directory, not Git or release artifacts.
Summaries omit principal IDs, request keys, PIDs and command text.

## Storage and restart behavior

Defaults under `configDir/jobs`:

- 200 retained records, with the oldest closed records evicted when needed.
- 32 actively tracked jobs. This does not count raw process-tool work or prove
  that an untracked process stopped.
- 1 MiB collected text per job.
- Closed records retained for at most seven days.
- Collection every two seconds, with bounded per-job paging.

The optional `jobs` configuration accepts `directory` (absolute path),
`maxJobs`, `maxActiveJobs`, `maxLogBytes`, `retentionMs`, and
`pollIntervalMs`. Values are validated at startup. A zero polling interval is
available for deterministic tests; ordinary installations should keep polling
enabled. Corrupt records fail closed rather than silently discarding submission
keys. Duplicate retained principal/key pairs also fail closed.

A local process lease exclusively owns the directory before any history scan,
reconciliation, cleanup or submission. Another service cannot open the same
store, even in the same process. The private claim contains an owner token, PID
and host identity; it is not exposed in job summaries. Recovery is allowed only
for a same-host owner whose PID is confirmed absent by the operating system.
An alive or reused PID, unknown permission result, foreign host, malformed claim
or incomplete acquisition guard blocks startup. Lock age never proves an owner
dead. Use a directory local to one host; this is not a distributed-filesystem
lease.

A short-lived acquisition guard serializes creation and stale-owner recovery.
If the acquiring process crashes before removing that guard, startup preserves
it for explicit local reconciliation after establishing that no writer remains.
Graceful shutdown stops admission and collection, waits for all accepted
submission/observation/cancellation callbacks, then releases only its own claim.
It does not terminate jobs merely to release the lease.

Record writes remove temporary files on write, sync and rename failures. After
ownership is established, startup removes only recognized regular temporary
record files and UUID-named logs without a corresponding valid record. Other
files and symlinks are preserved. Cleanup counts and bytes are audited. Pruning
removes saved logs before metadata so interruption leaves a receipt to reconcile;
missing collected text is reported as a log gap, without changing an observed
execution outcome.

Relay/Commander restart does not preserve execution tracking. Unfinished records
become `tracking_lost`; previously observed outcomes and saved text are retained.
The implementation never adopts a persisted PID after restart or reruns a job.
If completion was already observed but output was still being collected, the
outcome is preserved and the interrupted collection is marked.

A separate process owner could later keep jobs observable across Relay updates.
It was not selected for this phase because that adds another service and policy
boundary. The current domain is deliberately independent of MCP Tasks, so a
future transport or owner can reuse the public job contract.

## Verification

Run `pnpm check`. The job tests cover submission conflicts, independent readers,
partial lines, eviction/retention, unknown outcomes, ownership, permissions,
cancellation identity, and output pretending to be wrapper/status text. Storage
tests cover competing live writers, concurrent stale-claim recovery, uncertain
ownership, shutdown with pending callbacks, temporary-file cleanup, interrupted
pruning and a post-publication sync failure without duplicate submission.

`test/jobs-runtime.test.ts` also starts an isolated Relay and the real pinned
Commander handlers with temporary configuration and loopback ports. It checks
one actual execution across client handoff, equal log reads, another principal's
denial, a harmless blocked command, explicit process termination, and saved
outcomes/logs after restarting only that test daemon. Its test fixture omits
browser/PDF preloading and does not use or change the operator's configuration.
