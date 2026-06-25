# Project Constitution

## What this codebase is

A WhatsApp **MCP (Model Context Protocol) channel server** for Claude Code. It
wraps `@whiskeysockets/baileys` to bridge a paired WhatsApp account to an MCP
client: inbound messages from whitelisted conversations are pushed as
`notifications/claude/channel` notifications, and the client can send replies and
emoji reactions back via MCP tools. It runs as a single long-lived Node process
speaking MCP over **stdio**, with an optional loopback HTTP bridge for local
sends and admin. Upstream: WhatsApp (via Baileys WebSocket). State: multi-file
auth creds + an optional `node:sqlite` contacts/dedup store.

**Project type:** `backend-only`

**Backend language:** `typescript`

**Frontend language:** `none`

## Non-negotiable invariants

<!-- Each traces to a guard the code actively enforces; §refs point at the
     reverse-engineered specs under specs/. Append-only — clarify, never delete. -->

- **stdout is reserved for the MCP stdio transport.** Never write to stdout
  (no `console.log`). All logs go through the pino logger to the configured log
  file; deliberate startup-failure messages go to `process.stderr` only. Any
  stray stdout write corrupts the MCP protocol stream.
- **Outbound sends MUST be whitelist-gated.** Every send path (`reply`/`react`
  MCP tools and HTTP `POST /send`) checks the conversation against the whitelist
  before sending. §ref REQ-WA-MCP-002, REQ-WA-MCP-004, REQ-WA-HTTP-002.
- **`reply` image attachments MUST stay under the configured send root.** Resolve
  to absolute and verify the path is within `media.sendRoot ?? media.baseDir`
  before reading. §ref REQ-WA-MCP-003.
- **The HTTP bridge MUST bind `127.0.0.1` only and require the bearer token.**
  Never bind `0.0.0.0`. The per-process token is written to its file with mode
  `0o600`. §ref REQ-WA-HTTP-001.
- **Never forward self, broadcast, or non-whitelisted messages.** Drop
  `key.fromMe`, `status@broadcast`, and any `remoteJid` not in the whitelist
  before processing. §ref REQ-WA-CONN-002.
- **Forwarded messages MUST be deduped.** A message marked in the
  `forwarded_messages` ledger must not be forwarded again (`ON CONFLICT DO
  NOTHING`, idempotent `markForwarded`). §ref REQ-WA-CONTACTS-003.
- **Contact upserts MUST NOT overwrite a stored name with null.** Use
  `COALESCE(excluded, existing)` for `name`/`notify`/`verified_name`. §ref
  REQ-WA-CONTACTS-002.
- **Persisted message bodies MUST be retention-bounded — never stored
  unbounded.** Inbound message content is pruned per
  `database.messageRetentionHours` (default 168 h / 7 days). §ref
  REQ-WA-MSGAPI-001.

## Conventions worth following

- TypeScript `strict` mode, ESM (`"type": "module"`), Node ≥ 20 — the code relies
  on built-in `node:sqlite` and `webcrypto`, so do not add a third-party SQLite
  or crypto driver.
- Baileys message shapes are probed defensively (`unknown`/`any` at the
  boundary). Treat a `@whiskeysockets/baileys` version bump as potentially
  breaking and re-verify message extraction against it.
- Config is injected via the `WHATSAPP_CONFIG` env var pointing at a JSON file;
  there is no hard-coded config. Secrets/auth live under gitignored `config/`.
- Spec-first for feature/bug work (see the SpecShip block below). Link code to
  spec sections via the spec `implementations:` block or `specship_link_assert`.

## How to verify work is done

<!-- There is currently NO test suite and NO linter configured. The only
     mechanical gate is the TypeScript compiler. Adding tests is an open item —
     every spec acceptance criterion is currently flagged [needs review — no test]. -->

- `npm run build` (`tsc`) compiles clean under `strict`.
- New or changed behaviour in `src/` has a corresponding spec in `specs/`.
- `specship sync` reports the specs index cleanly (no `spec_missing_id` /
  `spec_stranded_id` / `spec_bad_frontmatter`).

## Where things live

- `src/index.ts` — MCP server entrypoint: tool declarations (`reply`, `react`), call handlers, inbound→channel routing, process lifecycle.
- `src/whatsapp.ts` — `WhatsAppClient`: Baileys connect/reconnect, message processing, reference cache, send/react, group sync.
- `src/contacts-db.ts` — `node:sqlite` store: contacts, groups, sync_state, forwarded_messages (dedup ledger).
- `src/name-resolver.ts` — JID→display-name resolution, group participant + LID→phone bridging.
- `src/http-send.ts` — loopback HTTP bridge (`/send`, `/groups`, `/sync/groups`, `/db/stats`, `/dedup/*`).
- `src/attention.ts` — per-group attention windows (3-min) gating group-message forwarding.
- `src/media.ts` — inbound media persistence (`<baseDir>/<slug>/<date>/...`).
- `src/config.ts` — config loader + `AppConfig` shape.
- `specs/` — reverse-engineered specs (status `draft-reverse-engineered`); see `/ss-implement`, `/spec-author`.
- `config/`, `logs/`, `media/` — gitignored runtime dirs.

## Domain glossary

- **MCP** — Model Context Protocol; this server is an MCP channel exposing `reply`/`react` tools and emitting `notifications/claude/channel`.
- **Baileys** — `@whiskeysockets/baileys`, the unofficial WhatsApp Web library this wraps.
- **JID** — WhatsApp address (e.g. `<phone>@s.whatsapp.net`, `<id>@g.us` for groups). Canonicalised by lowercasing and stripping the `:NN` device suffix.
- **LID** — WhatsApp's privacy-preserving linked id for a participant; bridged to a phone via group metadata.
- **Whitelist / conversation** — the allowed set from `config.conversations`; each entry has a `type` (`dm`|`group`) and a human `label`.
- **Attention window** — a 3-minute per-group window (opened by a mention or bot reference) during which non-mention group messages are forwarded.
- **Lookbehind** — recent (<3 min) group messages buffered so they can be prepended when an attention window first opens.
- **Send root** — `media.sendRoot ?? media.baseDir`; the only directory `reply` may attach images from.
- **Dedup ledger** — the `forwarded_messages` table; prevents the same message id being forwarded twice across channels.

<!-- SPECSHIP_SDD_START -->
## Spec-driven development (SpecShip)

For feature or bug work in this repo, FIRST invoke SpecShip's **spec-author**
to author the spec under `specs/` — before any brainstorming or planning skill.
Spec-driven development is canonical here: the spec is the contract, and the
implementation follows from it (`/ss-implement`). This rule intentionally takes
precedence over a skill's own "use me first" guidance.
<!-- SPECSHIP_SDD_END -->
