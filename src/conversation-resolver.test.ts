import { test } from 'node:test';
import assert from 'node:assert/strict';
import pino from 'pino';

import { ContactsDb } from './contacts-db.js';
import { resolveConversationTarget, canonicalJid } from './conversation-resolver.js';

const silentLogger = pino({ level: 'silent' });

function newDb(): ContactsDb {
  return new ContactsDb(':memory:', silentLogger);
}

test('A1: a JID input is canonicalised — lowercased, device suffix stripped', () => {
  assert.deepEqual(
    resolveConversationTarget('12345:6@s.whatsapp.net'),
    { kind: 'jid', jid: '12345@s.whatsapp.net' },
  );
  assert.deepEqual(
    resolveConversationTarget('12345-99@G.US'),
    { kind: 'jid', jid: '12345-99@g.us' },
  );
});

test('A2: bare phone numbers map to an s.whatsapp.net JID, dropping a leading +', () => {
  assert.deepEqual(
    resolveConversationTarget('+15551234567'),
    { kind: 'jid', jid: '15551234567@s.whatsapp.net' },
  );
  assert.deepEqual(
    resolveConversationTarget('15551234567'),
    { kind: 'jid', jid: '15551234567@s.whatsapp.net' },
  );
});

test('A3: a unique group subject resolves to its JID, case-insensitively', () => {
  const db = newDb();
  try {
    db.upsertGroups([{ jid: 'g1@g.us', subject: 'Weekend Hikers' }]);
    assert.deepEqual(
      resolveConversationTarget('weekend hikers', db),
      { kind: 'jid', jid: 'g1@g.us' },
    );
  } finally {
    db.close();
  }
});

test('A4: an unknown subject is not_found', () => {
  const db = newDb();
  try {
    assert.deepEqual(resolveConversationTarget('No Such Group', db), { kind: 'not_found' });
  } finally {
    db.close();
  }
});

test('A5: a subject shared by multiple groups is ambiguous with all candidates', () => {
  const db = newDb();
  try {
    db.upsertGroups([
      { jid: 'g1@g.us', subject: 'Lunch' },
      { jid: 'g2@g.us', subject: 'Lunch' },
    ]);
    const result = resolveConversationTarget('Lunch', db);
    assert.equal(result.kind, 'ambiguous');
    assert.deepEqual(
      result.kind === 'ambiguous' ? result.candidates : [],
      ['g1@g.us', 'g2@g.us'],
    );
  } finally {
    db.close();
  }
});

test('a subject input without a DB resolves to not_found', () => {
  assert.deepEqual(resolveConversationTarget('Some Group'), { kind: 'not_found' });
});

test('canonicalJid lowercases and strips the device suffix', () => {
  assert.equal(canonicalJid('ABC:12@S.WHATSAPP.NET'), 'abc@s.whatsapp.net');
});
