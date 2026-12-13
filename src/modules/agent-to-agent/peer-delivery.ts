import { createHash } from 'node:crypto';

const hash = (fields: readonly (string | null)[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

/**
 * The source mailbox row or a validated approval names ONE operation.
 * Neither an outbound id nor a reply hint says what caused the operation.
 * Storage is local to the receiving mailbox: rerouting after a session
 * deletion still works. No plaintext or authorization token is persisted.
 */
export function peerDeliveryKey(
  from: string,
  session: string,
  to: string,
  outbound: string,
  approval?: string,
): string {
  return hash([
    'peer-delivery-v1',
    from,
    session,
    to,
    approval === undefined ? 'outbound' : 'approval',
    approval ?? outbound,
  ]);
}

export function peerDeliveryDigest(
  key: string,
  outbound: string,
  content: string,
  reply: string | null,
  files: string | null,
): string {
  return hash(['peer-body-v1', key, outbound, content, reply, files]);
}

// Serialize matching operations before the live policy checks and before
// file staging. The SQLite receipt, not this process-local lock, decides
// whether the insertion won. Never share a result or an authorization.
const tails = new Map<string, Promise<void>>();
export async function serializePeerDelivery(key: string, run: () => Promise<void>): Promise<void> {
  const previous = tails.get(key);
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(key, tail);
  try {
    if (previous) await previous;
    await run();
  } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}
