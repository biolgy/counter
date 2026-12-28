---
name: counter-cli-bridge
description: Inspect a local AI CLI, map its verified capabilities with TEMPLATE.example.json, and install or update the adapter from Main.
---

# Connect a CLI from Main

## Inspect the target

Treat the supplied hint as a binary name or path only. Never evaluate it as a shell expression. Resolve the executable and inspect version and help output. Check existing templates and selected models first. Keep the same id on updates. Never expose tokens, paste complete settings files, or include credentials in arguments. Use read-only probes. Avoid billable prompts and changes to existing sessions.

Use `packages/bundle/web-app/src/cli-templates/TEMPLATE.example.json` or the `templateExample` field from the local Counter host's `GET /api/counter/cli-custom/schema`. The host also lists installed mappings at `GET /api/counter/cli-templates`. Use the configured local host only. In a packaged installation without source access, the following minimal example shows the contract. Replace every sample value with verified information.

```json
{
  "schemaVersion": 1, "id": "example-custom-cli", "name": "Example CLI",
  "binary": "example-cli", "versionArgs": ["--version"],
  "protocol": "acp-stdio", "launchArgs": ["acp"], "verified": false,
  "capabilities": {"usageSupported": true, "httpMcp": true, "images": false},
  "discovery": {
    "models": {"mode":"subcommand","args":["catalog","--json"],"format":"json",
      "mapping":{"itemsPath":"payload.engines","id":"slug","label":"display","contextWindow":"limits.context","efforts":"levels","effortId":"key"}},
    "usage": {"mode":"subcommand","args":["account","--json"],"format":"json",
      "mapping":{"mode":"windows","itemsPath":"payload.quotas","group":"pool","label":"period","usedPercent":"consumed","percentScale":"fraction","resetAt":"renewAt"}},
    "commands": {"defaults":[{"name":"help","description":"Show CLI commands"}]}
  },
  "operations": {
    "fork":{"mode":"transcript-replay"}, "rewind":{"mode":"truncate-replay"},
    "compact":{"mode":"prompt-handoff"}, "setModel":{"mode":"route-state"}, "setEffort":{"mode":"route-state"}
  },
  "mcp":{"mode":"acp-capability"}
}
```

## Match the protocol

The CLI retains its own agent loop. Verify session initialization and the wire protocol separately from model discovery. A JSON listing alone cannot establish compatibility. Stop and explain missing driver support for incompatible protocols. Leave `verified` false until the integration has been exercised.

- `acp-stdio` supports ACP over stdio. Set `launchArgs` to the verified invocation. For advertised fork use `acp-native`. For a compatible extension use `rpc-method` with `rpcMethod` and `sessionIdPath`. Model RPCs use the ACP sessionId and modelId fields; ACP v1 servers advertising `configOptions` use `rpcMethod: "session/set_config_option"` for `setModel` and `setEffort`. Use `acp-capability` for HTTP MCP.
- `codex-app-server` requires compatible thread and turn messages. Fork uses `rpc-method`, e.g. `thread/fork` with `sessionIdPath` of `thread.id`. Use `fork-at-turn` only for a non-destructive branch operation accepting threadId and lastTurnId and returning a distinct child. Use `sessionIdParam` and `turnIdParam` to rename the two request fields and `sessionIdPath` to extract the child id. Historical cuts without a verified native turn id require replay. Never point rewind at a destructive rollback. Compact supports a thread RPC. Use `config-override` for compatible MCP configuration.
- `claude-stream-json` requires compatible stream events, result and resume semantics. A `cli-flag` fork uses an argv array such as `["--resume","{{sessionId}}","--fork-session"]` in `argsTemplate`. Set model, effort and MCP flags independently via `flag` (and optionally `mcp.allowedToolsFlag` / `mcp.allowedToolsPattern` if the CLI requires explicit MCP tool allowlisting). Use `slash-command` with a verified `command` for compact.
- Slash commands are template-driven via `discovery.commands`: declare `rpcMethod` (e.g. `skills/list`), `initField` (e.g. `slash_commands`), and/or fallback `defaults` (`[{ name, description }]`) so the composer `/` palette displays the CLI's verified commands without vendor-specific host code.
- If native operations are unverified, keep the replay and handoff modes above. For unavailable MCP set `mcp.mode` to `none` and `httpMcp` to false. Claim image support only for an image-capable driver and server.

## Verify response mapping

Use separate probes for models and quota. Each `args` element is one literal argument. Avoid command strings with pipes or quoting. Prefer structured output.

- Use `subcommand` or `print-command` with `args`, `json-file` with `cacheFile`, or line-delimited JSON-RPC with `mode: "rpc"`, `args`, `rpcMethod`, optional object `params`, and `initialize: false` for servers without an initialize handshake. RPC paths start at the result. Use `pty-slash` with `query` only for a verified interactive command.
- Supported formats include JSON, JSONL, TSV and plain text. For TSV use zero-based column paths such as `"0"` and `"1"`. Plain text without a mapping uses heuristic parsing. Check actual output and disable unreliable probes.
- Paths use dots and array indices. `itemsPath` selects the collection. Item fields are relative to each row. Model ids may use `$key` for dictionaries. For settings files, use `values` for individual model paths or `keysPath` for a model dictionary. Never map secret fields. Use `cacheMapping` and `cacheFile` to enrich live results by id.
- Choose `windows` for lists and keyed periods, `ratio` for a single percentage, or `balance` for amounts. Use `groupsPath` for a dictionary of window collections. Map `usedPercent` or `remainingPercent` with explicit `percentScale`. Under `fraction`, 0.99 used means 1% left. Under `percent`, 1 remaining means 1% left. Map balances using `remaining`, optional `total` and `unit`. Verify zero, grouping and reset times. Missing data is unknown. If unavailable set `usageSupported` false and omit the usage probe.

## Install and report

From Main call `cli_bridge_save` with matching `name`, `command` (the template binary) and `templateJson` (the serialized complete template). Omit `models` to preserve selections on update or discover them on first install. If a selected model disappeared, explain the conflict before replacing selections. Check `saved` and `probedModelCount`. Report tested capabilities and fallbacks separately. Direct the user to **Settings → Models → CLI** to review selected models and refresh quota. A successful discovery check alone does not verify live chat, fork or rewind.
