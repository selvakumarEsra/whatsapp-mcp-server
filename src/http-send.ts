import { createServer, IncomingMessage, ServerResponse, Server } from 'http';
import { writeFileSync, chmodSync } from 'fs';
import { randomBytes } from 'crypto';
import pino from 'pino';
import { WhatsAppClient } from './whatsapp.js';
import { ContactsDb } from './contacts-db.js';
import { resolveConversationTarget } from './conversation-resolver.js';

export interface HttpSendOptions {
  port: number;
  tokenFile: string;
  whitelist: Set<string>;
  client: WhatsAppClient;
  logger: pino.Logger;
  contactsDb?: ContactsDb;
}

interface SendRequest {
  conversation?: string;
  to?: string;
  text?: string;
  replyToMessageId?: string;
  imageBase64?: string;
  imageMimeType?: string;
}

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

export function reply(res: ServerResponse, status: number, payload: object): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(payload));
}

// Resolve a caller-supplied conversation target to a JID (REQ-WA-MSGAPI-004).
// Returns the resolved JID, or sends the error response and returns null.
// Whitelist enforcement is the caller's job — resolution does not whitelist.
// @implements REQ-WA-MSGAPI-004
function resolveOrReply(res: ServerResponse, input: string, db?: ContactsDb): string | null {
  const result = resolveConversationTarget(input, db);
  if (result.kind === 'not_found') {
    reply(res, 404, { error: 'conversation not found' });
    return null;
  }
  if (result.kind === 'ambiguous') {
    reply(res, 409, { error: 'subject matches multiple groups', candidates: result.candidates });
    return null;
  }
  return result.jid;
}

