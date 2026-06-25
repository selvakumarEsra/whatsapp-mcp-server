---
id: WA-MCP-DOC
title: WhatsApp MCP tool surface & channel notifications
owner: "@selvakumar"
priority: high
version: 1
status: draft-reverse-engineered
---

<!-- id: WA-MCP-DOC -->
# WhatsApp MCP tool surface (reverse-engineered)

**Ticket:** none
**Status:** draft-reverse-engineered
**Scope:** MCP server entrypoint — tool declarations, call handlers, and inbound message → channel notification routing
**Created:** 2026-06-24
**Reverse-engineered from:**
  - `src/index.ts`
  - `src/config.ts` (config shape consumed at startup)
  - `src/attention.ts` (group attention gating used by the inbound handler)

This document covers the externally-observable contract of the WhatsApp MCP
server process: the MCP tools it declares (`reply`, `react`), how it validates
and dispatches calls, and how inbound WhatsApp messages are turned into
`notifications/claude/channel` notifications. The Baileys connection internals,
contact storage, and the HTTP send bridge are covered by sibling specs
([[WA-CONN-DOC]], [[WA-CONTACTS-DOC]], [[WA-HTTP-DOC]]).

Note: this server declares only the `reply` and `react` tools. The
`status`/`unreplied`/`download_attachment`/`edit_message` tools observable in a
Claude Code session come from the plugin wrapper layer, not this codebase.
`[needs review — confirm the plugin wrapper is the intended source of the other tools]`

<!-- id: REQ-WA-MCP-001 -->
## The server MUST declare exactly two tools: `reply` and `react`

`ListToolsRequestSchema` returns a static list of two tools.

`reply` input schema:
- `conversation` (string, required) — the JID of the conversation to reply to
- `text` (string, required) — the message text to send
- `imagePath` (string, optional) — absolute path to an image to attach; must be under the configured send root
- `replyToMessageId` (string, optional) — a cached WhatsApp message id to quote

`react` input schema:
- `conversation` (string, required) — JID of the conversation to react in
- `messageId` (string, required) — the WhatsApp message id to react to
- `emoji` (string, required) — emoji to send; empty string removes the reaction

The server advertises capability `experimental['claude/channel']` and ships
human-facing `instructions` describing the `<channel ...>` envelope and the
`[HH:MM Sender]` content prefix.

implementations:
  - src/index.ts:loadConfig

## Acceptance
<!-- id: REQ-WA-MCP-001.A1 -->
- A `ListTools` request returns precisely two tools named `reply` and `react`, with the required/optional fields above. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-001.A2 -->
- A `CallTool` request for any name other than `reply` or `react` returns an `isError` result with text `Error: unknown tool <name>`. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-MCP-002 -->
## `reply` MUST reject conversations not in the whitelist

Before sending, the handler checks `whitelist.has(conversation)`. The whitelist
is built from `config.conversations`. A non-whitelisted conversation yields an
`isError` result with text `Error: conversation <jid> is not in the whitelist`
and nothing is sent.

implementations:
  - src/whatsapp.ts:WhatsAppClient.sendMessage

## Acceptance
<!-- id: REQ-WA-MCP-002.A1 -->
- A `reply` with a `conversation` absent from `config.conversations` returns `isError` and does not call the WhatsApp send path. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-002.A2 -->
- A `reply` to a whitelisted conversation returns content text `sent` on success. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-MCP-003 -->
## `reply` image attachments MUST stay within the configured send root

When `imagePath` is supplied, the handler resolves it to an absolute path and
requires it to start with `resolve(config.media.sendRoot ?? config.media.baseDir) + sep`.
A path outside that root returns `isError` with text
`Error: image path is outside the allowed send root`. The MIME type is derived
from the file extension (`.jpg/.jpeg → image/jpeg`, `.png`, `.gif`, `.webp`,
`.bmp`), defaulting to `image/jpeg`. The file is read and base64-encoded before
sending.

