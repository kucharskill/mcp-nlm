# mcp-nlm

Use NotebookLM from an MCP client with the upstream tool catalog plus two local
tools for signing in and running the native CLI. This stdio adapter delegates to
[`notebooklm-mcp-cli`](https://github.com/jacob-bd/gemini-notebook-mcp-cli), preserving
upstream tool names, arguments, schemas and results.

For shared discovery caching and idle process cleanup, run the adapter behind
[mcpLazyProxy](https://github.com/kucharskill/mcpLazyProxy). When connected directly,
the upstream process stays alive until the client disconnects. The adapter answers
legacy pings locally and keeps no discovery cache or command/environment logs.

## Connect an MCP client

Install Node.js 22 or newer and make `uvx` available on PATH. Add this server to
your client's MCP configuration:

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
> To limit the impact of duplicate and orphaned MCP processes in applications such as Codex, Claude Code, etc., we recommend running this server through [mcpLazyProxy](https://github.com/kucharskill/mcpLazyProxy).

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
  New profiles use file storage. After successful login, call upstream `refresh_auth`
  to reload credentials in an already running MCP backend.
- `nlm_native_cli` runs any upstream CLI command. Pass arguments as an array, for
  example `{"args":["login","--check"]}`. Omit arguments for help. Optional `cwd`
  selects the command's working directory. Commands retain their normal CLI effects.

Both tools return stdout, stderr and the exit code. They share the MCP backend's
`NOTEBOOKLM_MCP_CLI_PATH` and environment. CLI commands run without a shell and
are stopped if canceled or if the client disconnects. Output is limited to 1 MiB
per stream while the remaining output is drained.

The default data directory is `<OS temp>/uvx/nlm/data`. Set
`NOTEBOOKLM_MCP_CLI_PATH` in the MCP client's environment to a persistent directory
if you want profiles to survive temporary-file cleanup. For terminal login, use
the same variable and directory:

```sh
uvx --from notebooklm-mcp-cli@latest nlm login --storage file
```

When an upstream tool returns an explicit authentication error, the adapter tries
`refresh_auth` once. If that refresh, or a client-initiated `refresh_auth`, confirms
expired credentials, the adapter runs `nlm_login` and then reloads credentials once.
The managed browser may open and require user interaction. The MCP request stays
open while recovery runs; the original business operation is never retried.

Concurrent adapters sharing a data directory serialize browser login and reuse
completion for the same profile when their requests overlap. A failed login is
also shared with those callers. Cancellation stops an unneeded owned login;
canceling a waiting process leaves the owner's attempt running. Coordination keeps
only a completion timestamp and exit code under `.mcp-login` in the data directory,
without command output or credentials. Transport errors and unrelated failures do
not trigger interactive login.

NotebookLM access uses an unofficial upstream integration and your Google account.
Google controls account features, quotas and subscription charges. The proxy adds
no API service or per-request fee.

License: [MIT](LICENSE).
