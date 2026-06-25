import { DatabaseSync, StatementSync } from 'node:sqlite';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import pino from 'pino';

export interface ContactRecord {
  jid: string;
  name?: string;
  notify?: string;
  verifiedName?: string;
}

export interface GroupRecord {
  jid: string;
  subject: string;
  owner?: string;
  creation?: number;
  size?: number;
}

export interface MessageRecord {
  conversation: string;
  conversationLabel: string;
  messageId: string;
  senderJid: string;
  senderName?: string;
  content: string;
  timestamp: number;
  isGroup: boolean;
}

export interface StoredMessage {
  cursor: number;
  conversation: string;
  conversationLabel: string;
  messageId: string;
  senderJid: string;
  senderName?: string;
  content: string;
  timestamp: number;
  isGroup: boolean;
}

export class ContactsDb {
  private db: DatabaseSync;
  private logger: pino.Logger;
  private upsertContactStmt: StatementSync;
  private upsertGroupStmt: StatementSync;
  private countContactsStmt: StatementSync;
  private countGroupsStmt: StatementSync;
  private findGroupsBySubjectStmt: StatementSync;
  private getMetaStmt: StatementSync;
  private setMetaStmt: StatementSync;
  private wasForwardedStmt: StatementSync;
  private markForwardedStmt: StatementSync;
  private insertMessageStmt: StatementSync;
  private pruneMessagesStmt: StatementSync;
  private getMessagesStmt: StatementSync;
  private getMessagesAfterStmt: StatementSync;
  private getAllMessagesStmt: StatementSync;
  private getAllMessagesAfterStmt: StatementSync;
  private countMessagesStmt: StatementSync;