## Acceptance
<!-- id: REQ-WA-MCP-003.A1 -->
- An `imagePath` resolving outside the send root is rejected with `isError` before any file read of the send. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-003.A2 -->
- An `imagePath` under the send root is base64-encoded with a MIME type derived from its extension (unknown extensions default to `image/jpeg`). `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-MCP-004 -->
## `react` MUST enforce the whitelist and report send vs. remove

The `react` handler rejects non-whitelisted conversations identically to
`reply`. On success it returns content text `removed` when `emoji` is the empty
string, otherwise `sent`.

implementations:
  - src/whatsapp.ts:WhatsAppClient.sendReaction

## Acceptance
<!-- id: REQ-WA-MCP-004.A1 -->
- `react` to a non-whitelisted conversation returns `isError` with the whitelist message and sends nothing. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-004.A2 -->
- `react` with empty `emoji` returns `removed`; with a non-empty emoji returns `sent`. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-MCP-005 -->
## Inbound whitelisted messages MUST be emitted as channel notifications with structured meta

For each inbound `FormattedMessage` whose `jid` is whitelisted, the server emits
a `notifications/claude/channel` notification carrying `content` (the formatted
message text) and a `meta` map. `meta` always includes: `conversation`,
`conversation_label`, `conversation_type` (`group`|`dm`), `sender`,
`sender_jid`, `timestamp` (ISO 8601), `message_id`. It conditionally includes
`media_path` (when media saved), reply fields (`reply_to_message_id`,
`reply_to_preview`, `reply_to_sender`, `reply_to_timestamp`,
`reply_to_media_path`), and reaction fields (`message_kind=reaction`,
`reaction`, `reaction_removed`, `target_message_id`, `target_preview`,
`target_sender`, `target_timestamp`, `target_media_path`). The message is marked
forwarded (`wa.markForwarded`) before the notification is dispatched.

## Acceptance
<!-- id: REQ-WA-MCP-005.A1 -->
- A whitelisted DM text message produces a notification whose `meta.conversation_type` is `dm` and includes all always-present meta fields. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-005.A2 -->
- A reaction message produces `meta.message_kind = reaction` with `target_message_id` and `reaction_removed` set. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-005.A3 -->
- A message from a non-whitelisted `jid` produces no notification (dropped at `whitelist.get`). `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-MCP-006 -->
## Group messages MUST be gated by an attention window before forwarding

For group conversations the inbound handler consults the [[WA-ATTENTION]]
manager. A message is forwarded only when the group is mention-triggered,
references a bot message (reply to or reaction on a `fromMe` message), targets a
previously-forwarded message, or falls within an active attention window. When a
mention/bot-reference opens a fresh window (not a reaction), buffered lookbehind
messages for that group are prepended to the content and marked forwarded.
Messages failing the gate are dropped with a debug log.

implementations:
  - src/attention.ts:AttentionManager.shouldForward
  - src/whatsapp.ts:WhatsAppClient.getLookbehind

## Acceptance
<!-- id: REQ-WA-MCP-006.A1 -->
- A group message with no mention and no active window is dropped (not forwarded). `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-006.A2 -->
- A group message mentioning the bot opens/refreshes the window and is forwarded, prepending any buffered lookbehind on first activation. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-006.A3 -->
- A reply to, or reaction on, a bot (`fromMe`) message is forwarded regardless of window state. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-MCP-007 -->
## The process MUST manage its lifecycle: stdio connect, optional HTTP bridge, scheduled group sync, graceful shutdown

`main()` connects the MCP server over stdio, then connects the WhatsApp client.
If `config.http` is present it starts the HTTP send bridge ([[WA-HTTP-DOC]]). If
`config.database` is present it schedules a recurring group sync every
`groupSyncIntervalHours` (default 24h) via an unref'd timer. `SIGINT`/`SIGTERM`
trigger `shutdown()`, which clears the sync timer, destroys the attention
manager, disconnects WhatsApp, closes the MCP server and contacts DB, then
exits. A startup failure writes to stderr and exits with code 1. A pre-existing
QR-code file (`<logFile>.qrcode.txt`) is deleted on boot.

implementations:
  - src/http-send.ts:startHttpSend
  - src/whatsapp.ts:WhatsAppClient.syncGroups

## Acceptance
<!-- id: REQ-WA-MCP-007.A1 -->
- With `config.http` set, the HTTP send endpoint is started during `main()`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-007.A2 -->
- With `config.database` set, a group sync timer fires on the configured interval (default 24h) and is `unref`'d so it does not keep the process alive. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-MCP-007.A3 -->
- `SIGINT`/`SIGTERM` clears the sync timer, disconnects WhatsApp, and closes the DB before exit. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-MCP-NONGOALS -->
## Non-goals

`[fill in — not derivable from existing code]`

<!-- id: REQ-WA-MCP-OPEN -->
## Open questions

- Are `status`, `unreplied`, `download_attachment`, and `edit_message` meant to be implemented here, or are they intentionally delegated to the plugin wrapper? `[needs review]`
- Is the empty-`text` + image case (caption omitted) intended, or should `text` be required when `imagePath` is present? `[needs review]`
- Should `reply`/`react` surface a distinct error when the WhatsApp socket is disconnected vs. a generic send failure? `[needs review]`

<!-- id: REQ-WA-MCP-NOTES -->
## Notes

### Reverse-engineering notes

- Generated 2026-06-24 from the source files listed in metadata.
- Confidence: high for the tool input schemas and whitelist/send-root guards (extracted verbatim from the handlers); medium for the meta-field set (extracted from the `onMessage` builder); low for non-goals (none documented) and for the relationship to the plugin wrapper's extra tools.
- Watch out for: the channel-notification `meta` map is assembled imperatively in `index.ts:onMessage`; reaction and reply meta keys only appear conditionally, so consumers must treat them as optional.
