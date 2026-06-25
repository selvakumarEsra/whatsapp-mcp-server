---
id: WA-MSGAPI-DOC
title: Messaging API — send & read over the loopback bridge
owner: "@selvakumar"
priority: high
version: 1
status: draft
---

<!-- id: WA-MSGAPI-DOC -->
# Messaging API: send & read

This document specifies an HTTP API to **send** a message to an individual or a
group and to **read** inbound messages, served over the existing loopback,
bearer-token HTTP bridge ([[WA-HTTP-DOC]]). Sending reuses
`WhatsAppClient.sendMessage`; reading is backed by a new persisted inbound-message
store in the contacts DB ([[WA-CONTACTS-DOC]]). A target may be addressed by JID,
phone number, or group name. Device pairing and configuration remain a
CLI/startup concern and are deliberately NOT exposed by this API.

Privacy note: REQ-WA-MSGAPI-001 introduces on-disk persistence of message
**bodies** — a shift from today's store, which holds only contact names and
dedup ids. To bound that exposure, persisted bodies have a **configurable
retention window** (`database.messageRetentionHours`, default 168 h / 7 days)
after which they are pruned — see REQ-WA-MSGAPI-001.

<!-- id: REQ-WA-MSGAPI-001 -->
## Inbound whitelisted messages MUST be persisted to a queryable, append-only store

Every inbound message that passes the whitelist gate ([[REQ-WA-CONN-002]]) is
persisted when it is emitted to the channel. Each stored record exposes:
`message_id`, `conversation` (JID), `conversation_label`, `sender_jid`,
`sender_name`, `content`, `timestamp`, `is_group`, and a **monotonic cursor
sequence** assigned in arrival order (strictly increasing, gaps tolerated).
Persistence requires the contacts DB; when no DB is configured, inbound
persistence is a no-op and the read API is disabled. Writes are idempotent per
`(conversation, message_id)`. Persisted records carry a retention window —
`database.messageRetentionHours` (default 168 h / 7 days) — after which they are
pruned; pruning reuses the existing scheduled sync tick ([[REQ-WA-MCP-007]]) and
also runs opportunistically on insert.

implementations:
  - src/contacts-db.ts:ContactsDb.insertMessage
  - src/contacts-db.ts:ContactsDb.pruneMessages
  - src/whatsapp.ts:WhatsAppClient.processMessage
  - src/config.ts:DatabaseConfig

## Acceptance
<!-- id: REQ-WA-MSGAPI-001.A1 -->
- A whitelisted inbound message is retrievable afterward with its `message_id`, `conversation`, `sender_jid`, `sender_name`, `content`, and `timestamp` intact.
<!-- id: REQ-WA-MSGAPI-001.A2 -->
- Each persisted record is assigned a cursor strictly greater than every earlier-arrived record's cursor.
<!-- id: REQ-WA-MSGAPI-001.A3 -->
- Persisting the same `(conversation, message_id)` twice creates exactly one record (idempotent).
<!-- id: REQ-WA-MSGAPI-001.A4 -->
- With no contacts DB configured, inbound persistence performs no write and emits no error.
<!-- id: REQ-WA-MSGAPI-001.A5 -->
- Persisted records older than the retention window (`database.messageRetentionHours`, default 168 h / 7 days) are pruned, on the scheduled sync tick and opportunistically on insert.
<!-- id: REQ-WA-MSGAPI-001.A6 -->
- The retention window is configurable; setting `database.messageRetentionHours` to a smaller value shortens how long message bodies persist on disk. A missing/unset value applies the 168 h default.

<!-- id: REQ-WA-MSGAPI-002 -->
## `GET /messages` MUST return persisted messages by cursor, optionally filtered by conversation