  constructor(file: string, logger: pino.Logger) {
    this.logger = logger;
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS contacts (
        jid TEXT PRIMARY KEY,
        name TEXT,
        notify TEXT,
        verified_name TEXT,
        last_synced_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS groups (
        jid TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        owner TEXT,
        creation INTEGER,
        size INTEGER,
        last_synced_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sync_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS forwarded_messages (
        message_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_forwarded_sent_at ON forwarded_messages(sent_at);
      CREATE TABLE IF NOT EXISTS messages (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation TEXT NOT NULL,
        conversation_label TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sender_jid TEXT NOT NULL,
        sender_name TEXT,
        content TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        is_group INTEGER NOT NULL,
        inserted_at INTEGER NOT NULL,
        UNIQUE(conversation, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conv_cursor ON messages(conversation, cursor);
      CREATE INDEX IF NOT EXISTS idx_messages_inserted_at ON messages(inserted_at);
    `);

    this.upsertContactStmt = this.db.prepare(`
      INSERT INTO contacts (jid, name, notify, verified_name, last_synced_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(excluded.name, contacts.name),
        notify = COALESCE(excluded.notify, contacts.notify),
        verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
        last_synced_at = excluded.last_synced_at
    `);

    this.upsertGroupStmt = this.db.prepare(`
      INSERT INTO groups (jid, subject, owner, creation, size, last_synced_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        subject = excluded.subject,
        owner = COALESCE(excluded.owner, groups.owner),
        creation = COALESCE(excluded.creation, groups.creation),
        size = COALESCE(excluded.size, groups.size),
        last_synced_at = excluded.last_synced_at
    `);

    this.countContactsStmt = this.db.prepare(`SELECT COUNT(*) AS n FROM contacts`);
    this.countGroupsStmt = this.db.prepare(`SELECT COUNT(*) AS n FROM groups`);
    // Case-insensitive subject lookup for conversation targeting (REQ-WA-MSGAPI-004.A3).
    this.findGroupsBySubjectStmt = this.db.prepare(
      `SELECT jid FROM groups WHERE subject = ? COLLATE NOCASE ORDER BY jid`,
    );
    this.getMetaStmt = this.db.prepare(`SELECT value FROM sync_state WHERE key = ?`);
    this.setMetaStmt = this.db.prepare(`
      INSERT INTO sync_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    this.wasForwardedStmt = this.db.prepare(`SELECT 1 FROM forwarded_messages WHERE message_id = ?`);
    this.markForwardedStmt = this.db.prepare(`
      INSERT INTO forwarded_messages (message_id, source, sent_at) VALUES (?, ?, ?)
      ON CONFLICT(message_id) DO NOTHING
    `);

    this.insertMessageStmt = this.db.prepare(`
      INSERT INTO messages (
        conversation, conversation_label, message_id, sender_jid,
        sender_name, content, timestamp, is_group, inserted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation, message_id) DO NOTHING
    `);
    this.pruneMessagesStmt = this.db.prepare(`DELETE FROM messages WHERE inserted_at < ?`);
    this.getMessagesStmt = this.db.prepare(`
      SELECT cursor, conversation, conversation_label, message_id, sender_jid,
             sender_name, content, timestamp, is_group
      FROM messages
      WHERE conversation = ?
      ORDER BY cursor
      LIMIT ?
    `);
    this.getMessagesAfterStmt = this.db.prepare(`
      SELECT cursor, conversation, conversation_label, message_id, sender_jid,
             sender_name, content, timestamp, is_group
      FROM messages
      WHERE conversation = ? AND cursor > ?
      ORDER BY cursor
      LIMIT ?
    `);
    this.getAllMessagesStmt = this.db.prepare(`
      SELECT cursor, conversation, conversation_label, message_id, sender_jid,
             sender_name, content, timestamp, is_group
      FROM messages
      ORDER BY cursor
      LIMIT ?
    `);
    this.getAllMessagesAfterStmt = this.db.prepare(`
      SELECT cursor, conversation, conversation_label, message_id, sender_jid,
             sender_name, content, timestamp, is_group
      FROM messages
      WHERE cursor > ?
      ORDER BY cursor
      LIMIT ?
    `);
    this.countMessagesStmt = this.db.prepare(`SELECT COUNT(*) AS n FROM messages`);
  }

  wasForwarded(messageId: string): boolean {
    return this.wasForwardedStmt.get(messageId) !== undefined;
  }

  markForwarded(messageId: string, source: string): boolean {
    const result = this.markForwardedStmt.run(messageId, source, Date.now());
    const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes;
    return changes > 0;
  }

  insertMessage(rec: MessageRecord, retentionHours: number): boolean {
    const result = this.insertMessageStmt.run(
      rec.conversation,
      rec.conversationLabel,
      rec.messageId,
      rec.senderJid,
      rec.senderName ?? null,
      rec.content,
      rec.timestamp,
      rec.isGroup ? 1 : 0,
      Date.now(),
    );
    const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes;
    if (changes > 0) {
      // Opportunistic prune on successful insert; throttled to write events.
      this.pruneMessages(retentionHours);
      return true;
    }
    return false;
  }

  pruneMessages(retentionHours: number): number {
    const cutoff = Date.now() - retentionHours * 60 * 60 * 1000;
    const result = this.pruneMessagesStmt.run(cutoff);
    const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes;
    return changes;
  }

  getMessages(
    conversation: string | undefined,
    afterCursor: number | undefined,
    limit: number,
  ): StoredMessage[] {
    let rows: unknown[];
    if (conversation === undefined) {
      // Cross-conversation poll (REQ-WA-MSGAPI-002.A1): order strictly by cursor.
      rows = afterCursor === undefined
        ? this.getAllMessagesStmt.all(limit)
        : this.getAllMessagesAfterStmt.all(afterCursor, limit);
    } else {
      rows = afterCursor === undefined
        ? this.getMessagesStmt.all(conversation, limit)
        : this.getMessagesAfterStmt.all(conversation, afterCursor, limit);
    }
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      cursor: Number(r.cursor),
      conversation: r.conversation as string,
      conversationLabel: r.conversation_label as string,
      messageId: r.message_id as string,
      senderJid: r.sender_jid as string,
      senderName: (r.sender_name as string | null) ?? undefined,
      content: r.content as string,
      timestamp: Number(r.timestamp),
      isGroup: Number(r.is_group) === 1,
    }));
  }

  countMessages(): number {
    return (this.countMessagesStmt.get() as { n: number }).n;
  }

  upsertContacts(records: ContactRecord[]): number {
    if (records.length === 0) return 0;
    const now = Date.now();
    let written = 0;
    const txn = this.db.prepare('BEGIN');
    txn.run();
    try {
      for (const r of records) {
        if (!r.jid) continue;
        this.upsertContactStmt.run(
          r.jid,
          r.name ?? null,
          r.notify ?? null,
          r.verifiedName ?? null,
          now,
        );
        written++;
      }
      this.db.prepare('COMMIT').run();
    } catch (err) {
      this.db.prepare('ROLLBACK').run();
      throw err;
    }
    return written;
  }

  upsertGroups(records: GroupRecord[]): number {
    if (records.length === 0) return 0;
    const now = Date.now();
    let written = 0;
    const txn = this.db.prepare('BEGIN');
    txn.run();
    try {
      for (const r of records) {
        if (!r.jid || !r.subject) continue;
        this.upsertGroupStmt.run(
          r.jid,
          r.subject,
          r.owner ?? null,
          r.creation ?? null,
          r.size ?? null,
          now,
        );
        written++;
      }
      this.db.prepare('COMMIT').run();
    } catch (err) {
      this.db.prepare('ROLLBACK').run();
      throw err;
    }
    return written;
  }

  countContacts(): number {
    return (this.countContactsStmt.get() as { n: number }).n;
  }

  countGroups(): number {
    return (this.countGroupsStmt.get() as { n: number }).n;
  }

  // Return every group JID whose subject matches case-insensitively
  // (REQ-WA-MSGAPI-004): 0 → not found, 1 → resolve, ≥2 → ambiguous.
  // @implements REQ-WA-MSGAPI-004
  findGroupsBySubject(subject: string): string[] {
    const rows = this.findGroupsBySubjectStmt.all(subject) as Array<{ jid: string }>;
    return rows.map((r) => r.jid);
  }

  getMeta(key: string): string | undefined {
    const row = this.getMetaStmt.get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.setMetaStmt.run(key, value);
  }

  close(): void {
    this.db.close();
  }
}
