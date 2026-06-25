---
id: WA-CONN-DOC
title: WhatsApp client connection, message processing & outbound send
owner: "@selvakumar"
priority: high
version: 1
status: draft-reverse-engineered
---

<!-- id: WA-CONN-DOC -->
# WhatsApp connection & message processing (reverse-engineered)

**Ticket:** none
**Status:** draft-reverse-engineered
**Scope:** the `WhatsAppClient` class — Baileys connection lifecycle, inbound message processing, reference caching, and outbound send/react
**Created:** 2026-06-24
**Reverse-engineered from:**
  - `src/whatsapp.ts`
  - `src/media.ts` (media file persistence used by `downloadAndSaveMedia`)
  - `src/attention.ts` (constant shared with the lookbehind window)

This document covers the `WhatsAppClient` wrapper around
`@whiskeysockets/baileys@7.0.0-rc.9`: how it connects and reconnects, ingests
inbound events, formats messages for the channel, caches message references for
quoting/reactions, and sends outbound messages and reactions. Tool dispatch and
channel-notification shaping live in [[WA-MCP-DOC]]; name resolution and the
SQLite store live in [[WA-CONTACTS-DOC]].

<!-- id: REQ-WA-CONN-001 -->
## The client MUST connect via multi-file auth and reconnect unless logged out

`connect()` loads credentials with `useMultiFileAuthState(authDir)`, fetches the
latest Baileys protocol version, and creates a socket with
`printQRInTerminal: false`, `syncFullHistory: false`,
`markOnlineOnConnect: false`, and browser id `['whatsapp-mcp', 'cli', VERSION]`.
On `connection.update`: a `qr` value invokes `onQR`; `connection === 'close'`
reads the Boom status code and reconnects after 5s unless the code is
`DisconnectReason.loggedOut` (guarded by a `reconnecting` flag); `connection ===
'open'` registers the bot identity, emits `onStatus('connected')`, and triggers
an initial group sync. `creds.update` persists credentials via `saveCreds`.

implementations:
  - src/whatsapp.ts:WhatsAppClient.connect

