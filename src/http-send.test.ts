import { test, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pino from 'pino';

import { startHttpSend } from './http-send.js';
import { ContactsDb, MessageRecord, StoredMessage } from './contacts-db.js';
import type { WhatsAppClient } from './whatsapp.js';

const silentLogger = pino({ level: 'silent' });

// The /messages route never touches the WhatsApp client; a bare stub satisfies
// the type without a live socket. /send tests pass their own recording stub.
const stubClient = {} as unknown as WhatsAppClient;

// Realistic WhatsApp JIDs are lowercase (numeric local part, lowercase domain);
// resolution canonicalises @-inputs, so fixtures must already be canonical.
const WL_A = 'a@s.whatsapp.net';
const WL_B = 'b@s.whatsapp.net';
const NON_WL = 'z@s.whatsapp.net';

let tokenSeq = 0;

interface Harness {
  base: string;
  token: string;
  db: ContactsDb;
  whitelist: Set<string>;
  server: Server;
  close(): Promise<void>;
}

function record(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    conversation: WL_A,
    conversationLabel: 'Alice',
    messageId: 'm1',
    senderJid: WL_A,
    senderName: 'Alice',
    content: 'hello',
    timestamp: 1_700_000_000_000,
    isGroup: false,
    ...overrides,
  };
}

async function startHarness(opts: {
  whitelist?: string[];
  withDb?: boolean;
  seed?: (db: ContactsDb) => void;
  client?: WhatsAppClient;
} = {}): Promise<Harness> {
  const withDb = opts.withDb ?? true;
  const db = withDb ? new ContactsDb(':memory:', silentLogger) : undefined;
  if (db && opts.seed) opts.seed(db);

  const tokenFile = join(tmpdir(), `wa-http-test-${process.pid}-${tokenSeq++}.token`);
  const whitelist = new Set(opts.whitelist ?? [WL_A, WL_B]);
  const server: Server = startHttpSend({
    port: 0,
    tokenFile,
    whitelist,
    client: opts.client ?? stubClient,
    logger: silentLogger,
    contactsDb: db,
  });

  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const token = readFileSync(tokenFile, 'utf8');

  return {
    base: `http://127.0.0.1:${port}`,
    token,
    db: db as ContactsDb,
    whitelist,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          db?.close();
          resolve();
        });
      }),
  };
}

interface ResponseBody {
  messages?: StoredMessage[];
  nextCursor?: number | null;
  error?: string;
  candidates?: string[];
  needsReview?: unknown;
  status?: string;
}

async function get(
  h: Harness,
  path: string,
  withToken = true,
): Promise<{ status: number; body: ResponseBody }> {
  const res = await fetch(`${h.base}${path}`, {
    headers: withToken ? { authorization: `Bearer ${h.token}` } : {},
  });
  return { status: res.status, body: await res.json() };
}

