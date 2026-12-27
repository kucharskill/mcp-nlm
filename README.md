# mcp-nlm

Use NotebookLM from an MCP client with the upstream tool catalog plus two local
tools for signing in and running the native CLI. This stdio adapter delegates to
[`notebooklm-mcp-cli`](https://github.com/jacob-bd/gemini-notebook-mcp-cli), preserving
upstream tool names, arguments, schemas and results.

With a direct connection, the upstream process runs until the client disconnects.
The adapter answers legacy pings locally and keeps no discovery cache or
command/environment logs.

## Connect an MCP client

Install Node.js 22 or newer. On Windows x64 with Node.js x64 22.18 or newer,
the adapter prefers `uv.exe` on your trusted `PATH`.
If `uvx.exe` is missing, it uses `uv tool run`. If neither is available,
it manages Astral's latest stable uv release,
checks for updates at most once per 24 hours and reuses verified files offline.
Other platforms and older supported Node.js versions require `uvx` on
PATH. Add this server to your client's MCP configuration:

```json
{
  "mcpServers": {
    "notebooklm": {
      "command": "npx",
      "args": ["-y", "--prefer-online", "mcp-nlm@latest"]
    }
  }
}
```

> [!TIP]
> To reduce duplicate and orphaned MCP processes and avoid filling the AI model’s context with unused tool definitions in applications such as Codex and Claude Code, we recommend using [MCP Hub Launcher](https://github.com/kucharskill/MCPHubLauncher) on Windows x64.
>
> It combines lightweight, on-demand tool discovery with [MCPHub](https://github.com/samanhappy/mcphub) for centralized server management, shared connections, on-demand startup, and automatic shutdown of idle stdio servers.

Check the proxy version:

```sh
npx -y --prefer-online mcp-nlm@latest --version
```

A new proxy process resolves the npm latest release. Each new upstream process
resolves `notebooklm-mcp-cli@latest` through uvx. Running processes keep their loaded
code until restarted.

## Sign in and run CLI commands through MCP

- `nlm_login` starts upstream login with its managed browser profile. A browser
  window may open for the user to sign in. Use `{"profile":"work"}` to choose a
  saved profile, or `{"check":true}` to check current login without interactive login.
  New profiles use file storage. After successful login, the tool automatically calls upstream `refresh_auth`
  and reports whether the MCP backend reloaded the credentials.
- `nlm_native_cli` runs any upstream CLI command. Pass arguments as an array, for
  example `{"args":["login","--check"]}`. Omit arguments for help. Optional `cwd`
  selects the command's working directory. Commands retain their normal CLI effects.

Both tools return stdout, stderr and the exit code. They share the MCP backend's
`NOTEBOOKLM_MCP_CLI_PATH` and environment. CLI commands run without a shell and
are stopped if the client disconnects. Canceling `nlm_login` lets it finish and
refresh credentials while suppressing the canceled reply; other CLI calls stop
on cancellation. Output is limited to 1 MiB
per stream while the remaining output is drained.

The default data directory is `<OS temp>/uvx/nlm/data`. Set
`NOTEBOOKLM_MCP_CLI_PATH` in the MCP client's environment to a persistent directory
if you want profiles to survive temporary-file cleanup. If you use a separately
installed `uvx` for terminal login, use the same variable and directory:

```sh
uvx --from notebooklm-mcp-cli@latest nlm login --storage file
```

When an upstream tool returns an explicit authentication error, the adapter tries
`refresh_auth` once and preserves the original operation's result. It never starts
interactive login automatically or retries a business operation. Failed refreshes
and upstream CLI suggestions receive a note directing the agent to `nlm_login`,
after telling the user that a browser may open and require sign-in.

Explicit `nlm_login` calls are coordinated across adapters sharing a data directory,
so overlapping requests for the same profile share one browser login. After login
each adapter refreshes its own backend. The result includes `auth_refreshed` and
the refresh response; a failed refresh is reported as an error without another login.
The coordination record stores only completion time and exit code, never command
output or credentials. `nlm_login(check=true)` only checks login and does not reload
the backend.

NotebookLM access uses an unofficial upstream integration and your Google account.
Google controls account features, quotas and subscription charges. The proxy adds
no API service or per-request fee.

License: [MIT](LICENSE).
