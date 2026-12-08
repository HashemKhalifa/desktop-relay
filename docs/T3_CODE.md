# T3 Code

Optionally, let connected clients work with T3 Code on the same Mac:

| Tool | What it does |
| --- | --- |
| `t3_list_threads` | List a project's threads |
| `t3_read_thread` | Read a thread's status and latest messages |
| `t3_start_thread` | Start a coding agent in a project, optionally in a new worktree |
| `t3_send_message` | Send a follow-up to a thread |

T3 Code must be running and its `t3` command installed. To enable, add its absolute
path (`which t3`) to `~/.config/desktop-relay/config.json`, then run
`bin/dc-relayctl restart` and refresh the app's tools in ChatGPT:

```json
"t3Cmd": ["/Users/<mac-user>/.local/bin/t3"]
```

When rerunning the installer, pass `--t3` to keep it enabled. Every `--tools all`
credential gets these tools once enabled; other credentials need them listed by name.
Started agents run with your account's permissions and use your model allowance.

## Do you need this?

Not strictly. Clients that have `start_process` can already run `t3 thread ...` in a
shell. These tools add three things: the client knows T3 Code is there, messages
arrive exactly as written (a shell expands `$HOME` and backticks inside double quotes),
and a credential can be granted T3 tools without a shell.

T3 Connect also offers an MCP endpoint of its own with OAuth sign-in and many more
tools. Prefer it where your client can connect to it.

## Limits

These follow from the `t3` command:

- A thread waiting on a question or approval (`pendingRequestCount` above 0) must be
  answered in T3 Code. A message sent meanwhile waits behind the question.
- Projects and models cannot be listed, and a running turn cannot be interrupted.
- Only threads on this Mac are reachable.
