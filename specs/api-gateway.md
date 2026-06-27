---
id: WA-GATEWAY-DOC
title: Public API gateway
owner: "@selvakumar"
priority: high
version: 1
status: draft
---

<!-- id: WA-GATEWAY-DOC -->
# Public API gateway

A standalone, internet-facing gateway that lets an external application call a
**safe subset** of the WhatsApp HTTP API (`[[WA-HTTP-DOC]]`, `[[WA-MSGAPI-DOC]]`)
over the public network **without exposing the WhatsApp server itself**. The
WhatsApp server stays bound to `127.0.0.1` (invariant `[[REQ-WA-HTTP-001]]`
unchanged); the gateway is the new public-grade authentication, rate-limiting,
and route-filtering layer in front of it.

The gateway runs as its **own process** (separate entrypoint) reading the same
configuration, so a fault or compromise in the public-facing layer does not take
down the WhatsApp session. TLS is terminated by a fronting reverse proxy (e.g.
Caddy) and is deployment scaffolding, not part of this contract.

Critical constraint: the gateway does **not** relax the underlying send
whitelist. `POST /send` still only reaches conversations in
`config.conversations`, so the target audience must be whitelisted / opt-in. The
gateway is not a mechanism for arbitrary-recipient or broadcast messaging.

<!-- id: REQ-WA-GW-001 -->
## The gateway MUST authenticate every request with a per-client API key

Each request MUST carry a valid client API key in the `X-API-Key` header, matched
against the configured key set (`gateway.apiKeys`, each entry `{ key, label,
ratePerMinute? }`). A missing or unrecognized key returns `401
{ "error": "unauthorized" }` and the request is not proxied. The gateway MUST NOT
accept the upstream loopback bearer token as a client credential, and MUST NOT
return the loopback token in any response.

implementations:
  - src/gateway.ts:startGateway
  - src/config.ts:GatewayConfig

## Acceptance
<!-- id: REQ-WA-GW-001.A1 -->
- A request with no `X-API-Key` header returns `401` and is not proxied upstream.
<!-- id: REQ-WA-GW-001.A2 -->
- A request whose `X-API-Key` is not in `gateway.apiKeys` returns `401`.
<!-- id: REQ-WA-GW-001.A3 -->
- A request whose `X-API-Key` matches a configured key is authenticated and allowed to proceed (subject to the other requirements).
<!-- id: REQ-WA-GW-001.A4 -->
- Presenting the upstream loopback bearer token as `X-API-Key` is rejected with `401` (it is not a client credential).

<!-- id: REQ-WA-GW-002 -->
## The gateway MUST proxy only an allowlisted set of safe routes and block all others

The gateway proxies exactly these upstream routes: `POST /send`, `GET /messages`,
`GET /groups`. Every other path or method — including the admin/maintenance
routes `POST /sync/groups`, `GET /db/stats`, `GET /dedup/check`, `POST
/dedup/mark`, and any unknown path — returns `404 { "error": "not found" }`
without contacting the upstream. The allowlist is fixed in code, not derived from
configuration, so it cannot be widened by a config mistake.

implementations:
  - src/gateway.ts:startGateway

## Acceptance
<!-- id: REQ-WA-GW-002.A1 -->
- `POST /send`, `GET /messages`, and `GET /groups` with a valid key are forwarded to the upstream loopback API.
<!-- id: REQ-WA-GW-002.A2 -->
- `POST /sync/groups`, `GET /db/stats`, `GET /dedup/check`, and `POST /dedup/mark` return `404` and are never forwarded, even with a valid key.
<!-- id: REQ-WA-GW-002.A3 -->
- An unknown path or a disallowed method on an allowed path returns `404` and is never forwarded.

<!-- id: REQ-WA-GW-003 -->
## The gateway MUST rate-limit per API key and cap request body size

Each API key is limited to `ratePerMinute` requests per rolling minute (falling
back to `gateway.defaultRatePerMinute` when the key sets none). A request that
exceeds the limit returns `429 { "error": "rate limited" }` with a `Retry-After`
header and is not proxied. A request body larger than `gateway.maxBodyBytes`
returns `413 { "error": "payload too large" }` and is not proxied. Limits are
enforced per key independently.

implementations:
  - src/gateway.ts:startGateway

## Acceptance
<!-- id: REQ-WA-GW-003.A1 -->
- The Nth+1 request within a minute for a key whose limit is N returns `429` with a `Retry-After` header; the next minute the key can send again.
<!-- id: REQ-WA-GW-003.A2 -->
- Exhausting one key's limit does not affect a different key's remaining quota.
<!-- id: REQ-WA-GW-003.A3 -->
- A request body exceeding `gateway.maxBodyBytes` returns `413` and is not forwarded upstream.

<!-- id: REQ-WA-GW-004 -->
## The gateway MUST inject the loopback token and recover from its rotation

For a proxied request the gateway sets the upstream `Authorization: Bearer
<token>` header using the loopback token read from `gateway.upstream.tokenFile`;
it MUST NOT forward the client's `X-API-Key` upstream. Because the WhatsApp server
regenerates its token on restart, if an upstream call returns `401` the gateway
MUST re-read the token file once and retry the request; a persistent upstream
`401` after reload surfaces to the client as `502 { "error": "upstream auth
failed" }` (not as a client `401`).