The read endpoint serves both polling for new messages (by cursor) and fetching a
conversation's recent messages. It accepts query params: `after` (cursor
sequence, exclusive; optional), `conversation` (JID, phone number, or group name;
optional — resolved per [[REQ-WA-MSGAPI-004]]), and `limit` (optional; default
100, hard maximum 500). A successful response is
`200 { messages: MessageRecord[], nextCursor: number }`, where `messages` are
ordered by ascending cursor and `nextCursor` is the largest returned cursor (or
the supplied `after` when empty). The endpoint requires the bearer token
([[REQ-WA-HTTP-001]]); with no contacts DB it returns
`404 { error: "database not configured" }`; a non-numeric `after`/`limit` returns
`400`.

implementations:
  - src/http-send.ts:startHttpSend
  - src/contacts-db.ts:ContactsDb.getMessages

## Acceptance
<!-- id: REQ-WA-MSGAPI-002.A1 -->
- `GET /messages?after=N` returns only records whose cursor is greater than `N`, in ascending cursor order.
<!-- id: REQ-WA-MSGAPI-002.A2 -->
- `nextCursor` equals the largest cursor in `messages`; calling again with `after=nextCursor` returns no overlapping record.
<!-- id: REQ-WA-MSGAPI-002.A3 -->
- `GET /messages?conversation=<target>` returns only that resolved conversation's messages.
<!-- id: REQ-WA-MSGAPI-002.A4 -->
- `limit` caps the result count; the default is 100 and values above 500 are clamped to 500.
<!-- id: REQ-WA-MSGAPI-002.A5 -->
- A request without a valid bearer token returns `401` (inherited from [[REQ-WA-HTTP-001]]).
<!-- id: REQ-WA-MSGAPI-002.A6 -->
- Only whitelisted conversations' messages are ever returned (non-whitelisted messages were never persisted).

<!-- id: REQ-WA-MSGAPI-003 -->
## `POST /send` MUST accept a JID, phone number, or group name as the target

The send endpoint extends today's `POST /send` ([[REQ-WA-HTTP-002]]). The target
MAY be supplied as `conversation` (existing field, a JID) or as a new `to` field
accepting a JID, a phone number, or a group subject. The target is resolved to a
single JID per [[REQ-WA-MSGAPI-004]]; the resolved JID MUST be whitelisted
(`403` otherwise) before delivery via `WhatsAppClient.sendMessage`. Existing
callers that pass a raw JID in `conversation` are unaffected.

implementations:
  - src/http-send.ts:startHttpSend
  - src/whatsapp.ts:WhatsAppClient.sendMessage

## Acceptance
<!-- id: REQ-WA-MSGAPI-003.A1 -->
- `POST /send` with `to` set to a whitelisted contact's phone number delivers to that contact's JID.
<!-- id: REQ-WA-MSGAPI-003.A2 -->
- `POST /send` with `to` set to a group's subject delivers to that group's JID.
<!-- id: REQ-WA-MSGAPI-003.A3 -->
- `POST /send` with `conversation` set to a raw JID behaves exactly as it does today (backward compatible).
<!-- id: REQ-WA-MSGAPI-003.A4 -->
- A target that resolves to a non-whitelisted JID returns `403` and sends nothing.
<!-- id: REQ-WA-MSGAPI-003.A5 -->
- `text` remains required; the existing `400`/`500` validation and error envelopes are unchanged.

<!-- id: REQ-WA-MSGAPI-004 -->
## Conversation target resolution MUST map JID, phone, or group name to one whitelisted JID and fail safely on ambiguity

Resolution is shared by send and read. Rules: a value containing `@` is treated as
a JID verbatim (canonicalised, device suffix stripped); an all-digits value
(optionally `+`-prefixed) becomes `<digits>@s.whatsapp.net`; any other value is
matched case-insensitively against known group subjects via the contacts DB /
`NameResolver`. A value matching no known target returns `404` (unknown target);
a value matching more than one group returns `409` (ambiguous target) and lists
the candidate JIDs. Resolution itself does not apply the whitelist — the calling
endpoint enforces it.

