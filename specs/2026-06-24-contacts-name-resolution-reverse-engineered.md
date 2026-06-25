---
id: WA-CONTACTS-DOC
title: Contact store, dedup ledger & name resolution
owner: "@selvakumar"
priority: medium
version: 1
status: draft-reverse-engineered
---

<!-- id: WA-CONTACTS-DOC -->
# Contacts store & name resolution (reverse-engineered)

**Ticket:** none
**Status:** draft-reverse-engineered
**Scope:** the SQLite-backed contact/group/dedup store (`ContactsDb`) and the in-memory display-name resolver (`NameResolver`)
**Created:** 2026-06-24
**Reverse-engineered from:**
  - `src/contacts-db.ts`
  - `src/name-resolver.ts`
  - `src/types.d.ts` (the `node:sqlite` ambient declarations used by `ContactsDb`)

This document covers persistent contact/group storage plus the
message-forwarding dedup ledger (`ContactsDb`), and the runtime resolution of a
JID to a human-readable sender name (`NameResolver`). The events that feed these
stores live in [[WA-CONN-DOC]]; the HTTP endpoints that read them live in
[[WA-HTTP-DOC]].

<!-- id: REQ-WA-CONTACTS-001 -->
## The store MUST initialise a WAL SQLite schema with four tables

`ContactsDb` creates the parent directory, opens the database with
`journal_mode = WAL` and `synchronous = NORMAL`, and creates (if absent):
`contacts(jid PK, name, notify, verified_name, last_synced_at)`,
`groups(jid PK, subject NOT NULL, owner, creation, size, last_synced_at)`,
`sync_state(key PK, value NOT NULL)`,
`forwarded_messages(message_id PK, source NOT NULL, sent_at NOT NULL)` with an
index on `sent_at`. All mutating statements are prepared once in the constructor.

implementations:
  - src/contacts-db.ts:ContactsDb

