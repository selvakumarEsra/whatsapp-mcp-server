import http, { IncomingMessage, ServerResponse, Server } from 'http';
import { readFileSync, realpathSync } from 'fs';
import { fileURLToPath } from 'url';
import pino from 'pino';
import { loadConfig, GatewayConfig } from './config.js';
import { createLogger } from './logger.js';
import { reply } from './http-send.js';

// REQ-WA-GW-003 defaults — resolved from the spec's open questions during
// implementation: 60 requests/minute and a 1 MiB request-body cap.
const DEFAULT_RATE_PER_MINUTE = 60;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

// REQ-WA-GW-002: the proxy allowlist is fixed in code (NOT config-derived) so it
// cannot be widened by a config mistake. Path is matched on the request's
// pathname; `/messages` may carry a query string. Every admin/maintenance route
// and any unknown path/method falls through to a 404 without touching upstream.
const ALLOWED: ReadonlyArray<{ method: string; path: string }> = [
  { method: 'POST', path: '/send' },
  { method: 'GET', path: '/messages' },
  { method: 'GET', path: '/groups' },
];

function isAllowed(method: string | undefined, pathname: string): boolean {
  return ALLOWED.some((a) => a.method === method && a.path === pathname);
}

// REQ-WA-GW-003: per-key rolling-minute rate limiter. Holds the timestamps of
// each key's recent hits and prunes anything older than 60 s on every check, so
// the window slides continuously rather than resetting on a fixed boundary.
// `now` is injectable purely for deterministic tests; production uses Date.now.
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  // Records an attempt for `key` and reports whether it is within `limit`. When
  // the limit is exceeded the attempt is NOT recorded and `retryAfter` (seconds)
  // says when the oldest in-window hit expires, for the `Retry-After` header.
  check(key: string, limit: number): { allowed: boolean; retryAfter: number } {
    const t = this.now();
    const windowStart = t - 60_000;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > windowStart);

    if (recent.length >= limit) {
      this.hits.set(key, recent);
      const oldest = recent[0];
      const retryAfter = Math.max(1, Math.ceil((oldest + 60_000 - t) / 1000));
      return { allowed: false, retryAfter };
    }

    recent.push(t);
    this.hits.set(key, recent);
    return { allowed: true, retryAfter: 0 };
  }
}

