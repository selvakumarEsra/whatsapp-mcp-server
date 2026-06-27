# Deploying whatsapp-mcp-server

This service runs as **one process** that simultaneously:

- serves the **MCP channel over stdio** (`src/index.ts` → `StdioServerTransport`), and
- serves the **HTTP API on `127.0.0.1`** — but only when the `http` block is present in the config (`startHttpSend`).

Because the MCP transport is **stdio**, an MCP client *spawns* the process and pipes its stdin/stdout — it is not a network service you connect to. You also cannot run two copies: they would fight over the single WhatsApp device session. So the only real decision is **who launches the process** (see Run paths below).

## Requirements

- **Node ≥ 22.5** — the contacts/message store uses the built-in `node:sqlite`.
- A paired WhatsApp account (one-time, below).

## 1. Build

```bash
npm ci
npm run build        # → dist/index.js
```

## 2. Configure

Config is a JSON file referenced by the `WHATSAPP_CONFIG` env var. Start from the template:

```bash
mkdir -p config media logs
cp config.example.json config/config.json
$EDITOR config/config.json
```

Relative paths in the config resolve from the **repo root** (the entrypoint chdir's there), so the defaults in the example work as-is. Key blocks:

| Block | Effect |
|---|---|
| `conversations` | The whitelist — `jid → { type: "dm"\|"group", label }`. Only these can be sent to / are forwarded / are stored. |
| `http` | **Enables the HTTP API** (`port`, `tokenFile`). Omit it and you get MCP only. |
| `database` | **Enables the message store + read API** (`GET /messages` 404s without it) and message pruning (`messageRetentionHours`, default 168 h / 7 days). |
| `media` | `sendRoot` bounds where `reply`/`POST /send` may attach images from. |

## 3. Pair the device (once)

```bash
WHATSAPP_CONFIG=$PWD/config/config.json scripts/pair.sh
```

This starts the service and prints the QR (also written to `<logging.file>.qrcode.txt`). Scan it from **WhatsApp → Linked Devices → Link a device**. Credentials persist in `authDir`; you won't need to repeat this.

## 4. Run

### Path A — under an MCP client (you want the MCP channel; the API rides along)

Register the server in your MCP client. The client launches the process; the same process opens the loopback API automatically.

```jsonc
// .mcp.json (project) or ~/.claude.json (user scope)
{ "mcpServers": {
  "whatsapp": {
    "type": "stdio",
    "command": "node",
    "args": ["/ABS/PATH/whatsapp-mcp-server/dist/index.js"],
    "env": { "WHATSAPP_CONFIG": "/ABS/PATH/whatsapp-mcp-server/config/config.json" }
  }
}}
```

Whenever the client is running you get both the MCP tools and `http://127.0.0.1:<port>`.

### Path B — headless, as a long-running service (you want the API)

The HTTP API runs fully; the MCP stdio side simply has no consumer attached.

- **macOS (launchd):** edit and install `deploy/com.whatsapp-mcp.plist` → `~/Library/LaunchAgents/`.
- **Linux (systemd):** edit and install `deploy/whatsapp-mcp.service`.
- **Docker:** `docker compose up -d --build` (read the loopback caveat in `docker-compose.yml`).
- **Quick/manual:** `scripts/run.sh` (optionally under `tmux`/`pm2`).

> You can't run Path A and Path B at the same time — both would open the same WhatsApp session.

## 5. Call the API

Binds **`127.0.0.1` only** (invariant) with a per-process bearer token written to `tokenFile`:

```bash
TOKEN=$(cat config/http-token)

# send — `to` accepts a JID, phone number, or group name
curl -s -XPOST http://127.0.0.1:8788/send \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"to":"Alice","text":"hello"}'

# read — cursor poll (omit `conversation` to poll across all conversations)
curl -s "http://127.0.0.1:8788/messages?after=0&limit=50" \
  -H "authorization: Bearer $TOKEN"
```

Other routes: `GET /groups`, `POST /sync/groups`, `GET /db/stats`, `GET /dedup/check?id=`, `POST /dedup/mark`.

### Remote / cross-host access

The loopback bind is deliberate (`REQ-WA-HTTP-001`). Do **not** change it — tunnel instead:

```bash
ssh -L 8788:127.0.0.1:8788 user@host    # then curl 127.0.0.1:8788 locally
```

For Docker, host access requires `--network host` (Linux) or `docker compose exec` (any OS) — see `docker-compose.yml`.

## 6. Going public — the API gateway

To let an external app reach the API over the internet, **do not expose the WhatsApp
server**. Put the **gateway** (`WA-GATEWAY-DOC`) in front of it and TLS-terminate with Caddy:

```
Internet ──HTTPS:443──▶ Caddy ──127.0.0.1:8789──▶ gateway ──127.0.0.1:8788──▶ whatsapp-mcp
                        (TLS, IP allowlist)        (X-API-Key, rate limit,      (loopback,
                                                    body cap, route allowlist,    unchanged)
                                                    injects loopback token)
```

The gateway is a **separate process** (`dist/gateway.js`) reading the `gateway` block in your config. It authenticates callers with per-client **API keys** (`X-API-Key` header), rate-limits per key, caps body size, proxies only `POST /send`, `GET /messages`, `GET /groups` (admin/dedup/db routes are hard-blocked), and injects the loopback bearer token (auto-reloading it when the server rotates it).

### Recommended: VM + systemd + Caddy
1. Add a `gateway` block to `config/config.json` (see `config.example.json`) — generate a long random `apiKeys[].key`.
2. Run both services: `whatsapp-mcp.service` (server) **and** `whatsapp-gateway.service` (gateway).
3. Install Caddy, point `deploy/Caddyfile` at your domain, open only `:443` in the cloud firewall/security group.
4. Your app calls `https://api.example.com/send` with header `X-API-Key: <key>`.

```bash
curl -s -XPOST https://api.example.com/send \
  -H "X-API-Key: <your-key>" -H 'content-type: application/json' \
  -d '{"to":"Alice","text":"hello"}'
```

### Docker: both services + persistent login

`docker compose up -d` runs **both** containers — the WhatsApp server and the gateway (which shares the server's network namespace to reach the loopback bridge; the gateway only starts once the server is `healthy`).

The WhatsApp session persists automatically: credentials live in `config.authDir` (`./config/auth`), which is bind-mounted to the host — so they survive `docker compose down`, rebuilds, and recreation. **You pair once.** First-run pairing:

```bash
docker compose up -d whatsapp
cat config/whatsapp.log.qrcode.txt      # scan in WhatsApp > Linked Devices
docker compose logs -f whatsapp         # wait for "connected"
docker compose up -d                    # bring up the gateway too
```

To reach the gateway, front it with Caddy (public/TLS) or, for direct local access, set `"gateway.host": "0.0.0.0"` and uncomment the `ports` line on the `whatsapp` service. The VM + systemd path is still simplest for a public deploy — full notes are in `docker-compose.yml`.

### Security model (read before exposing)
- **Recipients must be whitelisted.** `/send` still enforces `conversations`; the gateway returns the upstream `403` for anyone not whitelisted. It is **not** a broadcast tool.
- **WhatsApp ToS / ban risk.** This uses unofficial Baileys. Programmatic messaging to a non-opt-in audience can get the number **banned**. For real audience messaging, use the official **WhatsApp Business Cloud API**. Keep this to opt-in recipients.
- **Protect the keys and host.** API keys live in the config file; restrict who can read `config/`. The loopback token and `contacts.db` (message bodies) are sensitive too.
- **Lock the firewall** to `:443` only; keep the gateway and server on `127.0.0.1`.
- **Rate limits** are per-process/in-memory — fine for a single instance; a multi-instance deploy needs shared limiting.

## Files in this scaffold

- `config.example.json` — config template (copy to `config/config.json`); includes the `gateway` block.
- `scripts/run.sh`, `scripts/pair.sh` — launch and one-time pairing helpers.
- `scripts/run-gateway.sh` — launch the public API gateway.
- `deploy/whatsapp-mcp.service` — Linux systemd unit, WhatsApp server (Path B).
- `deploy/whatsapp-gateway.service` — Linux systemd unit, public API gateway.
- `deploy/Caddyfile` — TLS + public entrypoint forwarding to the gateway.
- `deploy/com.whatsapp-mcp.plist` — macOS launchd agent (Path B).
- `Dockerfile`, `.dockerignore`, `docker-compose.yml` — containerized Path B (+ gateway service).
