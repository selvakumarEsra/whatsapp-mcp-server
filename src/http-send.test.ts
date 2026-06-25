import { test } from 'node:test';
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
// the type without a live socket.
const stubClient = {} as unknown as WhatsAppClient;

const WL_A = 'A@s.whatsapp.net';
const WL_B = 'B@s.whatsapp.net';
const NON_WL = 'Z@s.whatsapp.net';

let tokenSeq = 0;

interface Harness {
  base: string;
  token: string;
  db: ContactsDb;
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
} = {}): Promise<Harness> {
  const withDb = opts.withDb ?? true;
  const db = withDb ? new ContactsDb(':memory:', silentLogger) : undefined;
  if (db && opts.seed) opts.seed(db);

  const tokenFile = join(tmpdir(), `wa-http-test-${process.pid}-${tokenSeq++}.token`);
  const server: Server = startHttpSend({
    port: 0,
    tokenFile,
    whitelist: new Set(opts.whitelist ?? [WL_A, WL_B]),
    client: stubClient,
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
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          db?.close();
          resolve();
        });
      }),
  };
}

async function get(
  h: Harness,
  path: string,
  withToken = true,
): Promise<{ status: number; body: { messages?: StoredMessage[]; nextCursor?: number | null; error?: string } }> {
  const res = await fetch(`${h.base}${path}`, {
    headers: withToken ? { authorization: `Bearer ${h.token}` } : {},
  });
  return { status: res.status, body: await res.json() };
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

    // Directly requesting a non-whitelisted conversation yields nothing.
    const direct = await get(h, `/messages?conversation=${encodeURIComponent(NON_WL)}`);
    assert.equal(direct.status, 200);
    assert.equal(direct.body.messages!.length, 0);
    assert.equal(direct.body.nextCursor, null);
  } finally {
    await h.close();
  }
});
