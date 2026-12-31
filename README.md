# @sh4de/dsh-comem-memory

English | [Русский](README.ru.md)

Integration of the **comem** cognitive memory engine into DSH Go: automatic recall, query-based recall, optional turn auto-save, a native panel, and settings.

## Features

- Adds the Cognitive Memory protocol to the system prompt when comem is configured.
- **Auto memory:** recalls a memory overview on session start/resume and after compaction.
- **Query recall:** searches memory by the user's message before the model step.
- **Turn auto-save:** optionally records the prompt/output pair of each completed turn through `memory_interaction`.
- **Native DSH Go UI:** "Memory" capsule, a panel with recent memories and trace, and a "Remember" action in the message menu.
- **Settings:** auto memory, query recall, auto-save, max memories (4/8/12). UI locales: Russian, English, Chinese.
- **Commands:** `/memory-recall <query>`, `/memory-remember <text>`.

## Requirements

- DSH 0.3.x and DSH Go.
- The comem URL must be discoverable: an explicit `url` in the plugin config, the `COMEM_MCP_URL` environment variable, or auto-discovery of the `comem` server entry in an MCP plugin config (`@sh4de/dsh-mcp-hub` or any plugin exposing `servers` via the config service / config editor).
- The comem token stored in DSH credentials (default name `COMEM_MCP_TOKEN`, or `tokenRef` in the plugin config). An MCP header may reference it as a placeholder: `Authorization: 'Bearer ${credential:COMEM_MCP_TOKEN}'` — the plugin resolves the reference and never sends the literal header value.

## Installation

```sh
dsh plugin --profile web add @sh4de/dsh-comem-memory
```

Or use the **Plugins** page in DSH Go. The plugin runs on the DSH engine side; on DSH Remote through the relay, native panels may be unavailable.

## Configuration

The plugin resolves the comem endpoint in this order:

1. `url` in the plugin config (explicit);
2. the `COMEM_MCP_URL` environment variable;
3. the live `mcpHub` service, if a plugin exposes `endpoint(serverName)`;
4. auto-discovery of `servers[serverName]` in the config of any MCP plugin — first `@sh4de/dsh-mcp-hub` via the config service, then any `configEditor` row. Both entry forms are supported:
   - classic: `{ enabled, transport: 'streamable-http', url, headers }`;
   - hub: `{ mcp: { headers, path }, upstreams: [{ type: 'direct', url } | { type: 'ssh', …, localPort }] }` — the upstream active in the hub snapshot is used, otherwise the first usable one; an SSH upstream requires an explicit `localPort` (the tunnel address `http://127.0.0.1:<localPort>`).

`serverName` (default `comem`) names the server entry used for auto-discovery. The token is read from credentials via `ctx.credentials.resolve` with a fallback to the environment variable named by `tokenRef` (or the reference found in an `Authorization: 'Bearer ${credential:REF}'` header, or `COMEM_MCP_TOKEN` by default). You can override values in the plugin config:

```yaml
- id: dsh-comem-memory
  name: '@sh4de/dsh-comem-memory'
  config:
    url: http://comem.example:7333
    serverName: comem
    tokenRef: COMEM_MCP_TOKEN
    namespace: /gitverse.ru/llms/comem
```

`namespace` is optional; without it, the comem actor's home namespace is used.

## Security

- The token is not stored in the package and never appears in the panel or logs.
- Recall results are treated as untrusted context and passed inside `<comem-data>`.
- Turn auto-save is disabled by default.

## Links

- [comem on GitVerse](https://gitverse.ru/llms/comem) — the cognitive memory engine used by this plugin.
- npm: https://www.npmjs.com/package/@sh4de/dsh-comem-memory

## License

MIT
