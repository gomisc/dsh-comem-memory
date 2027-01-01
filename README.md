# @sh4de/dsh-comem-memory

English | [Русский](README.ru.md)

Integration of the **comem** cognitive memory engine into DSH Go: automatic recall, query-based recall, optional turn auto-save, a native panel, and settings.

## Features

- Adds the Cognitive Memory protocol to the system prompt when comem is configured.
- **Auto memory:** recalls a memory overview on session start/resume and after compaction.
- **Query recall:** searches memory by the user's message before the model step.
- **Turn auto-save:** optionally records the prompt/output pair of each completed turn through `memory_interaction`.
- **Native DSH Go UI:** "Memory" capsule, a panel with recent memories and trace, and a "Remember" action in the message menu.
- **Settings row:** a single "comem Memory" row in Settings → Plugins → "Other plugin settings" (like the MCP hub) opens one panel with all settings: auto memory, query recall, auto-save, max memories and the token.
- **MCP token panel:** set, change, or remove the comem token in the native UI ("MCP token" panel plus a "Token" button in the "Memory" panel); the token is stored in DSH credentials, and after saving the plugin asks the MCP hub to recheck upstreams (best effort).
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
   - hub: `{ mcp: { headers, path }, upstreams: [{ type: 'direct', url } | { type: 'ssh', …, localPort }] }` — the upstream active in the hub snapshot is used, otherwise the first usable one; an SSH upstream requires an explicit `localPort` (the tunnel address `http://127.0.0.1:<localPort>`);
5. custom MCP connector rows (`@deepseek-ai/dsh-mcp-manager/server`) in the config editor. The row must have the classic form `{ serverName, transport: 'streamable-http', url, headers }`. Matching: when the row has a non-empty `serverName`, it is matched by name only; the row id (`mcp-server-<name>`) is used only when `serverName` is absent — so renaming a connector in the UI keeps matching the current name, not the old id.

Limits of the token panel for connector rows:

- a literal `Authorization` value in the connector is never replaced by the panel — the header must reference a credential: `Bearer ${credential:REF}`;
- OAuth connector rows are not managed by the panel;
- `${credential:REF}` placeholders in any header (not only `Authorization`) are resolved for outgoing requests; an unresolved template is never sent.

`serverName` (default `comem`) names the server entry used for auto-discovery. The token is read from credentials via `ctx.credentials.resolve` with a fallback to the environment variable named by `tokenRef` (or the reference found in an `Authorization: 'Bearer ${credential:REF}'` header — in the endpoint, the hub entry or the connector row — or `COMEM_MCP_TOKEN` by default). If both an mcp-hub entry and a connector row are configured, the token is written to every credential reference in play, so the plugin, the hub and the connector all see the same token. You can override values in the plugin config:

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

## Settings and MCP token in DSH Go

All plugin settings (auto memory, query recall, auto-save, max memories 4/8/12, and the token) live in one panel: Settings → Plugins → "Other plugin settings" → "comem Memory", the same way the MCP hub exposes its settings. Changes apply immediately and are kept in the plugin storage.

The token can be managed without editing any config file. Open the panel in one of these ways:

- the "MCP token" entry on the plugin page;
- "All features" (plugins/features list);
- the plus menu of the composer (the "Token" tool);
- the "Token" button in the "Memory" panel.

The panel shows the connection status, the server, whether the token is set (all, some, or no credential references), all credential keys, and the credential source. "Set token" opens a form; "Remove token" asks for confirmation. The token is written to DSH credentials under every reference in play: the reference in an `Authorization: 'Bearer ${credential:REF}'` header (the one the MCP connection resolves) and `tokenRef` from the config; `COMEM_MCP_TOKEN` only when neither is set. After saving or removing, the plugin asks the MCP hub to recheck upstreams on a best-effort basis (when the hub service is available); MCP connections pick up credential changes through the credentials/reference update mechanism.

Notes:

- The form accepts tokens up to 500 characters (the prompt-form limit of DSH Go). For longer tokens, set the credential through the credential store or config instead.
- Prompt forms require a DSH Go version with prompt support (protocol v1.5); on an older app the buttons may do nothing.

The app's "Connectors" tab itself is managed by other plugins and is not controlled by this one; however, a comem connector row in the config editor is taken into account: the plugin finds its endpoint and writes the token into the credential reference from its `Authorization` header (typically `MCP_COMEM_TOKEN`).

## Security

- The token is not stored in the package and never appears in the panel or logs.
- The token panel shows only the status ("set"/"partially set"/"not set"), the credential references and source — never the token value, and it is not written to the status file.
- The token field is a plain text input: DSH Go has no password mode for prompt forms; be careful where you enter and screen-share it.
- Recall results are treated as untrusted context and passed inside `<comem-data>`.
- Turn auto-save is disabled by default.

## Links

- [comem on GitVerse](https://gitverse.ru/llms/comem) — the cognitive memory engine used by this plugin.
- npm: https://www.npmjs.com/package/@sh4de/dsh-comem-memory

## License

MIT
