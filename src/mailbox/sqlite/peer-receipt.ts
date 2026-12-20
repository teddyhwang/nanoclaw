import type Database from 'better-sqlite3';

import { parseInboundWrite } from '../model.js';
import type { InboundMessage, PeerReceipt, PeerReceiptInput } from '../types.js';
import type { InboundRecord } from '../model.js';
import { admission, admitCommitted } from './admission.js';
import { insertInboundRecord } from './session-db.js';

function validHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/[\0\p{Surrogate}]/u.test(value);
}

// Keep the original routing evidence even if the message later changes status.
// A missing or inconsistent message is corruption, not an undelivered emission.
function readReceipt(db: Database.Database, key: string): PeerReceipt | undefined {
  const row = db
    .prepare(
      `SELECT r.message_id AS messageId, r.digest, r.source_session_id AS sourceSessionId,
              r.source_group_id AS sourceGroupId, m.id AS matchedId
         FROM peer_delivery_receipts r LEFT JOIN messages_in m
           ON m.id = r.message_id AND m.kind = 'chat' AND m.channel_type = 'agent' AND m.trigger = 1
          AND m.source_session_id = r.source_session_id AND m.platform_id = r.source_group_id
        WHERE r.receipt_key = ?`,
    )
    .get(key) as (PeerReceipt & { matchedId: string | null }) | undefined;
  if (!row) return undefined;
  const { matchedId, ...receipt } = row;
  if (
    !validId(receipt.messageId) ||
    matchedId !== receipt.messageId ||
    !validHash(receipt.digest) ||
    !validId(receipt.sourceSessionId) ||
    !validId(receipt.sourceGroupId)
  ) {
    throw new Error('Inconsistent peer delivery receipt');
  }
  return receipt;
}

export function getPeerReceipt(db: Database.Database, key: string): PeerReceipt | undefined {
  if (!validHash(key)) throw new Error('Invalid peer receipt key');
  // Legacy mailboxes have no receipt evidence. Never infer it from a message id.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_delivery_receipts'").get())
    return undefined;
  return readReceipt(db, key);
}

export function insertPeerMessage(
  db: Database.Database,
  message: InboundMessage,
  receipt: PeerReceiptInput,
  nextSequence: () => number,
): boolean {
  const { key, digest } = receipt;
  if (!validHash(key) || !validHash(digest)) throw new Error('Invalid peer receipt key or digest');
  const input = parseInboundWrite(message);
  const { id, sourceSessionId, platformId: sourceGroupId } = input;
  if (
    input.kind !== 'chat' ||
    input.channelType !== 'agent' ||
    input.trigger === false ||
    !validId(id) ||
    !validId(sourceSessionId) ||
    !validId(sourceGroupId)
  ) {
    throw new Error('Peer receipt requires a triggering agent chat with an origin');
  }

  // Serialize competing writers before checking the key or allocating a sequence.
  let stored = null as InboundRecord | null;
  const inserted = db
    .transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS peer_delivery_receipts (
        receipt_key TEXT PRIMARY KEY NOT NULL,
        digest TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        source_session_id TEXT NOT NULL,
        source_group_id TEXT NOT NULL
      )`);
      const prior = readReceipt(db, key);
      if (prior) {
        if (
          prior.digest !== digest ||
          prior.sourceSessionId !== sourceSessionId ||
          prior.sourceGroupId !== sourceGroupId
        ) {
          throw new Error('Conflicting peer delivery receipt');
        }
        if (prior.messageId !== id && db.prepare('SELECT 1 FROM messages_in WHERE id = ?').get(id))
          throw new Error('Peer message id collision');
        return false;
      }
      // No evidence inside this transaction: a swallowed evidence error could
      // hide a rollback of the message and leave the receipt orphaned.
      stored = insertInboundRecord(db, input, nextSequence());
      if (!stored) throw new Error('Peer message id collision');
      const result = db
        .prepare(
          `INSERT INTO peer_delivery_receipts (receipt_key, digest, message_id, source_session_id, source_group_id)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(key, digest, id, sourceSessionId, sourceGroupId);
      if (result.changes !== 1) throw new Error('Peer receipt was not recorded');
      return true;
    })
    .immediate();
  // Message and receipt are committed together; evidence follows, fail-open.
  if (inserted && stored) admitCommitted(db, admission(stored));
  return inserted;
}
