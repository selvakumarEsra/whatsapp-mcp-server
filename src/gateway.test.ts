import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import pino from 'pino';

import { startGateway, RateLimiter } from './gateway.js';
import type { GatewayApiKey, GatewayConfig } from './config.js';

const silentLogger = pino({ level: 'silent' });

let seq = 0;
function tempTokenFile(token: string): string {
  const file = join(tmpdir(), `wa-gw-test-${process.pid}-${seq++}.token`);
  writeFileSync(file, token);
  return file;
}

// ---- Fake upstream loopback bridge -----------------------------------------

interface RecordedReq {
  method: string;
  url: string;
  authorization?: string;
  apiKey?: string | string[];
  body: string;
}

interface UpstreamResponse {
  status: number;
  body: object;
}

interface Upstream {
  port: number;
  requests: RecordedReq[];
  // Override how the upstream answers each request.
  respondWith(fn: (req: RecordedReq) => UpstreamResponse): void;
  close(): Promise<void>;
}

async function startUpstream(): Promise<Upstream> {
  const requests: RecordedReq[] = [];
  let responder: (req: RecordedReq) => UpstreamResponse = () => ({ status: 200, body: { status: 'sent' } });

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const rec: RecordedReq = {
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        apiKey: req.headers['x-api-key'],
        body,
      };
      requests.push(rec);
      const r = responder(rec);
      res.statusCode = r.status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(r.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    requests,
    respondWith: (fn) => {
      responder = fn;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ---- Gateway harness --------------------------------------------------------

interface GatewayHarness {
  base: string;
  server: Server;
  close(): Promise<void>;
}

async function startGatewayHarness(opts: {
  upstreamPort: number;
  tokenFile: string;
  apiKeys?: GatewayApiKey[];
  defaultRatePerMinute?: number;
  maxBodyBytes?: number;
  host?: string;
  now?: () => number;
}): Promise<GatewayHarness> {
  const config: GatewayConfig = {
    host: opts.host ?? '127.0.0.1',
    port: 0,
    apiKeys: opts.apiKeys ?? [{ key: 'client-key-1', label: 'k1' }],
    defaultRatePerMinute: opts.defaultRatePerMinute,
    maxBodyBytes: opts.maxBodyBytes,
    upstream: { port: opts.upstreamPort, tokenFile: opts.tokenFile },
  };
  const server = startGateway({ config, logger: silentLogger, now: opts.now });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    server,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface FetchResult {
  status: number;
  retryAfter: string | null;
  body: { status?: string; error?: string; [k: string]: unknown };
}

async function call(
  h: GatewayHarness,
  method: string,
  path: string,
  opts: { apiKey?: string; body?: string } = {},
): Promise<FetchResult> {
  const headers: Record<string, string> = {};
  if (opts.apiKey !== undefined) headers['x-api-key'] = opts.apiKey;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${h.base}${path}`, { method, headers, body: opts.body });
  let body: FetchResult['body'] = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body };
}

// ============================================================================
// REQ-WA-GW-001 — authenticate every request with a per-client API key
// ============================================================================

describe('REQ-WA-GW-001 — per-client API key authentication', () => {
  it('A1: a request with no X-API-Key returns 401 and is not proxied', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const r = await call(h, 'GET', '/groups');
      assert.equal(r.status, 401);
      assert.equal(r.body.error, 'unauthorized');
      assert.equal(up.requests.length, 0, 'request must not be proxied upstream');
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A2: an unrecognized X-API-Key returns 401', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const r = await call(h, 'GET', '/groups', { apiKey: 'nope' });
      assert.equal(r.status, 401);
      assert.equal(up.requests.length, 0);
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A3: a configured X-API-Key is authenticated and proceeds', async () => {
    const up = await startUpstream();
    up.respondWith(() => ({ status: 200, body: { groups: [] } }));
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const r = await call(h, 'GET', '/groups', { apiKey: 'client-key-1' });
      assert.equal(r.status, 200);
      assert.equal(up.requests.length, 1);
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A4: presenting the upstream loopback token as X-API-Key is rejected with 401', async () => {
    const up = await startUpstream();
    const loopbackToken = 'loopback-secret-token';
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile(loopbackToken) });
    try {
      const r = await call(h, 'GET', '/groups', { apiKey: loopbackToken });
      assert.equal(r.status, 401, 'the loopback token is not a client credential');
      assert.equal(up.requests.length, 0);
    } finally {
      await h.close();
      await up.close();
    }
  });
});

// ============================================================================
// REQ-WA-GW-002 — proxy only the allowlisted routes
// ============================================================================

describe('REQ-WA-GW-002 — route allowlist', () => {
  it('A1: POST /send, GET /messages, GET /groups are forwarded upstream', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      await call(h, 'POST', '/send', { apiKey: 'client-key-1', body: JSON.stringify({ to: 'a', text: 'hi' }) });
      await call(h, 'GET', '/messages?limit=5', { apiKey: 'client-key-1' });
      await call(h, 'GET', '/groups', { apiKey: 'client-key-1' });
      assert.deepEqual(
        up.requests.map((r) => `${r.method} ${r.url}`),
        ['POST /send', 'GET /messages?limit=5', 'GET /groups'],
      );
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A2: admin/maintenance routes return 404 and are never forwarded', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const cases: Array<[string, string]> = [
        ['POST', '/sync/groups'],
        ['GET', '/db/stats'],
        ['GET', '/dedup/check?id=x'],
        ['POST', '/dedup/mark'],
      ];
      for (const [method, path] of cases) {
        const r = await call(h, method, path, { apiKey: 'client-key-1', body: method === 'POST' ? '{}' : undefined });
        assert.equal(r.status, 404, `${method} ${path} must be 404`);
        assert.equal(r.body.error, 'not found');
      }
      assert.equal(up.requests.length, 0, 'no admin route is forwarded');
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A3: unknown path and disallowed method on an allowed path return 404, never forwarded', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const unknown = await call(h, 'GET', '/nope', { apiKey: 'client-key-1' });
      assert.equal(unknown.status, 404);

      // /send is POST-only; GET must not be allowed.
      const wrongMethod = await call(h, 'GET', '/send', { apiKey: 'client-key-1' });
      assert.equal(wrongMethod.status, 404);

      // /messages is GET-only; POST must not be allowed.
      const wrongMethod2 = await call(h, 'POST', '/messages', { apiKey: 'client-key-1', body: '{}' });
      assert.equal(wrongMethod2.status, 404);

      assert.equal(up.requests.length, 0);
    } finally {
      await h.close();
      await up.close();
    }
  });
});

// ============================================================================
// REQ-WA-GW-003 — rate limit per key and cap body size
// ============================================================================

describe('REQ-WA-GW-003 — rate limiting and body cap', () => {
  it('A1: the N+1th request in a minute returns 429 + Retry-After; next minute resets', async () => {
    const up = await startUpstream();
    let clock = 1_000_000;
    const h = await startGatewayHarness({
      upstreamPort: up.port,
      tokenFile: tempTokenFile('tok'),
      apiKeys: [{ key: 'client-key-1', label: 'k1', ratePerMinute: 2 }],
      now: () => clock,
    });
    try {
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'client-key-1' })).status, 200);
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'client-key-1' })).status, 200);

      const limited = await call(h, 'GET', '/groups', { apiKey: 'client-key-1' });
      assert.equal(limited.status, 429);
      assert.equal(limited.body.error, 'rate limited');
      assert.ok(limited.retryAfter, 'Retry-After header is present');
      assert.equal(up.requests.length, 2, 'the rate-limited request is not proxied');

      // Advance past the rolling minute — the key can send again.
      clock += 61_000;
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'client-key-1' })).status, 200);
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A2: exhausting one key does not affect another key', async () => {
    const up = await startUpstream();
    let clock = 1_000_000;
    const h = await startGatewayHarness({
      upstreamPort: up.port,
      tokenFile: tempTokenFile('tok'),
      apiKeys: [
        { key: 'key-a', label: 'a', ratePerMinute: 1 },
        { key: 'key-b', label: 'b', ratePerMinute: 1 },
      ],
      now: () => clock,
    });
    try {
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'key-a' })).status, 200);
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'key-a' })).status, 429, 'key-a is exhausted');
      // key-b still has its full quota.
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'key-b' })).status, 200);
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A3: a body larger than maxBodyBytes returns 413 and is not forwarded', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({
      upstreamPort: up.port,
      tokenFile: tempTokenFile('tok'),
      maxBodyBytes: 64,
    });
    try {
      const big = JSON.stringify({ to: 'a', text: 'x'.repeat(200) });
      const r = await call(h, 'POST', '/send', { apiKey: 'client-key-1', body: big });
      assert.equal(r.status, 413);
      assert.equal(r.body.error, 'payload too large');
      assert.equal(up.requests.length, 0, 'oversized request is not proxied');

      // A small body still passes.
      const ok = await call(h, 'POST', '/send', { apiKey: 'client-key-1', body: JSON.stringify({ to: 'a', text: 'hi' }) });
      assert.equal(ok.status, 200);
      assert.equal(up.requests.length, 1);
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('falls back to defaultRatePerMinute when a key sets no ratePerMinute', async () => {
    const up = await startUpstream();
    let clock = 1_000_000;
    const h = await startGatewayHarness({
      upstreamPort: up.port,
      tokenFile: tempTokenFile('tok'),
      apiKeys: [{ key: 'client-key-1', label: 'k1' }],
      defaultRatePerMinute: 1,
      now: () => clock,
    });
    try {
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'client-key-1' })).status, 200);
      assert.equal((await call(h, 'GET', '/groups', { apiKey: 'client-key-1' })).status, 429);
    } finally {
      await h.close();
      await up.close();
    }
  });
});

// RateLimiter unit tests — deterministic rolling-window behaviour.
describe('RateLimiter', () => {
  it('allows up to the limit then blocks within the rolling minute', () => {
    let clock = 0;
    const rl = new RateLimiter(() => clock);
    assert.equal(rl.check('k', 2).allowed, true);
    assert.equal(rl.check('k', 2).allowed, true);
    const blocked = rl.check('k', 2);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfter > 0 && blocked.retryAfter <= 60);
  });

  it('slides the window: hits older than 60s no longer count', () => {
    let clock = 0;
    const rl = new RateLimiter(() => clock);
    assert.equal(rl.check('k', 1).allowed, true);
    assert.equal(rl.check('k', 1).allowed, false);
    clock += 61_000;
    assert.equal(rl.check('k', 1).allowed, true);
  });

  it('tracks keys independently', () => {
    const rl = new RateLimiter(() => 0);
    assert.equal(rl.check('a', 1).allowed, true);
    assert.equal(rl.check('a', 1).allowed, false);
    assert.equal(rl.check('b', 1).allowed, true);
  });
});

// ============================================================================
// REQ-WA-GW-004 — inject loopback token, recover from rotation
// ============================================================================

describe('REQ-WA-GW-004 — upstream token injection and rotation recovery', () => {
  it('A1: the proxied request carries Bearer <loopback-token> and not the client X-API-Key', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('loop-tok') });
    try {
      await call(h, 'GET', '/groups', { apiKey: 'client-key-1' });
      assert.equal(up.requests.length, 1);
      assert.equal(up.requests[0].authorization, 'Bearer loop-tok');
      assert.equal(up.requests[0].apiKey, undefined, 'X-API-Key must not be forwarded upstream');
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A2: on a rotated token (upstream 401) the gateway re-reads the file and retries successfully', async () => {
    const up = await startUpstream();
    const tokenFile = tempTokenFile('stale-tok');
    const freshToken = 'fresh-tok';
    up.respondWith((req) => {
      if (req.authorization !== `Bearer ${freshToken}`) {
        // Simulate the WhatsApp server having rotated + persisted the new token.
        writeFileSync(tokenFile, freshToken);
        return { status: 401, body: { error: 'unauthorized' } };
      }
      return { status: 200, body: { status: 'sent' } };
    });
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile });
    try {
      const r = await call(h, 'GET', '/groups', { apiKey: 'client-key-1' });
      assert.equal(r.status, 200, 'retry with the reloaded token succeeds');
      assert.equal(up.requests.length, 2, 'one failed attempt + one successful retry');
      assert.equal(up.requests[0].authorization, 'Bearer stale-tok');
      assert.equal(up.requests[1].authorization, 'Bearer fresh-tok');
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A3: a persistent upstream 401 surfaces to the client as 502, never as 401', async () => {
    const up = await startUpstream();
    up.respondWith(() => ({ status: 401, body: { error: 'unauthorized' } }));
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const r = await call(h, 'GET', '/groups', { apiKey: 'client-key-1' });
      assert.equal(r.status, 502);
      assert.equal(r.body.error, 'upstream auth failed');
      assert.equal(up.requests.length, 2, 'exactly one retry after reload');
    } finally {
      await h.close();
      await up.close();
    }
  });
});

// ============================================================================
// REQ-WA-GW-005 — preserve upstream authorization decisions
// ============================================================================

describe('REQ-WA-GW-005 — upstream decisions pass through unchanged', () => {
  it('A1: an upstream 403 for a non-whitelisted conversation propagates to the client', async () => {
    const up = await startUpstream();
    up.respondWith(() => ({ status: 403, body: { error: 'conversation z@s.whatsapp.net is not whitelisted' } }));
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const r = await call(h, 'POST', '/send', { apiKey: 'client-key-1', body: JSON.stringify({ to: 'z', text: 'hi' }) });
      assert.equal(r.status, 403, 'the gateway does not convert or suppress the 403');
      assert.match(String(r.body.error), /not whitelisted/);
    } finally {
      await h.close();
      await up.close();
    }
  });

  it('A2: a successful upstream response is returned unchanged', async () => {
    const up = await startUpstream();
    up.respondWith(() => ({ status: 200, body: { status: 'sent' } }));
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const r = await call(h, 'POST', '/send', { apiKey: 'client-key-1', body: JSON.stringify({ to: 'a', text: 'hi' }) });
      assert.equal(r.status, 200);
      assert.equal(r.body.status, 'sent');
    } finally {
      await h.close();
      await up.close();
    }
  });
});

// ============================================================================
// REQ-WA-GW-006 — separate process, configured bind, fail-fast
// ============================================================================

// The compiled sibling of this test lives beside dist/gateway.js.
const gatewayJs = join(dirname(fileURLToPath(import.meta.url)), 'gateway.js');

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runGateway(configValue: string | undefined): Promise<RunResult> {
  const env = { ...process.env };
  if (configValue === undefined) delete env.WHATSAPP_CONFIG;
  else env.WHATSAPP_CONFIG = configValue;

  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [gatewayJs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('REQ-WA-GW-006 — standalone process and bind', () => {
  it('A1: with no gateway block the process fails fast on stderr and exits non-zero', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-gw-cfg-'));
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ conversations: {}, authDir: dir, media: { enabled: false, baseDir: dir }, logging: { level: 'silent', file: join(dir, 'log') } }));
    try {
      const r = await runGateway(file);
      assert.notEqual(r.code, 0, 'process must exit non-zero');
      assert.match(r.stderr, /failed to start:/, 'controlled failure line on stderr');
      assert.doesNotMatch(r.stderr, /^\s+at\s+/m, 'no raw stack trace as primary output');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('A1b: with no WHATSAPP_CONFIG the process fails fast and exits non-zero', async () => {
    const r = await runGateway(undefined);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /failed to start:/);
  });

  it('A2/A3: startGateway binds the configured host (default 127.0.0.1)', async () => {
    const up = await startUpstream();
    const h = await startGatewayHarness({ upstreamPort: up.port, tokenFile: tempTokenFile('tok') });
    try {
      const addr = h.server.address() as AddressInfo;
      assert.equal(addr.address, '127.0.0.1', 'binds the loopback interface, not a forced public bind');
    } finally {
      await h.close();
      await up.close();
    }
  });
});