## Acceptance
<!-- id: REQ-WA-CONN-001.A1 -->
- A connection close with a status code other than `loggedOut` schedules exactly one reconnect after ~5s (re-entrancy guarded by `reconnecting`). `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-001.A2 -->
- A `loggedOut` close does NOT reconnect. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-001.A3 -->
- A `qr` field on `connection.update` invokes the `onQR` callback. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-002 -->
## Inbound `messages.upsert` MUST drop self, broadcast, and non-whitelisted messages

Only `type === 'notify'` batches are processed. Within a batch each message is
skipped when `key.fromMe`, when `remoteJid === 'status@broadcast'`, or when
`remoteJid` is missing. A message whose `remoteJid` is not in the whitelist is
dropped; the first such message per JID is logged at `warn` (with a resolved
sender name or `+<phone>` fallback), subsequent ones at `debug`. Whitelisted
messages are processed and, if a `FormattedMessage` results, passed to
`onMessage`.

## Acceptance
<!-- id: REQ-WA-CONN-002.A1 -->
- Messages with `key.fromMe === true` are never forwarded. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-002.A2 -->
- `status@broadcast` messages are never forwarded. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-002.A3 -->
- The first message from an unknown JID is logged once at `warn`; later ones at `debug`. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-003 -->
## Message content extraction MUST unwrap envelopes and map media to placeholders

`unwrapMessageContent` peels `ephemeralMessage`, `viewOnceMessage(V2/V2Extension)`,
`documentWithCaptionMessage`, and `editedMessage` wrappers. The unwrapped content
maps to text via `conversation` or `extendedTextMessage.text`; media maps to
placeholders: `[Image[: caption]]`, `[Video[: caption]]`, `[Document]`,
`[Voice Message]` (when `audioMessage.ptt`) or `[Audio]`. Messages with no
extractable content return `null` (not forwarded). Each message is prefixed
`[HH:MM Sender]` for DMs or `[HH:MM Sender | Group]` for groups.

implementations:
  - src/whatsapp.ts:WhatsAppClient.processMessage

## Acceptance
<!-- id: REQ-WA-CONN-003.A1 -->
- An image with a caption renders as `[Image: <caption>]`; without a caption as `[Image]`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-003.A2 -->
- A voice note (`ptt === true`) renders as `[Voice Message]`, other audio as `[Audio]`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-003.A3 -->
- A message whose unwrapped content matches none of the known types yields `null` and is not forwarded. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-004 -->
## Mentions MUST be detected for the bot and substituted by display name

`extractMentionIds` reads `contextInfo.mentionedJid` from the first
context-bearing sub-message. `isBotMentioned` compares canonicalised mention
JIDs against the bot's `id` and `lid`. `substituteMentions` rewrites `@<digits>`
tokens to `@<resolved name>` when a name is known, leaving unknown mentions
unchanged. JID canonicalisation lowercases, strips the device suffix (`:NN`), and
preserves the `@domain`.

## Acceptance
<!-- id: REQ-WA-CONN-004.A1 -->
- A message mentioning the bot's JID or LID sets `isMentioned = true`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-004.A2 -->
- `@<phone>` tokens with a known contact are rewritten to `@<name>`; unknown ones are left verbatim. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-005 -->
## Replies and reactions MUST resolve against the reference cache with graceful fallbacks

`extractReplyContext` reads `contextInfo.stanzaId`/`participant`/`quotedMessage`;
`extractReactionContext` reads `reactionMessage` (emoji text, `removed` when
empty, target `key`). Both resolve the target via the message-reference cache;
on a cache hit the cached public reference is used, otherwise a fallback
reference is built (`[Quoted Message]` / `[Unknown Message]` preview, sender
resolved from `participant` when available). Reply headers render
`Replying to <sender> (msg <shortId>): "<preview>"`, collapsing to omit the
preview when the target was itself forwarded to MCP. Reaction content renders
`Reacted <emoji> to <target>` or `Removed reaction from <target>`.

implementations:
  - src/whatsapp.ts:WhatsAppClient.resolveReplyReference
  - src/whatsapp.ts:WhatsAppClient.resolveReactionEvent

## Acceptance
<!-- id: REQ-WA-CONN-005.A1 -->
- A reply quoting a cached message uses the cached preview/sender, not the fallback. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-005.A2 -->
- A reaction with empty emoji text is reported as `removed = true`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-005.A3 -->
- A reply/reaction targeting an uncached message still produces a reference using `[Quoted Message]`/`[Unknown Message]` previews. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-006 -->
## The reference cache MUST be bounded by TTL and size; lookbehind by time

Message references are keyed `<conversation>:<messageId>` and pruned when older
than `MESSAGE_REFERENCE_TTL_MS` (24h) or when the map exceeds
`MESSAGE_REFERENCE_MAX` (2000, evicting oldest first). Previews are truncated to
`REFERENCE_PREVIEW_LIMIT` (120 chars) with an ellipsis. Group lookbehind buffers
retain only messages from the last 3 minutes; `getLookbehind` drains and clears
the buffer for a group, optionally excluding the triggering message id.

implementations:
  - src/whatsapp.ts:WhatsAppClient.pruneMessageReferences
  - src/whatsapp.ts:WhatsAppClient.bufferLookbehind

## Acceptance
<!-- id: REQ-WA-CONN-006.A1 -->
- References older than 24h are evicted on the next cache touch. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-006.A2 -->
- The cache never exceeds 2000 entries; the oldest are evicted first. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-006.A3 -->
- `getLookbehind` returns only sub-3-minute messages and clears the group buffer. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-007 -->
## Outbound send MUST support text, image, and quoted replies; reactions MUST be validated

`sendMessage` throws `Not connected to WhatsApp` when the socket is null. A
`replyToMessageId` requires a cached reference (`requireCachedReference` throws
`Referenced message <id> is no longer available` on miss) whose raw message is
passed as `quoted`. Images are sent as a base64 buffer with `mimetype` (default
`image/jpeg`) and optional caption. Every successful send is recorded as an
outbound reference (`forwardedToMcp = true`). `sendReaction` rejects emojis
containing newlines or longer than 32 chars (`Reaction emoji must be a short
single-line string`) and reacts against the cached target's raw key.

implementations:
  - src/whatsapp.ts:WhatsAppClient.sendMessage
  - src/whatsapp.ts:WhatsAppClient.sendReaction

## Acceptance
<!-- id: REQ-WA-CONN-007.A1 -->
- Sending while disconnected throws `Not connected to WhatsApp`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-007.A2 -->
- A `replyToMessageId` with no cached reference throws `Referenced message <id> is no longer available`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-007.A3 -->
- A reaction emoji with a newline or > 32 chars is rejected before any send. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-008 -->
## Media MUST be downloaded and persisted when media is enabled

When `mediaEnabled`, `downloadAndSaveMedia` downloads image/video/audio/document
payloads via `downloadMediaMessage` and persists them through `saveMedia`, which
lays files out as `<baseDir>/<slug(channelLabel)>/<YYYY-MM-DD>/<HHMMSS>_...`. The
saved relative path is appended to the message content (`Saved to: <path>`) and
surfaced in `mediaSaved`. Download/save failures are logged and yield no saved
media (the message is still forwarded).

implementations:
  - src/whatsapp.ts:WhatsAppClient.downloadAndSaveMedia
  - src/media.ts:saveMedia

## Acceptance
<!-- id: REQ-WA-CONN-008.A1 -->
- With media enabled, a downloadable image is written under `<baseDir>/<slug>/<date>/` and its relative path appended as `Saved to: ...`. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-008.A2 -->
- A media download failure is logged and the text message is still forwarded without a `Saved to:` line. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-009 -->
## Group and contact data MUST be synced/persisted from Baileys events

On `connection.open`, `maybeInitialGroupSync` runs a full
`groupFetchAllParticipating` sync only when the groups table is empty.
`syncGroups` upserts all participating groups and records
`last_group_sync_at`. `contacts.upsert`/`contacts.update`/`chats.upsert`/
`messaging-history.set`/`groups.upsert` events persist contacts and groups
(skipping `@g.us` and `status@broadcast` for contacts), tolerating a missing DB.

implementations:
  - src/whatsapp.ts:WhatsAppClient.syncGroups
  - src/whatsapp.ts:WhatsAppClient.maybeInitialGroupSync

## Acceptance
<!-- id: REQ-WA-CONN-009.A1 -->
- Initial group sync runs only when the groups table is empty; a populated table skips it. `[needs review — no test backs this criterion; please add a regression test]`
<!-- id: REQ-WA-CONN-009.A2 -->
- All event-driven persistence is a no-op when no contacts DB is configured. `[needs review — no test backs this criterion; please add a regression test]`

<!-- id: REQ-WA-CONN-NONGOALS -->
## Non-goals

`[fill in — not derivable from existing code]` — note `syncFullHistory: false` and
`markOnlineOnConnect: false` are deliberate: full history sync and presence
broadcasting appear to be intentionally out of scope. `[needs review — confirm these are non-goals rather than incidental defaults]`

<!-- id: REQ-WA-CONN-OPEN -->
## Open questions

- Is the 5s fixed reconnect backoff intended, or should it be exponential / capped with a retry ceiling? `[needs review]`
- The reference cache is in-memory only; is it acceptable that quoting/reacting fails across a process restart? `[needs review]`
- `processMessage` is typed `msg: any`; what is the authoritative inbound message shape it relies on? `[needs review — type erased at the boundary]`

<!-- id: REQ-WA-CONN-NOTES -->
## Notes

### Reverse-engineering notes

- Generated 2026-06-24 from the source files listed in metadata.
- Confidence: high for connection lifecycle, send/react guards, and cache bounds (extracted from explicit constants and control flow); medium for message-extraction coverage (the placeholder set is whatever `extractContentFromMessage` enumerates); low for non-goals.
- Watch out for: several handlers accept `unknown`/`any` and defensively probe Baileys' nested message shapes — the spec describes observed behaviour against `@whiskeysockets/baileys@7.0.0-rc.9` and may drift if that dependency changes.
