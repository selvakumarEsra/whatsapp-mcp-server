import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import pino from 'pino';

import { ContactsDb, MessageRecord } from './contacts-db.js';
import { WhatsAppClient, FormattedMessage, WhatsAppClientOptions } from './whatsapp.js';
import { WhitelistEntry } from './config.js';

const silentLogger = pino({ level: 'silent' });

function newDb(): ContactsDb {
  return new ContactsDb(':memory:', silentLogger);
}

function sampleRecord(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    conversation: '111@s.whatsapp.net',
    conversationLabel: 'Alice',
    messageId: 'MSG1',
    senderJid: '111@s.whatsapp.net',
    senderName: 'Alice',
    content: '[09:00 Alice] hello world',
    timestamp: 1_700_000_000_000,
    isGroup: false,
    ...overrides,
  };
}

// inserted_at is set internally to Date.now(); reach into the underlying
// handle to backdate a row so retention logic can be exercised deterministically.
function backdate(db: ContactsDb, messageId: string, insertedAt: number): void {
  const handle = (db as unknown as { db: DatabaseSync }).db;
  handle.prepare('UPDATE messages SET inserted_at = ? WHERE message_id = ?').run(insertedAt, messageId);
}

test('insert then read round-trips all fields and label', () => {
  const db = newDb();
  try {
    const rec = sampleRecord();
    assert.equal(db.insertMessage(rec, 168), true);

    const rows = db.getMessages(rec.conversation, undefined, 10);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.conversation, rec.conversation);
    assert.equal(row.conversationLabel, rec.conversationLabel);
    assert.equal(row.messageId, rec.messageId);
    assert.equal(row.senderJid, rec.senderJid);
    assert.equal(row.senderName, rec.senderName);
    assert.equal(row.content, rec.content);
    assert.equal(row.timestamp, rec.timestamp);
    assert.equal(row.isGroup, rec.isGroup);
    assert.equal(typeof row.cursor, 'number');
  } finally {
    db.close();
  }
});

test('insert is idempotent on (conversation, message_id)', () => {
  const db = newDb();
  try {
    const rec = sampleRecord();
    assert.equal(db.insertMessage(rec, 168), true);
    assert.equal(db.insertMessage(rec, 168), false);
    assert.equal(db.countMessages(), 1);
  } finally {
    db.close();
  }
});

test('cursors are monotonic and ascending across conversations', () => {
  const db = newDb();
  try {
    db.insertMessage(sampleRecord({ conversation: 'A@s.whatsapp.net', messageId: 'a1' }), 168);
    db.insertMessage(sampleRecord({ conversation: 'B@s.whatsapp.net', messageId: 'b1' }), 168);
    db.insertMessage(sampleRecord({ conversation: 'A@s.whatsapp.net', messageId: 'a2' }), 168);

    const a = db.getMessages('A@s.whatsapp.net', undefined, 10);
    assert.deepEqual(a.map((m) => m.messageId), ['a1', 'a2']);
    assert.ok(a[0].cursor < a[1].cursor, 'cursors ascending within a conversation');

    const b = db.getMessages('B@s.whatsapp.net', undefined, 10);
    // b1 was inserted after a1 but before a2 — its cursor sits between them.
    assert.ok(a[0].cursor < b[0].cursor && b[0].cursor < a[1].cursor, 'cursors monotonic across conversations');

    // afterCursor paging only returns newer rows.
    const afterA1 = db.getMessages('A@s.whatsapp.net', a[0].cursor, 10);
    assert.deepEqual(afterA1.map((m) => m.messageId), ['a2']);
  } finally {
    db.close();
  }
});

test('pruneMessages removes only rows past retention; survivors keep cursors', () => {
  const db = newDb();
  try {
    db.insertMessage(sampleRecord({ messageId: 'old' }), 168);
    db.insertMessage(sampleRecord({ messageId: 'recent' }), 168);

    const before = db.getMessages('111@s.whatsapp.net', undefined, 10);
    const recentCursor = before.find((m) => m.messageId === 'recent')!.cursor;

    // Age the 'old' row well beyond the 168h retention window.
    backdate(db, 'old', Date.now() - 200 * 60 * 60 * 1000);

    const deleted = db.pruneMessages(168);
    assert.equal(deleted, 1);

    const after = db.getMessages('111@s.whatsapp.net', undefined, 10);
    assert.deepEqual(after.map((m) => m.messageId), ['recent']);
    assert.equal(after[0].cursor, recentCursor, 'survivor keeps its cursor');
  } finally {
    db.close();
  }
});

test('findGroupsBySubject matches exactly and case-insensitively, empty on miss', () => {
  const db = newDb();
  try {
    db.upsertGroups([
      { jid: 'g1@g.us', subject: 'Weekend Hikers' },
      { jid: 'g2@g.us', subject: 'Family' },
    ]);
    assert.deepEqual(db.findGroupsBySubject('Weekend Hikers'), ['g1@g.us']);
    assert.deepEqual(db.findGroupsBySubject('weekend hikers'), ['g1@g.us'], 'COLLATE NOCASE');
    assert.deepEqual(db.findGroupsBySubject('No Such Group'), []);
  } finally {
    db.close();
  }
});

test('findGroupsBySubject returns every JID when a subject is shared', () => {
  const db = newDb();
  try {
    db.upsertGroups([
      { jid: 'g2@g.us', subject: 'Lunch' },
      { jid: 'g1@g.us', subject: 'Lunch' },
    ]);
    // ORDER BY jid keeps the result deterministic for ambiguity reporting.
    assert.deepEqual(db.findGroupsBySubject('Lunch'), ['g1@g.us', 'g2@g.us']);
  } finally {
    db.close();
  }
});

test('persistMessage is a no-op when no contactsDb is configured', () => {
  const entry: WhitelistEntry = { type: 'dm', label: 'Alice' };
  const options = {
    authDir: '/tmp/auth',
    mediaBaseDir: '/tmp/media',
    mediaEnabled: false,
    whitelist: new Map<string, WhitelistEntry>(),
    contacts: {},
    onMessage: () => {},
    onQR: () => {},
    onStatus: () => {},
    logger: silentLogger,
    // contactsDb intentionally undefined — mirrors config.database absent
  } satisfies WhatsAppClientOptions;

  const client = new WhatsAppClient(options);
  const formatted = {
    jid: '111@s.whatsapp.net',
    senderJid: '111@s.whatsapp.net',
    senderName: 'Alice',
    content: 'hi',
    timestamp: new Date(1_700_000_000_000),
    isGroup: false,
    isMentioned: false,
    mediaSaved: [],
    messageId: 'MSG1',
    messageKey: { id: 'MSG1', remoteJid: '111@s.whatsapp.net', fromMe: false },
  } as FormattedMessage;

  // Should early-return without throwing and without any DB to write to.
  assert.doesNotThrow(() => {
    (client as unknown as { persistMessage(f: FormattedMessage, e: WhitelistEntry): void })
      .persistMessage(formatted, entry);
  });
});
