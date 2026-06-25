---
id: WA-STARTUP-DOC
title: Startup configuration error handling
owner: "@selvakumar"
priority: medium
version: 1
status: draft
---

<!-- id: WA-STARTUP-DOC -->
# Startup configuration error handling

This document covers how the process behaves when it cannot load its
configuration at startup. Today `loadConfig()` and the dependent top-level
initialization run during module evaluation (`src/index.ts`), *before*
`main()`'s `.catch` handler, so a missing/unset/invalid `WHATSAPP_CONFIG`
escapes as a raw unhandled exception instead of the controlled
`whatsapp-mcp failed to start: …` path. Related: the entrypoint lifecycle
([[REQ-WA-MCP-007]]) and the stdout/MCP invariant ([[WA-MCP-DOC]]).

<!-- id: REQ-WA-STARTUP-001 -->
## Configuration load failures MUST exit via the controlled failure path, not an unhandled exception

When the process cannot obtain a usable configuration at startup — because
`WHATSAPP_CONFIG` is unset, the referenced file is missing or unreadable, or its
contents are not valid JSON — it MUST report a single human-readable line to
**stderr** beginning `whatsapp-mcp failed to start:` and exit with a non-zero
status. It MUST NOT surface a raw unhandled-exception stack trace as the primary
output, and MUST NOT write the failure to **stdout** (reserved for the MCP stdio
transport). The failure handler MUST remain safe when the logger has not yet been
constructed, since configuration can fail before logger initialization.

Scope is limited to obtaining and parsing the config (availability + JSON
validity). Semantic validation of individual fields is a non-goal (below).

implementations:
  - src/index.ts:failStartup
  - src/config.ts:loadConfig

## Acceptance
<!-- id: REQ-WA-STARTUP-001.A1 -->
- With `WHATSAPP_CONFIG` unset, the process writes a line beginning `whatsapp-mcp failed to start:` to stderr, exits non-zero, and prints no raw unhandled-exception stack as its primary output.
<!-- id: REQ-WA-STARTUP-001.A2 -->
- With `WHATSAPP_CONFIG` pointing at a non-existent or unreadable file, the process fails the same controlled way (stderr `whatsapp-mcp failed to start:` line + non-zero exit).
<!-- id: REQ-WA-STARTUP-001.A3 -->
- With a config file whose contents are not valid JSON, the process fails the same controlled way.
<!-- id: REQ-WA-STARTUP-001.A4 -->
- During a failed startup, nothing is written to stdout (stdout is reserved for the MCP stdio transport).
<!-- id: REQ-WA-STARTUP-001.A5 -->
- The failure path does not itself throw when configuration fails before the logger is constructed (logging on the failure path is best-effort).
<!-- id: REQ-WA-STARTUP-001.A6 -->
- A valid, parseable config does not trigger the failure path: `loadConfig` returns the parsed `AppConfig` and startup proceeds.

<!-- id: REQ-WA-STARTUP-NONGOALS -->
## Non-goals

- Semantic/schema validation of config fields (presence and types of `conversations`, `authDir`, `media.baseDir`, `logging.file`, etc.). A malformed-but-valid-JSON config may still fail later; surfacing those as friendly `config invalid: <field>` messages is a deferred follow-up. `[needs review — confirm field validation stays out of scope for this iteration]`

<!-- id: REQ-WA-STARTUP-OPEN -->
## Open questions

- For an expected config error, should the stderr line carry just the reason (concise) or the full stack? Current `main().catch` prints `error.stack ?? error.message`; a concise reason reads better for config errors. `[needs review]`
- Exit code: a single non-zero `1` (matching today's `process.exit(1)`) — confirm no distinct code is wanted for config vs. other startup failures. `[needs review]`

<!-- id: REQ-WA-STARTUP-NOTES -->
## Notes

- Forward-authored. The likely implementation wraps the top-level initialization (config load + dependent construction) in a guarded bootstrap that funnels through the existing `whatsapp-mcp failed to start:` handler, rather than running it during bare module evaluation. The `implementations:` symbols are the intended homes; the implementer may introduce a `bootstrap()` wrapper.
- Reinforces the stdout/MCP invariant: startup errors go to stderr, never stdout.
