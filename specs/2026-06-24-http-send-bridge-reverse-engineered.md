---
id: WA-HTTP-DOC
title: Loopback HTTP send & admin bridge
owner: "@selvakumar"
priority: medium
version: 1
status: draft-reverse-engineered
---

<!-- id: WA-HTTP-DOC -->
# HTTP send bridge (reverse-engineered)

**Ticket:** none
**Status:** draft-reverse-engineered
**Scope:** the loopback HTTP server (`startHttpSend`) that exposes send and admin endpoints to local processes
**Created:** 2026-06-24
**Reverse-engineered from:**
  - `src/http-send.ts`

This document covers the optional HTTP bridge started when `config.http` is set.
It binds loopback only, authenticates with a per-process bearer token, and
exposes a small set of endpoints for sending messages and inspecting/maintaining
the contact store. The underlying client and store are specified in
[[WA-CONN-DOC]] and [[WA-CONTACTS-DOC]].

<!-- id: REQ-WA-HTTP-001 -->
## The bridge MUST bind loopback and authenticate every request with a bearer token

`startHttpSend` generates a 24-byte random hex token, writes it to `tokenFile`
with mode `0o600` (best-effort `chmod` afterward), and listens on
`127.0.0.1:<port>`. Every request must carry `Authorization: Bearer <token>`;
otherwise the server responds `401 {"error":"unauthorized"}` before any routing.
All responses are JSON. Server-level errors are logged, not surfaced to clients.

implementations:
  - src/http-send.ts:startHttpSend

## Acceptance
<!-- id: REQ-WA-HTTP-001.A1 -->
- A request with a missing or wrong bearer token returns `401` regardless of method/path. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-HTTP-001.A2 -->
- The token file is written with `0o600` permissions. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-HTTP-001.A3 -->
- The listener binds `127.0.0.1` only (not `0.0.0.0`). `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-HTTP-002 -->
## `POST /send` MUST validate input, enforce the whitelist, and deliver

### `POST /send`

- **Purpose:** send a text (optionally with a quoted reply and/or base64 image) to a conversation.
- **Request body:** `{ conversation: string, text: string, replyToMessageId?: string, imageBase64?: string, imageMimeType?: string }`
- **Validation:** invalid JSON → `400 {"error":"invalid json"}`; missing/non-string `conversation` or `text` → `400 {"error":"conversation and text are required strings"}`.
- **Auth/whitelist:** a `conversation` not in the whitelist → `403 {"error":"conversation <jid> is not whitelisted"}`.
- **Response 200:** `{"status":"sent"}` after `client.sendMessage(...)`.
- **Error envelope:** send failure → `500 {"error":"<message>"}`.

## Acceptance
<!-- id: REQ-WA-HTTP-002.A1 -->
- A body missing `text` or `conversation` returns `400` with the required-strings error. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-HTTP-002.A2 -->
- A non-whitelisted `conversation` returns `403` and is not sent. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-HTTP-002.A3 -->
- A valid whitelisted send returns `200 {"status":"sent"}`; a delivery failure returns `500` with the error message. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-HTTP-003 -->
## Group admin endpoints MUST expose listing and sync

### `GET /groups`

- **Purpose:** list participating groups as `{ jid, subject }[]`.
- **Response 200:** `{"groups":[...]}`; failure → `500 {"error":"<message>"}`.

### `POST /sync/groups`

- **Purpose:** force a full group sync into the store.
- **Response 200:** `{"written":<n>}`; failure → `500 {"error":"<message>"}`.

implementations:
  - src/whatsapp.ts:WhatsAppClient.listGroups
  - src/whatsapp.ts:WhatsAppClient.syncGroups

## Acceptance
<!-- id: REQ-WA-HTTP-003.A1 -->
- `GET /groups` returns the participating groups; `POST /sync/groups` returns the count written. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-HTTP-004 -->
## Dedup/stats endpoints MUST 404 when no database is configured

### `GET /db/stats`

- **Purpose:** return `{ contacts, groups }` counts.
- **Response:** `200` with counts, or `404 {"error":"database not configured"}` when no DB.

### `GET /dedup/check?id=<id>`

- **Purpose:** report whether a message id was already forwarded.
- **Validation:** missing `id` → `400 {"error":"id query param required"}`.
- **Response 200:** `{ id, forwarded: boolean }`; no DB → `404`.

### `POST /dedup/mark`

- **Purpose:** mark a message id as forwarded.
- **Request body:** `{ id: string, source: string }`; invalid JSON → `400`; missing/non-string fields → `400 {"error":"id and source are required strings"}`.
- **Response 200:** `{ id, source, inserted: boolean }`; no DB → `404`.

implementations:
  - src/contacts-db.ts:ContactsDb.wasForwarded
  - src/contacts-db.ts:ContactsDb.markForwarded

## Acceptance
<!-- id: REQ-WA-HTTP-004.A1 -->
- All three endpoints return `404 {"error":"database not configured"}` when the contacts DB is absent. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-HTTP-004.A2 -->
- `GET /dedup/check` without `id` returns `400`; with `id` returns `{ id, forwarded }`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-HTTP-004.A3 -->
- `POST /dedup/mark` returns `inserted: true` the first time an id is marked and `false` on a repeat. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-HTTP-005 -->
## Unknown routes MUST return 404

Any authenticated request that matches none of the routes above returns
`404 {"error":"not found"}`.

## Acceptance
<!-- id: REQ-WA-HTTP-005.A1 -->
- An authenticated `GET /nope` (or a `POST` to an unknown path) returns `404 {"error":"not found"}`. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-HTTP-NONGOALS -->
## Non-goals

`[fill in — not derivable from existing code]` — the loopback-only bind suggests
remote access is intentionally out of scope. `[needs review — confirm loopback-only is a deliberate non-goal]`

<!-- id: REQ-WA-HTTP-OPEN -->
## Open questions

- The bearer token is regenerated on every process start and stored in `tokenFile`; is token rotation across restarts expected by clients, or should it be stable? `[needs review]`
- There is no rate limiting or request-size cap on `/send`; is that acceptable given loopback-only binding? `[needs review]`
- Should `/send` reuse the same image send-root validation that the MCP `reply` tool enforces (see [[REQ-WA-MCP-003]])? Currently `/send` accepts pre-encoded `imageBase64` with no path check. `[needs review — possible authorization gap if the bearer token leaks]`

<!-- id: REQ-WA-HTTP-NOTES -->
## Notes

### Reverse-engineering notes

- Generated 2026-06-24 from `src/http-send.ts`.
- Confidence: high — every route, status code, and error envelope was extracted verbatim from the request handler; low only for non-goals (none documented).
- Watch out for: `/send` trusts a caller-supplied `imageBase64`/`imageMimeType` directly, unlike the MCP `reply` tool which validates the on-disk path against the send root — see the open question above.