// REQ-WA-MSGAPI-005 (negative contract): this server is a read/send surface
// only. It mounts no pairing / pairing-code / device-linking route — any
// unmatched path is a 404 (see the `/send` fall-through below) — and it never
// mutates `options.whitelist`, which it only reads via `.has(...)`. The
// whitelist is owned by config and loaded once at startup (see loadConfig).
// Regression guards in http-send.test.ts lock in the absence of that behaviour.
// @implements REQ-WA-MSGAPI-005
export function startHttpSend(options: HttpSendOptions): Server {
  const token = randomBytes(24).toString('hex');
  writeFileSync(options.tokenFile, token, { mode: 0o600 });
  try {
    chmodSync(options.tokenFile, 0o600);
  } catch {
    // best effort
  }

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      reply(res, 401, { error: 'unauthorized' });
      return;
    }

    if (req.method === 'GET' && req.url === '/groups') {
      try {
        const groups = await options.client.listGroups();
        reply(res, 200, { groups });
      } catch (err) {
        options.logger.error({ err }, 'HTTP /groups failed');
        reply(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/sync/groups') {
      try {
        const written = await options.client.syncGroups();
        reply(res, 200, { written });
      } catch (err) {
        options.logger.error({ err }, 'HTTP /sync/groups failed');
        reply(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (req.method === 'GET' && req.url === '/db/stats') {
      const stats = options.client.contactsDbCounts();
      if (!stats) {
        reply(res, 404, { error: 'database not configured' });
        return;
      }
      reply(res, 200, stats);
      return;
    }

    if (req.method === 'GET' && req.url?.startsWith('/messages')) {
      if (!options.contactsDb) {
        reply(res, 404, { error: 'database not configured' });
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      const afterParam = url.searchParams.get('after');
      const limitParam = url.searchParams.get('limit');

      // Resolve phone/subject/JID targets to a JID (REQ-WA-MSGAPI-004), then
      // enforce the whitelist at the endpoint before reading the conversation.
      let conversation: string | undefined;
      const conversationParam = url.searchParams.get('conversation');
      if (conversationParam !== null) {
        const jid = resolveOrReply(res, conversationParam, options.contactsDb);
        if (jid === null) return;
        if (!options.whitelist.has(jid)) {
          reply(res, 403, { error: `conversation ${jid} is not whitelisted` });
          return;
        }
        conversation = jid;
      }

      let afterCursor: number | undefined;
      if (afterParam !== null) {
        if (!/^\d+$/.test(afterParam)) {
          reply(res, 400, { error: 'after must be numeric' });
          return;
        }
        afterCursor = Number(afterParam);
      }

      let limit = 100;
      if (limitParam !== null) {
        if (!/^\d+$/.test(limitParam)) {
          reply(res, 400, { error: 'limit must be numeric' });
          return;
        }
        limit = Math.min(Number(limitParam), 500);
      }

      try {
        const rows = options.contactsDb.getMessages(conversation, afterCursor, limit);
        // Defence in depth: non-whitelisted messages are never persisted, but
        // never return a conversation that is not currently whitelisted (A6).
        const messages = rows.filter((m) => options.whitelist.has(m.conversation));
        const nextCursor = messages.length
          ? messages[messages.length - 1].cursor
          : (afterCursor ?? null);
        reply(res, 200, { messages, nextCursor });
      } catch (err) {
        options.logger.error({ err }, 'HTTP /messages failed');
        reply(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (req.method === 'GET' && req.url?.startsWith('/dedup/check')) {
      if (!options.contactsDb) {
        reply(res, 404, { error: 'database not configured' });
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      const id = url.searchParams.get('id');
      if (!id) {
        reply(res, 400, { error: 'id query param required' });
        return;
      }
      reply(res, 200, { id, forwarded: options.contactsDb.wasForwarded(id) });
      return;
    }

    if (req.method === 'POST' && req.url === '/dedup/mark') {
      if (!options.contactsDb) {
        reply(res, 404, { error: 'database not configured' });
        return;
      }
      let body: { id?: string; source?: string };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        reply(res, 400, { error: 'invalid json' });
        return;
      }
      if (typeof body.id !== 'string' || typeof body.source !== 'string') {
        reply(res, 400, { error: 'id and source are required strings' });
        return;
      }
      const inserted = options.contactsDb.markForwarded(body.id, body.source);
      reply(res, 200, { id: body.id, source: body.source, inserted });
      return;
    }

    if (req.method !== 'POST' || req.url !== '/send') {
      reply(res, 404, { error: 'not found' });
      return;
    }

    let body: SendRequest;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      reply(res, 400, { error: 'invalid json' });
      return;
    }

    const { conversation, to, text, replyToMessageId, imageBase64, imageMimeType } = body;
    // The target may be supplied as `conversation` (raw-JID, backward-compatible)
    // or `to` (JID/phone/group subject). `conversation` takes precedence when both
    // are present, keeping raw-JID callers unaffected (REQ-WA-MSGAPI-003).
    const target = typeof conversation === 'string' ? conversation : to;
    if (typeof target !== 'string' || typeof text !== 'string') {
      reply(res, 400, { error: 'a target (conversation or to) and text are required strings' });
      return;
    }
    // Resolve phone/subject/JID to a JID (REQ-WA-MSGAPI-004), then whitelist it.
    const jid = resolveOrReply(res, target, options.contactsDb);
    if (jid === null) return;
    if (!options.whitelist.has(jid)) {
      reply(res, 403, { error: `conversation ${jid} is not whitelisted` });
      return;
    }

    try {
      await options.client.sendMessage(jid, text, imageBase64, imageMimeType, replyToMessageId);
      options.logger.info({ jid, preview: text.slice(0, 80) }, 'HTTP send delivered');
      reply(res, 200, { status: 'sent' });
    } catch (err) {
      options.logger.error({ err, jid }, 'HTTP send failed');
      reply(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  server.on('error', (err) => {
    options.logger.error({ err }, 'HTTP send server error');
  });

  server.listen(options.port, '127.0.0.1', () => {
    options.logger.info({ port: options.port, tokenFile: options.tokenFile }, 'HTTP send endpoint listening');
  });

  return server;
}
