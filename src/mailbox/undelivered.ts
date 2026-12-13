/**
 * Read a session's undelivered outbound queue through the bounded
 * getDueMessages pages.
 *
 * outbound.db is runner-written and unbounded, so a single unbounded read
 * lets a container stall the host; a single page lets a backlog of rows that
 * stay undelivered (held for an unavailable channel, backing off, queued
 * behind one) hide every later row. This pages, oldest first, up to
 * `maxPages`; if that cap is hit it still reads the destinationless rows
 * (system actions such as identity_turn_begin, task_log) beyond it, because
 * delivery never holds those and turns wait on them.
 *
 * Pages follow a cursor (the last row read), so every page sends the same
 * exclusion (the delivered set) and costs the same however deep the backlog.
 * Result is in queue order: each page holds the oldest rows after the cursor.
 */
import type { MailboxSession, OutboundMessage } from './types.js';

/** Up to 5000 general rows, then 5000 destinationless rows. */
export const UNDELIVERED_MAX_PAGES = 25;
export const OUTBOUND_PAGE_ROWS = 200;
export const OUTBOUND_ROW_BYTES = 1024 * 1024;
export const OUTBOUND_PASS_BYTES = 16 * OUTBOUND_ROW_BYTES;

/** Shared by SQLite pages, including the destinationless tail. Reserve enough
 * for a 1 KiB row in every remaining slot so held large rows can't consume
 * the entire pass. Deferring a row also defers its destination (delivery FIFO).
 * Oversized rows are terminal only at dispatch, never on an inspection read. */
export class OutboundReadBudget {
  remainingBytes = OUTBOUND_PASS_BYTES;
  remainingRows = 2 * UNDELIVERED_MAX_PAGES * OUTBOUND_PAGE_ROWS;
  lastScanned?: string;
  readonly oversizedDue: string[] = [];
  private readonly deferred = new Set<string>();

  admit(id: string, bytes: number, destination: string | null, due: boolean): boolean {
    this.lastScanned = id;
    this.remainingRows--;
    if (bytes > OUTBOUND_ROW_BYTES) {
      if (due) this.oversizedDue.push(id);
      return false;
    }
    if (destination !== null && this.deferred.has(destination)) return false;
    if (bytes > this.remainingBytes - this.remainingRows * 1024) {
      if (destination !== null) this.deferred.add(destination);
      return false;
    }
    this.remainingBytes -= bytes;
    return true;
  }
}

export function readUndelivered(
  mailbox: Pick<MailboxSession, 'getDueMessages'> & Partial<Pick<MailboxSession, 'markDeliveryFailed'>>,
  delivered: ReadonlySet<string>,
  options: { includeNotYetDue?: boolean; maxPages?: number; markOversizedDue?: boolean } = {},
): OutboundMessage[] {
  const maxPages = Math.min(options.maxPages ?? UNDELIVERED_MAX_PAGES, UNDELIVERED_MAX_PAGES);
  const budget = new OutboundReadBudget();
  const out: OutboundMessage[] = [];
  let after: string | undefined;
  const page = (extra: { destinationless?: boolean }) => {
    budget.lastScanned = undefined;
    const request = { includeNotYetDue: options.includeNotYetDue, after, ...extra, budget };
    const batch = mailbox.getDueMessages(delivered, request).filter((row) => !delivered.has(row.id));
    if (options.markOversizedDue) {
      for (const id of budget.oversizedDue) {
        if (!delivered.has(id)) mailbox.markDeliveryFailed?.(id);
      }
    }
    budget.oversizedDue.length = 0;
    // Even an entirely skipped SQLite page advances. Other mailbox drivers
    // retain their existing cursor contract.
    after = budget.lastScanned ?? batch.at(-1)?.id;
    if (after === undefined) return false;
    out.push(...batch);
    return true;
  };
  for (let pages = 0; pages < maxPages; pages++) if (!page({})) return out;
  // Cap hit: the rest may still hold rows nothing can block.
  for (let extra = 0; extra < maxPages; extra++) if (!page({ destinationless: true })) break;
  return out;
}
