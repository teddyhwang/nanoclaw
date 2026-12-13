import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { wrapSqliteInbound, wrapSqliteOutbound } from './sqlite/index.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from './sqlite/schema.js';
import {
  OUTBOUND_PAGE_ROWS,
  OUTBOUND_PASS_BYTES,
  OUTBOUND_ROW_BYTES,
  UNDELIVERED_MAX_PAGES,
  readUndelivered,
} from './undelivered.js';

describe('bounded SQLite outbox', () => {
  let inbound: Database.Database;
  let outbound: Database.Database;
  const reads: string[] = [];
  beforeEach(() => {
    reads.length = 0;
    inbound = new Database(':memory:');
    outbound = new Database(':memory:', {
      verbose: (sql) => {
        if (typeof sql === 'string' && sql.startsWith('SELECT')) reads.push(sql);
      },
    });
    inbound.exec(INBOUND_SCHEMA);
    outbound.exec(OUTBOUND_SCHEMA);
  });
  afterEach(() => {
    inbound.close();
    outbound.close();
  });
  const session = () => ({ ...wrapSqliteInbound(inbound), ...wrapSqliteOutbound(outbound) });
  const insert = (id: string, seq: number, content: string, platform = 'room', when: string | null = null) => {
    outbound
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, platform_id, content, deliver_after)
      VALUES (?, ?, '2026-01-01T00:00:00.000Z', 'chat', 'test', ?, ?, ?)`,
      )
      .run(id, seq, platform, content, when);
  };

  it('only dispatch fails oversized due rows, preserving receipts, future rows and valid replies', () => {
    const mailbox = session();
    const large = '界'.repeat(Math.ceil(OUTBOUND_ROW_BYTES / 3));
    insert('old', 1, large);
    insert('large', 2, large);
    insert('later', 3, large, 'room', '2999-01-01T00:00:00.000Z');
    insert('reply', 4, '{}');
    mailbox.markDelivered('old', 'receipt');
    const delivered = mailbox.getDeliveredIds();
    expect(mailbox.getDueMessages(delivered).map((row) => row.id)).toEqual(['reply']);
    expect(readUndelivered(mailbox, delivered).map((row) => row.id)).toEqual(['reply']);
    readUndelivered(mailbox, delivered, { includeNotYetDue: true });
    expect(mailbox.getDeliveredIds()).toEqual(new Set(['old']));
    expect(readUndelivered(mailbox, delivered, { markOversizedDue: true }).map((row) => row.id)).toEqual(['reply']);
    readUndelivered(mailbox, new Set(), { markOversizedDue: true, includeNotYetDue: true });
    expect(
      inbound
        .prepare('SELECT message_out_id, status, platform_message_id FROM delivered ORDER BY message_out_id')
        .raw()
        .all(),
    ).toEqual([
      ['large', 'failed', null],
      ['old', 'delivered', 'receipt'],
    ]);
  });

  it('sizes before hydration and never selects the oversized payload or unknown columns', () => {
    outbound.exec('ALTER TABLE messages_out ADD COLUMN extra TEXT');
    insert('too-large', 1, 'x'.repeat(OUTBOUND_ROW_BYTES));
    insert('fits', 2, '{}');
    const mailbox = session();
    expect(mailbox.getDueMessages().map((row) => row.id)).toEqual(['fits']);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toContain('octet_length(content)');
    expect(reads[1]).toContain('m.content');
    expect(reads[1]).toContain('fits');
    expect(reads[1]).not.toMatch(/too-large|extra|\*/);
  });

  it('caps even an extended read, including its destinationless tail', () => {
    const cap = 2 * OUTBOUND_PAGE_ROWS * UNDELIVERED_MAX_PAGES;
    outbound
      .prepare(
        `WITH RECURSIVE numbers(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM numbers WHERE n < ?)
      INSERT INTO messages_out (id, seq, timestamp, kind, content)
      SELECT 'm' || n, n, '2026-01-01T00:00:00.000Z', 'system', '{}' FROM numbers`,
      )
      .run(cap + 1);
    const rows = readUndelivered(session(), new Set(), { maxPages: Infinity });
    expect(rows).toHaveLength(cap);
    expect(rows.at(-1)?.id).toBe(`m${cap}`);
  });

  it('advances beyond an entirely rejected page without counting it as empty', () => {
    const route = 'r'.repeat(4097);
    for (let i = 0; i < OUTBOUND_PAGE_ROWS; i++) insert(`wide${i}`, i, '{}', route);
    insert('next', OUTBOUND_PAGE_ROWS, '{}');
    const mailbox = session();
    expect(readUndelivered(mailbox, new Set(), { markOversizedDue: true }).map((row) => row.id)).toEqual(['next']);
    expect(mailbox.getDeliveredIds().size).toBe(OUTBOUND_PAGE_ROWS);
  });

  it('shares one byte budget across pages, preserving FIFO while admitting small independent rows', () => {
    const content = 'x'.repeat(64 * 1024);
    for (let i = 0; i < 270; i++) insert(`row${i}`, i, content);
    insert('same', 270, '{}');
    insert('other', 271, '{}', 'elsewhere');
    const mailbox = session();
    const rows = readUndelivered(mailbox, new Set(), { markOversizedDue: true });
    expect(rows.reduce((sum, row) => sum + Buffer.byteLength(row.content), 0)).toBeLessThanOrEqual(OUTBOUND_PASS_BYTES);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((row) => row.id)).toEqual([
      ...Array.from({ length: rows.length - 1 }, (_, i) => `row${i}`),
      'other',
    ]);
    expect(mailbox.getDeliveredIds().size).toBe(0);
    const next = readUndelivered(mailbox, new Set(rows.map((row) => row.id)));
    expect(next[0]?.id).toBe(`row${rows.length - 1}`);
  });
});