async function post(
  h: Harness,
  path: string,
  payload: object,
): Promise<{ status: number; body: ResponseBody }> {
  const res = await fetch(`${h.base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${h.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { status: res.status, body: await res.json() };
}

// A /send client stub that records the JID each call was routed to.
function recordingClient(sent: string[]): WhatsAppClient {
  return {
    sendMessage: async (jid: string) => {
      sent.push(jid);
    },
  } as unknown as WhatsAppClient;
}

test('GET /messages returns whitelisted messages ascending with largest cursor as nextCursor', async () => {
  const h = await startHarness({
    seed: (db) => {
      db.insertMessage(record({ conversation: WL_A, messageId: 'a1' }), 168);
      db.insertMessage(record({ conversation: WL_B, messageId: 'b1', conversationLabel: 'Bob', senderJid: WL_B }), 168);
      db.insertMessage(record({ conversation: WL_A, messageId: 'a2' }), 168);
    },
  });
  try {
    const { status, body } = await get(h, '/messages');
    assert.equal(status, 200);
    assert.deepEqual(body.messages!.map((m) => m.messageId), ['a1', 'b1', 'a2']);
    const cursors = body.messages!.map((m) => m.cursor);
    assert.ok(cursors[0] < cursors[1] && cursors[1] < cursors[2], 'cursors ascending');
    assert.equal(body.nextCursor, cursors[2], 'nextCursor is the largest returned cursor');
  } finally {
    await h.close();
  }
});

test('GET /messages?after=N returns only newer rows; empty result echoes after as nextCursor', async () => {
  const h = await startHarness({
    seed: (db) => {
      db.insertMessage(record({ conversation: WL_A, messageId: 'a1' }), 168);
      db.insertMessage(record({ conversation: WL_A, messageId: 'a2' }), 168);
    },
  });
  try {
    const all = (await get(h, '/messages')).body.messages!;
    const firstCursor = all[0].cursor;
    const lastCursor = all[all.length - 1].cursor;

    const after = await get(h, `/messages?after=${firstCursor}`);
    assert.equal(after.status, 200);
    assert.deepEqual(after.body.messages!.map((m) => m.messageId), ['a2']);
    assert.equal(after.body.nextCursor, lastCursor);

    const drained = await get(h, `/messages?after=${lastCursor}`);
    assert.equal(drained.status, 200);
    assert.equal(drained.body.messages!.length, 0);
    assert.equal(drained.body.nextCursor, lastCursor, 'empty result echoes supplied after');
  } finally {
    await h.close();
  }
});

test('GET /messages?conversation=<jid> returns only that conversation', async () => {
  const h = await startHarness({
    seed: (db) => {
      db.insertMessage(record({ conversation: WL_A, messageId: 'a1' }), 168);
      db.insertMessage(record({ conversation: WL_B, messageId: 'b1', conversationLabel: 'Bob', senderJid: WL_B }), 168);
      db.insertMessage(record({ conversation: WL_A, messageId: 'a2' }), 168);
    },
  });
  try {
    const { status, body } = await get(h, `/messages?conversation=${encodeURIComponent(WL_A)}`);
    assert.equal(status, 200);
    assert.deepEqual(body.messages!.map((m) => m.messageId), ['a1', 'a2']);
  } finally {
    await h.close();
  }
});

test('limit defaults to 100 and clamps to 500', async () => {
  const h = await startHarness({
    seed: (db) => {
      for (let i = 0; i < 501; i++) {
        db.insertMessage(record({ conversation: WL_A, messageId: `m${i}` }), 168);
      }
    },
  });
  try {
    const def = await get(h, '/messages');
    assert.equal(def.body.messages!.length, 100, 'default limit is 100');

    const clamped = await get(h, '/messages?limit=1000');
    assert.equal(clamped.body.messages!.length, 500, 'limit above 500 is clamped to 500');

    const explicit = await get(h, '/messages?limit=2');
    assert.equal(explicit.body.messages!.length, 2, 'explicit limit caps the result');
  } finally {
    await h.close();
  }
});

test('non-numeric after and limit return 400', async () => {
  const h = await startHarness();
  try {
    const badAfter = await get(h, '/messages?after=abc');
    assert.equal(badAfter.status, 400);
    assert.match(badAfter.body.error!, /after/);

    const badLimit = await get(h, '/messages?limit=-5');
    assert.equal(badLimit.status, 400);
    assert.match(badLimit.body.error!, /limit/);
  } finally {
    await h.close();
  }
});

test('GET /messages without a bearer token returns 401', async () => {
  const h = await startHarness();
  try {
    const { status, body } = await get(h, '/messages', false);
    assert.equal(status, 401);
    assert.equal(body.error, 'unauthorized');
  } finally {
    await h.close();
  }
});

test('GET /messages returns 404 when no contacts DB is configured', async () => {
  const h = await startHarness({ withDb: false });
  try {
    const { status, body } = await get(h, '/messages');
    assert.equal(status, 404);
    assert.equal(body.error, 'database not configured');
  } finally {
    await h.close();
  }
});

test('only whitelisted conversations are returned', async () => {
  const h = await startHarness({
    whitelist: [WL_A],
    seed: (db) => {
      db.insertMessage(record({ conversation: WL_A, messageId: 'a1' }), 168);
      db.insertMessage(record({ conversation: NON_WL, messageId: 'z1', conversationLabel: 'Zed', senderJid: NON_WL }), 168);
    },
  });
  try {
    // Cross-conversation poll excludes the non-whitelisted row.
    const poll = await get(h, '/messages');
    assert.deepEqual(poll.body.messages!.map((m) => m.conversation), [WL_A]);

    // Directly requesting a non-whitelisted conversation is rejected at the
    // endpoint (REQ-WA-MSGAPI-004): the JID resolves, but the whitelist gate
    // returns 403 rather than silently echoing an empty result.
    const direct = await get(h, `/messages?conversation=${encodeURIComponent(NON_WL)}`);
    assert.equal(direct.status, 403);
    assert.match(direct.body.error!, /not whitelisted/);
  } finally {
    await h.close();
  }
});

const GROUP_JID = 'g1@g.us';

test('GET /messages?conversation=<subject> resolves the subject to its group JID', async () => {
  const h = await startHarness({
    whitelist: [GROUP_JID],
    seed: (db) => {
      db.upsertGroups([{ jid: GROUP_JID, subject: 'Team Chat' }]);
      db.insertMessage(
        record({ conversation: GROUP_JID, messageId: 'g1m1', conversationLabel: 'Team Chat', senderJid: GROUP_JID, isGroup: true }),
        168,
      );
    },
  });
  try {
    const { status, body } = await get(h, `/messages?conversation=${encodeURIComponent('Team Chat')}`);
    assert.equal(status, 200);
    assert.deepEqual(body.messages!.map((m) => m.messageId), ['g1m1']);
  } finally {
    await h.close();
  }
});

test('GET /messages?conversation=<unknown subject> returns 404', async () => {
  const h = await startHarness();
  try {
    const { status, body } = await get(h, `/messages?conversation=${encodeURIComponent('No Such Group')}`);
    assert.equal(status, 404);
    assert.match(body.error!, /not found/);
  } finally {
    await h.close();
  }
});

test('GET /messages?conversation=<ambiguous subject> returns 409 with candidates and no needsReview', async () => {
  const h = await startHarness({
    whitelist: ['g1@g.us', 'g2@g.us'],
    seed: (db) =>
      db.upsertGroups([
        { jid: 'g1@g.us', subject: 'Lunch' },
        { jid: 'g2@g.us', subject: 'Lunch' },
      ]),
  });
  try {
    const { status, body } = await get(h, `/messages?conversation=${encodeURIComponent('Lunch')}`);
    assert.equal(status, 409);
    assert.deepEqual(body.candidates, ['g1@g.us', 'g2@g.us']);
    assert.equal(body.needsReview, undefined, 'needsReview is not part of the API contract');
  } finally {
    await h.close();
  }
});

test('POST /send resolves a group subject to its JID before sending', async () => {
  const sent: string[] = [];
  const h = await startHarness({
    client: recordingClient(sent),
    whitelist: [GROUP_JID],
    seed: (db) => db.upsertGroups([{ jid: GROUP_JID, subject: 'Team Chat' }]),
  });
  try {
    const { status, body } = await post(h, '/send', { conversation: 'Team Chat', text: 'hi' });
    assert.equal(status, 200);
    assert.equal(body.status, 'sent');
    assert.deepEqual(sent, [GROUP_JID]);
  } finally {
    await h.close();
  }
});

test('POST /send resolves a bare phone number to an s.whatsapp.net JID', async () => {
  const sent: string[] = [];
  const phoneJid = '15551234567@s.whatsapp.net';
  const h = await startHarness({
    client: recordingClient(sent),
    whitelist: [phoneJid],
  });
  try {
    const { status } = await post(h, '/send', { conversation: '+15551234567', text: 'hi' });
    assert.equal(status, 200);
    assert.deepEqual(sent, [phoneJid]);
  } finally {
    await h.close();
  }
});

test('POST /send returns 404 for an unknown subject', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent) });
  try {
    const { status, body } = await post(h, '/send', { conversation: 'No Such Group', text: 'hi' });
    assert.equal(status, 404);
    assert.match(body.error!, /not found/);
    assert.deepEqual(sent, [], 'nothing is sent when resolution fails');
  } finally {
    await h.close();
  }
});

test('POST /send returns 403 when the resolved JID is not whitelisted', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent), whitelist: [WL_A] });
  try {
    const { status, body } = await post(h, '/send', { conversation: WL_B, text: 'hi' });
    assert.equal(status, 403);
    assert.match(body.error!, /not whitelisted/);
    assert.deepEqual(sent, [], 'nothing is sent for a non-whitelisted JID');
  } finally {
    await h.close();
  }
});

// REQ-WA-MSGAPI-003: POST /send accepts the target via the `to` field
// (JID/phone/group subject) in addition to the legacy `conversation` field.

test('POST /send routes a `to` phone number to its resolved s.whatsapp.net JID', async () => {
  const sent: string[] = [];
  const phoneJid = '15551234567@s.whatsapp.net';
  const h = await startHarness({
    client: recordingClient(sent),
    whitelist: [phoneJid],
  });
  try {
    const { status, body } = await post(h, '/send', { to: '15551234567', text: 'hi' });
    assert.equal(status, 200);
    assert.equal(body.status, 'sent');
    assert.deepEqual(sent, [phoneJid]);
  } finally {
    await h.close();
  }
});

test('POST /send resolves a `to` group subject to its JID before sending', async () => {
  const sent: string[] = [];
  const h = await startHarness({
    client: recordingClient(sent),
    whitelist: [GROUP_JID],
    seed: (db) => db.upsertGroups([{ jid: GROUP_JID, subject: 'Team Chat' }]),
  });
  try {
    const { status, body } = await post(h, '/send', { to: 'Team Chat', text: 'hi' });
    assert.equal(status, 200);
    assert.equal(body.status, 'sent');
    assert.deepEqual(sent, [GROUP_JID]);
  } finally {
    await h.close();
  }
});

test('POST /send returns 409 for an ambiguous `to` subject and sends nothing', async () => {
  const sent: string[] = [];
  const h = await startHarness({
    client: recordingClient(sent),
    whitelist: ['g1@g.us', 'g2@g.us'],
    seed: (db) =>
      db.upsertGroups([
        { jid: 'g1@g.us', subject: 'Lunch' },
        { jid: 'g2@g.us', subject: 'Lunch' },
      ]),
  });
  try {
    const { status, body } = await post(h, '/send', { to: 'Lunch', text: 'hi' });
    assert.equal(status, 409);
    assert.deepEqual(body.candidates, ['g1@g.us', 'g2@g.us']);
    assert.deepEqual(sent, [], 'nothing is sent for an ambiguous subject');
  } finally {
    await h.close();
  }
});

test('POST /send returns 404 for an unknown `to` subject and sends nothing', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent) });
  try {
    const { status, body } = await post(h, '/send', { to: 'No Such Group', text: 'hi' });
    assert.equal(status, 404);
    assert.match(body.error!, /not found/);
    assert.deepEqual(sent, [], 'nothing is sent when resolution fails');
  } finally {
    await h.close();
  }
});

test('POST /send accepts a raw JID in `to` (parity with conversation)', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent), whitelist: [WL_A] });
  try {
    const { status, body } = await post(h, '/send', { to: WL_A, text: 'hi' });
    assert.equal(status, 200);
    assert.equal(body.status, 'sent');
    assert.deepEqual(sent, [WL_A]);
  } finally {
    await h.close();
  }
});

test('POST /send returns 403 when a `to` target resolves to a non-whitelisted JID', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent), whitelist: [WL_A] });
  try {
    const { status, body } = await post(h, '/send', { to: WL_B, text: 'hi' });
    assert.equal(status, 403);
    assert.match(body.error!, /not whitelisted/);
    assert.deepEqual(sent, [], 'nothing is sent for a non-whitelisted JID');
  } finally {
    await h.close();
  }
});

test('POST /send prefers `conversation` over `to` when both are supplied', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent), whitelist: [WL_A] });
  try {
    // conversation resolves to a whitelisted JID; `to` would resolve elsewhere.
    const { status } = await post(h, '/send', { conversation: WL_A, to: WL_B, text: 'hi' });
    assert.equal(status, 200);
    assert.deepEqual(sent, [WL_A], 'conversation wins for backward-compat');
  } finally {
    await h.close();
  }
});

test('POST /send returns 400 when neither conversation nor to is present', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent) });
  try {
    const { status, body } = await post(h, '/send', { text: 'hi' });
    assert.equal(status, 400);
    assert.match(body.error!, /conversation or to/);
    assert.deepEqual(sent, []);
  } finally {
    await h.close();
  }
});

test('POST /send returns 400 when `to` is present but text is missing', async () => {
  const sent: string[] = [];
  const h = await startHarness({ client: recordingClient(sent), whitelist: [WL_A] });
  try {
    const { status, body } = await post(h, '/send', { to: WL_A });
    assert.equal(status, 400);
    assert.match(body.error!, /text/);
    assert.deepEqual(sent, []);
  } finally {
    await h.close();
  }
});

// REQ-WA-MSGAPI-005 — the server is a read/send surface only. It MUST NOT
// expose any pairing / pairing-code / device-linking route, MUST NOT leak a
// pairing code or QR in any response, and MUST NOT mutate the whitelist Set it
// was handed (the whitelist is owned by config; see loadConfig). These guards
// lock in the *absence* of that behaviour: any future route added to
// http-send.ts must keep them green. A3 also re-asserts the inherited
// REQ-WA-HTTP-001 invariants (401 + loopback bind).
describe('REQ-WA-MSGAPI-005 — no pairing / no whitelist mutation', () => {
  // A client stub whose methods all succeed, so every route can be exercised to
  // a non-error path while we watch the whitelist for mutation.
  function fullClient(sent: string[]): WhatsAppClient {
    return {
      listGroups: async () => [],
      syncGroups: async () => 0,
      contactsDbCounts: () => ({ contacts: 0, groups: 0, messages: 0 }),
      sendMessage: async (jid: string) => {
        sent.push(jid);
      },
    } as unknown as WhatsAppClient;
  }

  // Paths that would exist if a pairing/linking surface were ever bolted on.
  const PAIRING_PATHS = ['/pair', '/pairing', '/pairing-code', '/qr', '/link'];

  // A1 — no pairing/linking route is mounted; every verb on every such path is
  // an authenticated 404, and no response carries a pairing code or QR.
  it('A1: pairing/linking paths are unrouted (404) and no response leaks a code or QR', async () => {
    const sent: string[] = [];
    const h = await startHarness({ client: fullClient(sent) });
    try {
      for (const path of PAIRING_PATHS) {
        const got = await get(h, path);
        assert.equal(got.status, 404, `GET ${path} must be 404`);
        assert.equal(got.body.error, 'not found', `GET ${path} body`);
        assert.equal('pairingCode' in got.body, false, `GET ${path} leaks pairingCode`);
        assert.equal('qr' in got.body, false, `GET ${path} leaks qr`);

        const posted = await post(h, path, {});
        assert.equal(posted.status, 404, `POST ${path} must be 404`);
        assert.equal(posted.body.error, 'not found', `POST ${path} body`);
        assert.equal('pairingCode' in posted.body, false, `POST ${path} leaks pairingCode`);
        assert.equal('qr' in posted.body, false, `POST ${path} leaks qr`);
      }

      // No *successful* route leaks a pairing code or QR field either.
      const ok: ResponseBody[] = [
        (await get(h, '/groups')).body,
        (await get(h, '/db/stats')).body,
        (await get(h, '/messages')).body,
        (await post(h, '/send', { to: WL_A, text: 'hi' })).body,
      ];
      for (const body of ok) {
        assert.equal('pairingCode' in body, false, 'successful body leaks pairingCode');
        assert.equal('qr' in body, false, 'successful body leaks qr');
      }
    } finally {
      await h.close();
    }
  });

  // A2 — exercising every route never mutates the whitelist Set. We spy on the
  // mutators (add/delete/clear) and snapshot size+contents around each call.
  it('A2: no route mutates the whitelist Set', async () => {
    const sent: string[] = [];
    const h = await startHarness({ client: fullClient(sent), whitelist: [WL_A, WL_B] });
    const addSpy = mock.method(h.whitelist, 'add');
    const deleteSpy = mock.method(h.whitelist, 'delete');
    const clearSpy = mock.method(h.whitelist, 'clear');
    try {
      const before = { size: h.whitelist.size, items: [...h.whitelist].sort() };

      const exercises: Array<() => Promise<unknown>> = [
        () => get(h, '/groups'),
        () => post(h, '/sync/groups', {}),
        () => get(h, '/db/stats'),
        () => get(h, '/messages'),
        () => get(h, `/messages?conversation=${encodeURIComponent(WL_A)}`),
        () => get(h, '/dedup/check?id=abc'),
        () => post(h, '/dedup/mark', { id: 'abc', source: 'test' }),
        () => post(h, '/send', { to: WL_A, text: 'hi' }),
        // A non-whitelisted target hits the .has() gate but must still not mutate.
        () => post(h, '/send', { to: NON_WL, text: 'hi' }),
      ];

      for (const exercise of exercises) {
        await exercise();
        assert.equal(h.whitelist.size, before.size, 'whitelist size changed');
        assert.deepEqual([...h.whitelist].sort(), before.items, 'whitelist contents changed');
      }

      assert.equal(addSpy.mock.callCount(), 0, 'whitelist.add was called');
      assert.equal(deleteSpy.mock.callCount(), 0, 'whitelist.delete was called');
      assert.equal(clearSpy.mock.callCount(), 0, 'whitelist.clear was called');
    } finally {
      mock.restoreAll();
      await h.close();
    }
  });

  // A3 (inherited REQ-WA-HTTP-001) — unauthenticated requests are rejected and
  // the server binds to the loopback interface only. The 401 case for /messages
  // is already covered above; this re-asserts it for /send and confirms the bind.
  it('A3: unauthenticated request is 401 and the server binds to 127.0.0.1', async () => {
    const h = await startHarness();
    try {
      const res = await fetch(`${h.base}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to: WL_A, text: 'hi' }),
      });
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error, 'unauthorized');

      const addr = h.server.address() as AddressInfo;
      assert.equal(addr.address, '127.0.0.1', 'server must bind to the loopback interface only');
    } finally {
      await h.close();
    }
  });
});