## Acceptance
<!-- id: REQ-WA-CONTACTS-001.A1 -->
- Opening a `ContactsDb` against a non-existent path creates the directory and all four tables. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONTACTS-001.A2 -->
- Re-opening an existing database does not error or drop data (`CREATE TABLE IF NOT EXISTS`). `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONTACTS-002 -->
## Contact and group upserts MUST merge non-null fields and run in a transaction

`upsertContacts` and `upsertGroups` wrap their batch in an explicit
`BEGIN`/`COMMIT`, rolling back on error and re-throwing. On JID conflict, contact
`name`/`notify`/`verified_name` are updated with `COALESCE(excluded, existing)`
(a null incoming value never overwrites a stored one); `last_synced_at` always
advances. Group upserts always overwrite `subject` and COALESCE the rest.
Records missing the primary key (`jid`, or `subject` for groups) are skipped.
Empty batches return 0 without opening a transaction.

implementations:
  - src/contacts-db.ts:ContactsDb.upsertContacts
  - src/contacts-db.ts:ContactsDb.upsertGroups

## Acceptance
<!-- id: REQ-WA-CONTACTS-002.A1 -->
- Upserting a contact with a null `name` over an existing non-null `name` preserves the existing value. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONTACTS-002.A2 -->
- A record with an empty `jid` (or a group with empty `subject`) is skipped and not counted in the written total. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONTACTS-002.A3 -->
- An error mid-batch rolls back the whole transaction and propagates. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONTACTS-003 -->
## The dedup ledger MUST record forwarded message ids idempotently

`markForwarded(messageId, source)` inserts into `forwarded_messages` with
`ON CONFLICT(message_id) DO NOTHING` and returns whether a row was actually
inserted (changes > 0). `wasForwarded(messageId)` returns whether a row exists.
This backs the cross-channel dedup so the same WhatsApp message is not forwarded
twice.

implementations:
  - src/contacts-db.ts:ContactsDb.markForwarded
  - src/contacts-db.ts:ContactsDb.wasForwarded

## Acceptance
<!-- id: REQ-WA-CONTACTS-003.A1 -->
- The first `markForwarded` for an id returns `true`; a repeat for the same id returns `false`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONTACTS-003.A2 -->
- `wasForwarded` returns `true` only after the id has been marked. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONTACTS-004 -->
## A `sync_state` key/value store MUST persist sync metadata

`getMeta(key)`/`setMeta(key, value)` read/write the `sync_state` table with
upsert semantics. Used to persist `last_group_sync_at`. `countContacts()` and
`countGroups()` return table cardinalities; `close()` closes the database.

implementations:
  - src/contacts-db.ts:ContactsDb.getMeta
  - src/contacts-db.ts:ContactsDb.setMeta

## Acceptance
<!-- id: REQ-WA-CONTACTS-004.A1 -->
- `setMeta` followed by `getMeta` on the same key returns the stored value; overwriting updates it. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONTACTS-005 -->
## Name resolution MUST canonicalise JIDs and prefer group-scoped names

`NameResolver.canonicalJid` lowercases, trims, drops the device suffix (`:NN`),
and keeps the `@domain`. `resolve(jid, groupJid?)` for a group first ensures
group participant data is loaded, then resolves in priority order: group
participant name → contact-by-JID → contact-by-phone → group LID→phone bridge.
Contact ingestion accepts the first non-empty of `name`/`notify`/`verifiedName`
and indexes it under the contact's `id`, `lid`, and `phoneNumber`. Config
contacts (`phone → name`) are loaded into the phone index.

implementations:
  - src/name-resolver.ts:NameResolver.resolve
  - src/name-resolver.ts:NameResolver.ingestContacts

## Acceptance
<!-- id: REQ-WA-CONTACTS-005.A1 -->
- Two JIDs differing only by device suffix (`x:1@s` vs `x:2@s`) resolve to the same canonical key. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONTACTS-005.A2 -->
- A participant known only by LID inside a group resolves to a contact name via the LID→phone bridge. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONTACTS-005.A3 -->
- A contact with only a `notify` value (no `name`) is indexed under that `notify` string. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONTACTS-006 -->
## Group metadata and mentions MUST be fetched and cached lazily

`getGroupName` caches group subjects and fetches via `sock.groupMetadata` on a
miss, logging and returning `undefined` on failure. `ensureGroupData` builds
per-group participant name and LID→phone maps once. `resolveMentions` maps each
mention's phone to a resolved name, falling back to the LID→phone-derived phone
when no name is known.

implementations:
  - src/name-resolver.ts:NameResolver.getGroupName
  - src/name-resolver.ts:NameResolver.resolveMentions

## Acceptance
<!-- id: REQ-WA-CONTACTS-006.A1 -->
- A second `getGroupName` for the same group is served from cache without a metadata fetch. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONTACTS-006.A2 -->
- A `groupMetadata` fetch failure is logged and yields `undefined` rather than throwing. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONTACTS-NONGOALS -->
## Non-goals

`[fill in — not derivable from existing code]`

<!-- id: REQ-WA-CONTACTS-OPEN -->
## Open questions

- `forwarded_messages` grows unbounded (only an index on `sent_at`, no pruning). Is a retention/cleanup policy intended? `[needs review]`
- `NameResolver` holds `sock` as `unknown` and casts to `any` to call `groupMetadata`; what is the minimal socket interface it depends on? `[needs review — type erased]`
- Should config-contact names take precedence over WhatsApp-provided names, or vice versa? Current order resolves group/contact-by-jid before config phone names. `[needs review]`

<!-- id: REQ-WA-CONTACTS-NOTES -->
## Notes

### Reverse-engineering notes

- Generated 2026-06-24 from the source files listed in metadata.
- Confidence: high for the SQL schema and upsert/dedup semantics (extracted verbatim from the DDL and prepared statements); high for the JID canonicalisation rule; medium for the resolution priority order (read from the `||` chain in `resolve`); low for non-goals.
- Watch out for: `ContactsDb` depends on the built-in `node:sqlite` module (Node ≥ 20) via local ambient types in `src/types.d.ts`, not a third-party driver — `changes` may be `bigint` and is normalised to `number`.
