# MCP compatibility

Desktop Relay serves the existing sessionful MCP protocol and the 2026-07-28
protocol on the same authenticated `/mcp` endpoint. A caller chooses its wire
format. Updating the relay does not make an existing client opt into a newer
protocol, and the relay does not retry calls in another protocol after an error.

## Shared behavior

Both paths use the same tool/resource handlers. They share:

- Principal tool grants, the remote deny policy, and credential revocation.
- Native device status, managed jobs, and principal-scoped retained results.
- Explicit file-preview resources; ordinary reads do not create automatic cards.
- Operation identifiers, error/outcome audits, and upstream generation checks.
- One Desktop Commander child. Protocol negotiation does not replace that child.

Host/origin checks, authentication, rate limits, bounded request bodies, upload
deadlines and HTTP concurrency limits run before either protocol path. Modern
requests do not create legacy protocol sessions. The existing session limit and
idle cleanup still apply to legacy sessions; HTTP admission limits apply to both.

## Wire formats

| Caller | Routing and behavior |
| --- | --- |
| Existing MCP client | Uses `initialize`, then its `Mcp-Session-Id`. The v1 SDK transport preserves this sessionful path. |
| 2026-07-28 client | Supplies the protocol version and client capabilities in each request's `_meta`, with matching protocol/method/name HTTP headers. The v2 server handles each request independently. |
| Malformed modern claim | Receives a modern validation error. It is never treated as a legacy request to evade validation. |
| Unknown modern revision | Receives an unsupported-version error. No command is replayed through another path. |

For example, a modern status request uses:

```http
POST /mcp
Authorization: Bearer <credential>
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: get_relay_status
```

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "get_relay_status",
    "arguments": {},
    "_meta": {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {}
    }
  }
}
```

`Mcp-Name` matches the relevant name or URI, including `params.uri` for
`resources/read`. Modern POST requests must not carry a legacy session ID.
Discovery and list/resource responses use `cacheScope: "private"` and zero TTL,
so a shared cache does not mix principals or preserve a stale permission view.

## Sessions and credentials

A legacy session belongs to its authenticated principal and its original
credential. POST and DELETE requests from another principal receive 404 without
closing or using that session. Supplying another principal's session ID never
inherits its grants.

During credential rotation, a new credential for the same principal may use an
existing session while the original credential remains valid. Once the original
credential expires, that session is closed; the caller initializes a new session.
Revoking the principal denies both protocol paths and closes its active modern
exchanges without closing another principal's requests. Credential expiry and
upstream generation changes also invalidate captured request access. Progress is
suppressed once that access is invalid. Modern requests authenticate each time
and do not depend on a legacy session. Closing a protocol request does not prove
that an operating-system command stopped or cancel a durable managed job.

## Work, cancellation and reconnection

Managed jobs remain ordinary tools on both paths. Their IDs and request keys
belong to the job service, not to an MCP session or SDK version. A job submitted
through one protocol can be inspected through the other. The same applies to a
retained-result ID while its original principal, source grants and retention
window remain valid.

Request cancellation is forwarded to the upstream request. It is not proof that
an operating-system command stopped. Use the explicit managed-job cancellation
operation and inspect its observed outcome. A disconnected or failed request is
never automatically replayed. Look up a managed submission's request key before
deciding what to do next.

Saved job reads can work during upstream downtime when its tool inventory and the
caller's required process-tool grants are known. On a cold startup where the
upstream has never supplied an inventory, the relay cannot infer those grants.
Native device status remains available to authorized callers, but saved job tools
are not advertised until the required inventory is available. The relay does not
invent permissions or change a saved job's outcome to conceal that limitation.

This change does not add native MCP Tasks. The capability is not advertised, and
no assumption is made about optional task support in a connected client. The
ordinary job API remains usable independently of such extensions.

## Implementation and verification

- `relay-handlers.ts` owns shared tool/resource dispatch and authorization checks.
- `session.ts` binds those handlers to the sessionful v1 transport.
- `mcp-http.ts` selects the protocol path and binds the same handlers to the v2
  per-request server. It also checks legacy session ownership.
- `daemon.ts` owns the authenticated HTTP boundary and common request limits.

The v1 SDK stays exact-pinned for the existing transport and upstream client. The
new server and Node adapter are separately exact-pinned. Zod 3 is explicitly
pinned as the existing SDK/viewer peer; the v2 server keeps its own Zod 4 dependency.
This prevents installation from silently changing the existing viewer bundle.
Current clients retain their behavior while modern clients can opt in explicitly.

Automated checks exercise both HTTP formats, tool grants, cross-principal session
access, credential rotation/revocation, resource filtering, retained output,
progress/cancellation and malformed requests. The isolated runtime check uses the
real pinned Desktop Commander server to submit a job through the modern path,
inspect it through the legacy path, and recover the same job after a relay restart
without executing it again.

Client acceptance remains a separate rollout check: refresh the connector only
when deploying an approved release, then run the file-viewer/ordinary-read smoke
check in [FILE_VIEWER.md](FILE_VIEWER.md). Local protocol tests do not establish
that a particular ChatGPT connection supports the modern revision or optional
extensions. No connector or production service is changed by these tests.

Primary references:

- [SDK v2 migration](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md)
- [2026-07-28 protocol changes](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/changelog.mdx)
- [MCP Tasks extension](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/extensions/tasks/overview.mdx)