implementations:
  - src/gateway.ts:startGateway

## Acceptance
<!-- id: REQ-WA-GW-004.A1 -->
- A proxied upstream request carries `Authorization: Bearer <loopback-token>` and does not carry the client `X-API-Key`.
<!-- id: REQ-WA-GW-004.A2 -->
- When the upstream token has rotated (upstream returns `401`), the gateway re-reads the token file and retries once, succeeding without client involvement.
<!-- id: REQ-WA-GW-004.A3 -->
- A persistent upstream `401` after a token reload is reported to the client as `502`, never as a client `401`.

<!-- id: REQ-WA-GW-005 -->
## The gateway MUST preserve upstream authorization decisions and never widen them

The gateway adds restrictions; it never removes them. Upstream status codes and
bodies for allowed routes pass through unchanged — in particular a `403` from
`POST /send` for a non-whitelisted conversation MUST propagate to the client, so
the gateway cannot be used to message recipients the whitelist forbids. The
gateway has no endpoint that pairs a device, mutates the whitelist, or reaches a
blocked route.

implementations:
  - src/gateway.ts:startGateway

## Acceptance
<!-- id: REQ-WA-GW-005.A1 -->
- A `POST /send` to a non-whitelisted conversation returns the upstream `403` to the client (the gateway does not convert or suppress it).
<!-- id: REQ-WA-GW-005.A2 -->
- A successful upstream response (e.g. `200 { status: "sent" }`) is returned to the client unchanged.
<!-- id: REQ-WA-GW-005.A3 -->
- No gateway route performs device pairing or whitelist mutation (inherited boundary from `[[REQ-WA-MSGAPI-005]]`).

<!-- id: REQ-WA-GW-006 -->
## The gateway MUST run as a separate process bound to a configured interface, failing fast on misconfiguration

The gateway is a standalone entrypoint that reads its configuration from the
`gateway` block of `WHATSAPP_CONFIG` and listens on `gateway.host`
(default `127.0.0.1`) and `gateway.port`. When the `gateway` block is absent or
incomplete it MUST report a controlled startup failure on stderr and exit
non-zero (consistent with `[[REQ-WA-STARTUP-001]]`), never a raw unhandled
exception. The WhatsApp server process is unaffected by the gateway's lifecycle.

implementations:
  - src/gateway.ts:main
  - src/config.ts:GatewayConfig

## Acceptance
<!-- id: REQ-WA-GW-006.A1 -->
- Started with a config that has no `gateway` block, the gateway writes a controlled `…failed to start:` line to stderr and exits non-zero.
<!-- id: REQ-WA-GW-006.A2 -->
- Started with a valid `gateway` block, the gateway listens on the configured host and port.
<!-- id: REQ-WA-GW-006.A3 -->
- The gateway binds `gateway.host` (default `127.0.0.1`); it does not force a public bind — public exposure is the fronting proxy's job.

<!-- id: REQ-WA-GW-NONGOALS -->
## Non-goals

- **TLS termination** — handled by a fronting reverse proxy (Caddy) on `:443`. The gateway speaks HTTP on its configured interface. `[needs review — confirm TLS stays out of the gateway process]`
- **Arbitrary-recipient / broadcast sending** — the underlying whitelist is preserved (`REQ-WA-GW-005`); enabling unsolicited audience messaging is explicitly out of scope (and a WhatsApp ban risk on the unofficial client).
- **OAuth / rotating client credentials** — static per-client API keys only this iteration; richer auth is a follow-up. `[needs review]`
- **Distributed rate limiting** — limits are per-process/in-memory; a multi-instance deployment would need shared state. `[needs review]`

<!-- id: REQ-WA-GW-OPEN -->
## Open questions

- Default values: `defaultRatePerMinute` (proposed 60) and `maxBodyBytes` (proposed 1 MiB)? `[needs review]`
- API keys are stored in the config file in plaintext — acceptable for the first cut, or source them from env / a secrets store? `[needs review]`
- Should the gateway emit per-key request metrics / structured access logs for observability? `[needs review]`
- Client auth header name: `X-API-Key` (proposed) vs. `Authorization: Bearer <apiKey>` — confirm `X-API-Key` to keep it distinct from the upstream token. `[needs review]`

<!-- id: REQ-WA-GW-NOTES -->
## Notes

- Forward-authored. New component `src/gateway.ts` (separate entrypoint, e.g. `dist/gateway.js`) plus a `GatewayConfig` interface in `src/config.ts`. It SHOULD reuse the existing HTTP conventions from `src/http-send.ts` (the `reply`/`readBody` helpers, JSON error envelopes) and the `failStartup` pattern from `src/index.ts`.
- Deployment: a `Caddyfile` (TLS + optional IP allowlist on `:443`) forwarding to the gateway, plus a second systemd/launchd/compose service for `dist/gateway.js`, will be added as deploy scaffolding (not part of this spec's contract).
- Architecture chosen with the user: routes exposed = send + read + groups; gateway runs as a separate process.