// Read the body up to `maxBytes`. Returns the body string, or { tooLarge: true }
// as soon as the cap is crossed (REQ-WA-GW-003). The remaining bytes are drained
// (the `data` handler keeps firing and is ignored) so the socket stays healthy.
function readBodyCapped(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        resolve({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve({ tooLarge: false, body: Buffer.concat(chunks).toString('utf-8') });
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

interface UpstreamResult {
  status: number;
  contentType?: string;
  body: Buffer;
}

// Issue one upstream request to the loopback WhatsApp bridge and buffer its full
// response so the caller can inspect the status (for the rotation retry) before
// relaying it. The upstream host is always 127.0.0.1 (REQ-WA-HTTP-001 unchanged).
function upstreamRequest(opts: {
  port: number;
  method: string;
  path: string;
  token: string;
  body: string;
  contentType?: string;
}): Promise<UpstreamResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${opts.token}`,
    };
    if (opts.body) {
      headers['content-type'] = opts.contentType ?? 'application/json';
      headers['content-length'] = String(Buffer.byteLength(opts.body));
    }

    const ureq = http.request(
      { host: '127.0.0.1', port: opts.port, method: opts.method, path: opts.path, headers },
      (ures) => {
        const chunks: Buffer[] = [];
        ures.on('data', (c: Buffer) => chunks.push(c));
        ures.on('end', () =>
          resolve({
            status: ures.statusCode ?? 502,
            contentType: typeof ures.headers['content-type'] === 'string' ? ures.headers['content-type'] : undefined,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    ureq.on('error', reject);
    if (opts.body) ureq.write(opts.body);
    ureq.end();
  });
}

// REQ-WA-GW-004/005: proxy an allowlisted request to the loopback bridge. Injects
// the loopback bearer token (read fresh from the token file) and never forwards
// the client `X-API-Key`. On an upstream 401 — the WhatsApp server rotates its
// token on restart — re-read the file once and retry; a persistent 401 surfaces
// as 502 (never as a client 401). All other statuses/bodies pass through verbatim.
// @implements REQ-WA-GW-004
// @implements REQ-WA-GW-005
async function proxyRequest(
  config: GatewayConfig,
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
  logger: pino.Logger,
): Promise<void> {
  const readToken = (): string => readFileSync(config.upstream.tokenFile, 'utf-8').trim();

  let token: string;
  try {
    token = readToken();
  } catch (err) {
    logger.error({ err }, 'gateway could not read upstream token file');
    reply(res, 502, { error: 'upstream auth failed' });
    return;
  }

  const send = (tok: string) =>
    upstreamRequest({
      port: config.upstream.port,
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      token: tok,
      body,
      contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
    });

  let result: UpstreamResult;
  try {
    result = await send(token);
    if (result.status === 401) {
      // The upstream token may have rotated on a WhatsApp-server restart; reload
      // it once and retry before giving up.
      token = readToken();
      result = await send(token);
      if (result.status === 401) {
        logger.warn('gateway upstream auth failed after token reload');
        reply(res, 502, { error: 'upstream auth failed' });
        return;
      }
    }
  } catch (err) {
    logger.error({ err }, 'gateway upstream request failed');
    reply(res, 502, { error: 'upstream auth failed' });
    return;
  }

  // Pass the upstream status and body through unchanged (REQ-WA-GW-005).
  res.statusCode = result.status;
  if (result.contentType) res.setHeader('content-type', result.contentType);
  res.end(result.body);
}

export interface GatewayOptions {
  config: GatewayConfig;
  logger: pino.Logger;
  // Injected only for deterministic rate-limit tests; production uses Date.now.
  now?: () => number;
}

// REQ-WA-GW-001/002/003/006: the public gateway. Per request it (1) authenticates
// the `X-API-Key` against the configured key set, (2) enforces the in-code route
// allowlist, (3) caps the body size, (4) rate-limits per key, then (5) proxies to
// the loopback bridge. Binds `config.host` (default 127.0.0.1) — public exposure
// is the fronting reverse proxy's job, not this process's.
// @implements REQ-WA-GW-001
// @implements REQ-WA-GW-002
// @implements REQ-WA-GW-003
export function startGateway(opts: GatewayOptions): Server {
  const { config, logger } = opts;
  const limiter = new RateLimiter(opts.now);
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const defaultRate = config.defaultRatePerMinute ?? DEFAULT_RATE_PER_MINUTE;

  const server = http.createServer(async (req, res) => {
    // (1) Authenticate the client API key. A missing/unknown key — including the
    // upstream loopback token, which is never a client credential — is a 401.
    const headerKey = req.headers['x-api-key'];
    const apiKey = typeof headerKey === 'string' ? headerKey : Array.isArray(headerKey) ? headerKey[0] : undefined;
    const matched = apiKey ? config.apiKeys.find((k) => k.key === apiKey) : undefined;
    if (!matched) {
      reply(res, 401, { error: 'unauthorized' });
      return;
    }

    // (2) Enforce the in-code route allowlist; everything else is 404.
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (!isAllowed(req.method, pathname)) {
      reply(res, 404, { error: 'not found' });
      return;
    }

    // (3) Cap the request body size.
    let body: string;
    try {
      const read = await readBodyCapped(req, maxBodyBytes);
      if (read.tooLarge) {
        reply(res, 413, { error: 'payload too large' });
        return;
      }
      body = read.body;
    } catch (err) {
      logger.error({ err }, 'gateway failed reading request body');
      reply(res, 400, { error: 'invalid request' });
      return;
    }

    // (4) Rate-limit per key (independent quotas).
    const limit = matched.ratePerMinute ?? defaultRate;
    const verdict = limiter.check(matched.key, limit);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfter));
      reply(res, 429, { error: 'rate limited' });
      return;
    }

    // (5) Proxy to the loopback bridge.
    await proxyRequest(config, req, res, body, logger);
  });

  server.on('error', (err) => {
    logger.error({ err }, 'gateway server error');
  });

  const host = config.host ?? '127.0.0.1';
  server.listen(config.port, host, () => {
    logger.info({ host, port: config.port, upstreamPort: config.upstream.port }, 'gateway listening');
  });

  return server;
}

// @implements REQ-WA-GW-006
function failStartup(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`whatsapp-gateway failed to start: ${message}\n`);
  process.exit(1);
}

// REQ-WA-GW-006: standalone entrypoint. Reads the same WHATSAPP_CONFIG, requires
// a complete `gateway` block, and fails fast (controlled stderr + non-zero exit)
// on misconfiguration rather than throwing a raw unhandled exception.
// @implements REQ-WA-GW-006
async function main(): Promise<void> {
  const config = loadConfig();
  const gw = config.gateway;
  if (!gw) {
    throw new Error('config has no `gateway` block');
  }
  if (typeof gw.port !== 'number') {
    throw new Error('gateway.port is required');
  }
  if (!Array.isArray(gw.apiKeys) || gw.apiKeys.length === 0) {
    throw new Error('gateway.apiKeys must be a non-empty array');
  }
  if (!gw.upstream || typeof gw.upstream.port !== 'number' || typeof gw.upstream.tokenFile !== 'string') {
    throw new Error('gateway.upstream.{port,tokenFile} are required');
  }

  const logger = createLogger(config.logging.level, config.logging.file);
  startGateway({ config: gw, logger });
}

// Only run as the process entrypoint — importing this module (e.g. from tests)
// must NOT boot the server or trigger failStartup. realpathSync normalises both
// sides (symlinks, relative invocation) before comparing.
function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().catch(failStartup);
}
