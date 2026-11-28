# mcp-nlm

Use NotebookLM from an MCP client without keeping its Python server running all
day. This stdio proxy starts [`notebooklm-mcp-cli`](https://github.com/jacob-bd/gemini-notebook-mcp-cli)
on demand, shares a short-lived discovery cache between client instances, and
stops the upstream process after it becomes idle.

Tool names, arguments, descriptions, schemas and results come from upstream.
Discovery can use a shared cache for ten minutes; active operations are allowed
to finish before the idle timer starts. Authentication recovery refreshes expired
credentials once and reports the outcome without repeating the original operation.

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

Check the proxy version:

```sh
npx -y --prefer-online mcp-nlm@latest --version
```

A new proxy process resolves the npm latest release. Each new upstream process
resolves `notebooklm-mcp-cli@latest` through uvx. Running processes keep their loaded
code until restarted.

## Sign in

Set `NOTEBOOKLM_MCP_CLI_PATH` to the same data directory for both the MCP client
and these login commands. The proxy default is `<OS temp>/uvx/nlm/data`; choose a
persistent directory if you want profiles to survive temporary-file cleanup.

```sh
uvx --from notebooklm-mcp-cli@latest nlm login --storage file
uvx --from notebooklm-mcp-cli@latest nlm login --check
```

The upstream login flow detects an installed browser and uses its managed profile.
After sign-in, ask your MCP client to list notebooks or use the available tools.

## Settings and behavior

- Discovery starts upstream only on a cache miss and selects a one-minute idle
  timeout. Other forwarded requests select thirty minutes. Cache hits and local
  keep-alives leave the idle timer unchanged.
- `MCP_NLM_CACHE_TTL_MS` overrides the ten-minute local discovery lifetime;
  `0` disables caching. Tool results are never cached.
- `NOTEBOOKLM_MCP_CLI_PATH` selects the data and browser-profile directory.
- Process-local upstream jobs do not survive idle shutdown. Reconnect the client
  if an upstream update changes its advertised capabilities.

At proxy startup, the original environment is appended to
`<OS temp>/uvx/nlm/discovery/env-startup.jsonl` for local diagnostics. This file can
contain credentials. Remove it when no longer needed; it is not published.

NotebookLM access uses an unofficial upstream integration and your Google account.
Google controls account features, quotas and subscription charges. The proxy adds
no API service or per-request fee.

See the [technical reference](https://github.com/kucharskill/mcp-nlm/blob/main/docs/technical.md)
for cache keys, protocol behavior, authentication recovery and development checks.

License: [MIT](LICENSE).