implementations:
  - src/name-resolver.ts:NameResolver
  - src/contacts-db.ts:ContactsDb

## Acceptance
<!-- id: REQ-WA-MSGAPI-004.A1 -->
- A value containing `@` resolves to itself (canonicalised) with no lookup.
<!-- id: REQ-WA-MSGAPI-004.A2 -->
- A digits-only value (optionally `+`-prefixed) resolves to `<digits>@s.whatsapp.net`.
<!-- id: REQ-WA-MSGAPI-004.A3 -->
- A group subject matching exactly one group resolves to that group's JID.
<!-- id: REQ-WA-MSGAPI-004.A4 -->
- A value matching no known contact or group returns `404`.
<!-- id: REQ-WA-MSGAPI-004.A5 -->
- A subject matching two or more groups returns `409` listing the candidate JIDs. `[needs review — confirm 409 vs. resolving to the most recently active group]`

<!-- id: REQ-WA-MSGAPI-005 -->
## Setup and pairing MUST remain CLI/startup-only; the API MUST NOT pair or mutate the whitelist

The messaging API is loopback-only and bearer-authenticated ([[REQ-WA-HTTP-001]]).
Device pairing (QR / pairing code) and whitelist/config changes are performed via
the CLI/startup flow and the `WHATSAPP_CONFIG` file, never over HTTP. No API route
pairs a device, reveals the pairing code, or adds/removes a whitelisted
conversation.

implementations:
  - src/config.ts:loadConfig
  - src/http-send.ts:startHttpSend

## Acceptance
<!-- id: REQ-WA-MSGAPI-005.A1 -->
- No HTTP route performs device pairing or returns the pairing code.
<!-- id: REQ-WA-MSGAPI-005.A2 -->
- No HTTP route mutates the whitelist / conversations configuration.
<!-- id: REQ-WA-MSGAPI-005.A3 -->
- The API binds `127.0.0.1` only and rejects unauthenticated requests with `401` (inherited from [[REQ-WA-HTTP-001]]).

<!-- id: REQ-WA-MSGAPI-NONGOALS -->
## Non-goals

- WhatsApp full-history backfill — the server runs with `syncFullHistory: false`, so the read API only returns messages received while this server was running and persisting.
- Outbound-message history, read receipts, typing indicators, presence.
- Remote (non-loopback) access — explicitly out of scope this iteration (loopback-only chosen).
- CLI-driven whitelist management — out of scope this iteration (pairing-only chosen). `[needs review — confirm deferring whitelist CLI is acceptable]`

<!-- id: REQ-WA-MSGAPI-OPEN -->
## Open questions

- **Retention:** RESOLVED — time-based, configurable via `database.messageRetentionHours` (default 168 h / 7 days), pruned on the scheduled tick and on insert. A count-based cap (à la `MESSAGE_REFERENCE_MAX`) MAY be added later if disk growth becomes a concern. `[needs review — confirm 7-day default is acceptable for your privacy posture]`
- Should `GET /messages` also accept a `since=<timestamp>` alias for clients that don't track cursors? `[needs review]`
- Group-name ambiguity: return `409` with candidates, or auto-resolve to the most recently active group? `[needs review]`
- Should read records include media paths and reply/reaction metadata, or text content only? `[needs review]`
- Does "read" need to mark messages as consumed (acknowledge), or is cursor advancement entirely client-side? `[needs review]`

<!-- id: REQ-WA-MSGAPI-NOTES -->
## Notes

- Forward-authored 2026-06-24. Builds on [[WA-HTTP-DOC]] (transport/auth) and [[WA-CONTACTS-DOC]] (storage).
- This spec adds endpoints and a table; it does not change the existing `/send` contract for raw-JID callers, nor the loopback/bearer invariants.
- `ContactsDb.insertMessage` / `ContactsDb.getMessages` and the reverse (name/phone → JID) resolution are new symbols; the `implementations:` paths are the intended homes, adjustable before `/ss-implement`.
