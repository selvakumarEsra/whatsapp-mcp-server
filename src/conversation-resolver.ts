import { ContactsDb } from './contacts-db.js';

// Discriminated outcome of resolving a caller-supplied conversation target.
// Callers map: jid → 200-path, not_found → 404, ambiguous → 409.
export type ResolveResult =
  | { kind: 'jid'; jid: string }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; candidates: string[] };

/**
 * Canonicalise a JID: trim, lowercase, and drop any `:device` suffix on the
 * local part. Shared with NameResolver so identity comparisons stay consistent.
 */
export function canonicalJid(raw: string): string {
  const text = raw.trim().toLowerCase();
  const [localAndDevice, domain] = text.split('@', 2);
  const local = localAndDevice?.split(':', 1)[0] || '';
  return domain ? `${local}@${domain}` : local;
}

/**
 * Resolve a caller-supplied conversation target to a single JID, or report that
 * it matched zero (not_found) or multiple (ambiguous) groups. REQ-WA-MSGAPI-004.
 *
 * Resolution never consults the whitelist — endpoints enforce that themselves.
 *   A1 contains '@' → already a JID (canonicalised).
 *   A2 bare digits  → `<digits>@s.whatsapp.net` (leading '+' stripped).
 *   A3/A4/A5 else   → group-subject lookup: 1 → jid, 0 → not_found, ≥2 → ambiguous.
 *
 * @implements REQ-WA-MSGAPI-004
 */
export function resolveConversationTarget(input: string, db?: ContactsDb): ResolveResult {
  const trimmed = input.trim();

  // A1: an explicit JID.
  if (trimmed.includes('@')) {
    return { kind: 'jid', jid: canonicalJid(trimmed) };
  }

  // A2: a bare phone number, with an optional leading '+'.
  if (/^\+?\d+$/.test(trimmed)) {
    return { kind: 'jid', jid: `${trimmed.replace(/^\+/, '')}@s.whatsapp.net` };
  }

  // A3–A5: treat the input as a group subject.
  const matches = db ? db.findGroupsBySubject(trimmed) : [];
  if (matches.length === 0) return { kind: 'not_found' };
  if (matches.length === 1) return { kind: 'jid', jid: matches[0] };
  return { kind: 'ambiguous', candidates: matches };
}
