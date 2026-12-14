# Device identity and status

Each Relay installation reports one stable, private installation ID and a configurable
name. It does not discover peers, store a fleet, or know which other connectors a
client such as ChatGPT is using.

## Configure a name

Add an optional `deviceName` to the existing local Relay configuration:

```json
{
  "deviceName": "Build station"
}
```

This is a fragment to add to your configuration, not a replacement configuration.
Names are trimmed, limited to 80 Unicode characters, and cannot contain control
characters. An omitted name defaults to `Desktop Relay`. Relay does not derive the
name or ID from an operating-system hostname, username, serial number, or account.

The name is shown in MCP server metadata, authenticated status, and local dashboard
status. Choose a name you are comfortable sharing with authorized clients. Changing
the name takes effect at the next daemon start and does not change the device ID.

## Stable installation IDs

On its first start, Relay creates `device.json` in `configDir` with permissions `0600`.
The file contains a schema version and a random UUID. Keep it outside source control
and retain it when updating or restarting the same installation. Concurrent starts
using the same directory converge on one complete record; a malformed or loosely
permissioned record stops startup instead of silently assigning a new identity.

Different configuration directories receive different IDs. Two connections to the
same installation report the same ID. IDs identify Relay installations, not physical
hardware: multiple independent installations on one computer can have different IDs.
If you clone an installation's configuration to a different device, stop the clone
and remove only its copied `device.json` before starting it. The clone then receives
a new identity. No credentials or other configuration need to be removed.

## Read status

The ordinary MCP tool `get_relay_status` takes no arguments. A principal using
`tools: "all"` receives it; an explicit tool allowlist must include
`get_relay_status`. Its response contains:

| Field | Meaning |
| --- | --- |
| `device.deviceId` | Stable installation UUID |
| `device.displayName` | Configured name or neutral default |
| `scope` | Always `this-relay` |
| `reportedDeviceCount` | Always `1`: this response describes one installation |
| `version` | Package version loaded when the daemon started |
| `build.revision` | Git commit captured at startup, or `null` when unavailable |
| `build.dirty` | Whether tracked files differed at startup, or `null` when unavailable |
| `startedAt` | Daemon start time in UTC |
| `upstream` | Current Desktop Commander connection state |
| `generation` | Current upstream generation |
| `sessions` | MCP protocol session count; this is not a machine or job count |
| `activePosts` | Active HTTP requests; this is not a running-job count |
| `pid` | Relay daemon process ID |
| `capabilities.tools` | Sorted tool names available to this caller |

Status is computed locally and does not dispatch a command to Desktop Commander.
Authorized status callers can establish a session while the upstream is unavailable.
Ordinary upstream tools still need a working upstream. Revoked credentials and tool
grants retain their existing effect; the status tool does not expose credentials,
file paths, environment values, other principals, or process output.

The local control command `bin/dc-relayctl status` and authenticated dashboard snapshot
include the same safe installation metadata. Local capability information describes
the ordinary full-grant tool inventory without shared-history permission. Existing
`/healthz` responses keep their original minimal payload; installation details are
not added to that endpoint.

Build information is a startup observation, not a live `git status` of a checkout
that may later change. It ignores untracked files. An exported source tree or missing
Git produces explicit `null` values; Relay does not invent a revision.

## Identify the source of managed jobs

Authorized managed-job responses include `device` in their structured result, with
only the installation ID and configured display name. Pair that ID with `jobId`
when handing work between connections. The originating Relay still owns the job;
a different installation cannot resolve or migrate it by its label.

This provenance is part of the job response. Reading the full runtime status and
capability inventory still requires the `get_relay_status` grant. Collected log text
is unchanged and appears only once; device metadata never becomes log content.

## Count the installations a client is actually contacting

A client can request status through each configured connection and deduplicate the
fresh successful replies by `device.deviceId`:

```ts
const devices = new Map(
  replies.map(reply => [reply.device.deviceId, reply.device]),
);
const contactedDeviceCount = devices.size;
```

The resulting count covers those replies only. A second connection or multiple MCP
sessions for the same ID do not add another device. Display names can repeat and must
not be used as identifiers. A cached reply does not prove that a machine is still
online; a failed connection remains unavailable or unknown. Neither `sessions` nor
`reportedDeviceCount` reveals the client's global connector inventory.

Runtime IDs, local names and connection details belong in local configuration and
responses. Documentation and distributed source need no personal machine list.
