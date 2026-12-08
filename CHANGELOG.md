# Changelog

## 0.2.0 — draft

Changes since [v0.1.0](https://github.com/HashemKhalifa/desktop-relay/releases/tag/v0.1.0):

- Add an on-demand file viewer with syntax highlighting, line navigation,
  range search, wrapping, copy, download, and refresh. Preview text travels in
  component metadata. Explicit `preview_relay_file` calls create cards; ordinary
  model-facing `read_file` calls return text without opening or restoring a viewer.
- Remove automatic upstream widgets from config reads, directory listings, writes,
  and edits too. Stop old widgets' background calls before they reach Desktop
  Commander; normal model calls and explicit relay previews remain available.
- Add the Desktop Relay icon to the viewer, local dashboard, and MCP server metadata.
  Display of the connector icon in client menus depends on the host.
- Separate model dispatches and preview reads in the dashboard. Missing dashboard
  authentication shows unavailable data instead of misleading zero counts; active
  refreshes renew its cookie.
- Use frozen pnpm installs, a checked-in browser bundle, automated dependency-update
  pull requests, and a macOS/Linux CI matrix. Dependency updates are not auto-merged.
- Document setup, recovery, release verification, and session-count interpretation.
- Prepare public source distribution: generic setup examples, a security reporting
  guide, license metadata, and exclusions for local credentials and keys.
- Add opt-in [T3 Code tools](docs/T3_CODE.md) to list, read, start, and message its
  coding-agent threads through the local `t3` command.
- Fix the watchdog, which could not find `node` under launchd and so checked nothing.
  It now works without a health token and restarts the tunnel on Cloudflare's 530.
- Align the MCP SDK manifest with its 1.31.0 lockfile and run pnpm setup after
  checkout so the CI matrix can install the pinned dependencies.
- Update runtime verification to read the explicit relay viewer resource and
  compare retained output with the known Unicode fixture after legacy previews
  were disabled.

Existing credentials and tunnel configuration remain valid. Restart to load the
update, refresh the client's tool definitions, and check an ordinary read and an
explicit preview in a fresh chat. Restarting clears protocol sessions,
process-output tracking, and retained results.

## 0.1.0 — 2026-09-27

Initial release: authenticated Cloudflare/SSH relay, one shared Desktop Commander
child, per-principal grants, credential rotation and revocation, idle-session
cleanup, configurable rate limits, retained-result paging, local usage dashboard,
and macOS LaunchAgents.

[Release notes and source](https://github.com/HashemKhalifa/desktop-relay/releases/tag/v0.1.0).
