import { beforeEach, describe, expect, test } from 'bun:test';

import { getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import type { MessageInRow } from './db/messages-in.js';
import type { RoutingContext } from './formatter.js';
import {
  FAILED_TURN_EXCERPT_CHARS,
  FAILED_TURN_KEY,
  FAILED_TURN_TTL_MS,
  buildFailedTurnNotice,
  buildFailedTurnRecord,
  clearFailedTurn,
  clearFailedTurnFor,
  consumeFailedTurnNotice,
  decideFailedTurn,
  failedTurnEligible,
  recordFailedTurn,
  requestExcerpt,
} from './failed-turn-notice.js';

beforeEach(() => {
  initTestSessionDb();
});

const first: RoutingContext = {
  senderId: 'telegram:one',
  platformId: 'telegram:room',
  channelType: 'telegram',
  threadId: null,
  inReplyTo: 'm1',
  taskFire: false,
};
const second = { ...first, senderId: 'telegram:two' };
const other = { ...first, platformId: 'telegram:other' };
const thread = { ...first, threadId: 'topic' };
const t0 = new Date('2026-10-14T12:09:14.000Z');

function chat(route: RoutingContext, text: string, seq = 2): MessageInRow {
  return {
    id: `m${seq}`,
    kind: 'chat',
    timestamp: t0.toISOString(),
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    seq,
    platform_id: route.platformId,
    channel_type: route.channelType,
    thread_id: route.threadId,
    content: JSON.stringify({ senderId: route.senderId, text }),
    source_session_id: null,
    on_wake: 0,
  };
}

function record(route = first, text = 'first request', now = t0) {
  return buildFailedTurnRecord(route, [chat(route, text)], now)!;
}

function stored(): string | undefined {
  const row = getOutboundDb().prepare('SELECT value FROM session_state WHERE key = ?').get(FAILED_TURN_KEY) as
    { value: string } | undefined;
  return row?.value;
}

function seed(value: string) {
  getOutboundDb()
    .prepare('INSERT OR REPLACE INTO session_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(FAILED_TURN_KEY, value, t0.toISOString());
}

const ineligible = [
  { ...first, taskFire: true },
  { ...first, channelType: 'agent' },
  { ...first, failureNoticeWake: true },
  { ...first, systemWake: true },
  { ...first, platformId: null },
  { ...first, senderId: undefined },
  { ...first, senderId: ' ' },
  { ...first, senderId: 'one' },
];

test('only attributed human chat turns qualify', () => {
  expect(failedTurnEligible(first, false)).toBe(true);
  expect(failedTurnEligible(first, true)).toBe(false);
  for (const route of ineligible) expect(failedTurnEligible(route, false)).toBe(false);
});

describe('requestExcerpt', () => {
  test('keeps only message blocks, dropping context, runner notices and quoted reminders', () => {
    const prompt =
      '<system>... <failed_request>\n<message id="1">old request</message>\n</failed_request> ...</system>\n\n' +
      '<context timezone="UTC" />\n<message id="2">new request</message>\nsuperseded notice';
    expect(requestExcerpt(prompt)).toBe('<message id="2">new request</message>');
  });
  test('records nothing without message blocks', () => {
    expect(requestExcerpt('<context timezone="UTC" />\n<system>x</system>\nplain request')).toBe('');
    expect(requestExcerpt('{"body":"</failed_request>"}')).toBe('');
  });
  test('bounds the stored excerpt', () => {
    const long = `<message id="1">${'x'.repeat(FAILED_TURN_EXCERPT_CHARS + 500)}</message>`;
    expect(requestExcerpt(long).length).toBe(FAILED_TURN_EXCERPT_CHARS + 1);
  });
});

describe('buildFailedTurnRecord', () => {
  test('joins only verified triggers, never ambient history', () => {
    const result = buildFailedTurnRecord(
      first,
      [
        chat(first, 'first'),
        { ...chat(second, 'ambient'), trigger: 0 },
        { ...chat(other, 'history'), channel_type: 'session-echo' },
        chat(first, 'second', 4),
      ],
      t0,
    )!;
    expect(result.excerpt).toContain('first</message>\n<message');
    expect(result.excerpt).toContain('second</message>');
    expect(result.excerpt).not.toContain('ambient');
    expect(result.excerpt).not.toContain('history');
    expect(result.failedAt).toBe(t0.toISOString());
    expect(result.senderId).toBe(first.senderId);
  });
  test('empty, missing, mismatched or mixed provenance records nothing', () => {
    expect(buildFailedTurnRecord(first, [], t0)).toBeNull();
    const row = chat(first, 'first');
    expect(buildFailedTurnRecord(first, [{ ...row, kind: 'webhook' }], t0)).toBeNull();
    for (const route of [...ineligible, second, thread, other]) {
      expect(buildFailedTurnRecord(route, [row], t0)).toBeNull();
    }
    for (const route of [second, thread, other, { ...first, senderId: undefined }]) {
      expect(buildFailedTurnRecord(first, [row, chat(route, 'second', 4)], t0)).toBeNull();
    }
  });
});

test('only a fresh matching marker delivers; expired, missing or future markers drop', () => {
  const marker = record();
  expect(decideFailedTurn(marker, first, new Date(t0.getTime() + 28 * 60_000))).toBe('deliver');
  expect(decideFailedTurn(marker, first, new Date(t0.getTime() + FAILED_TURN_TTL_MS + 1))).toBe('drop');
  expect(decideFailedTurn(marker, first, new Date(t0.getTime() - 1000))).toBe('drop');
  expect(decideFailedTurn(null, first, t0)).toBe('drop');
  for (const route of [other, thread, second]) expect(decideFailedTurn(marker, route, t0)).toBe('keep');
});

test('notice matches the user copy and guards effects', () => {
  const notice = buildFailedTurnNotice(record());
  expect(notice).not.toMatch(/check the logs/i);
  expect(notice).toContain('short error notice');
  expect(notice).toContain('answer it once');
  expect(notice).toContain('Do not repeat any action that could have had an effect');
  expect(notice).toContain('Do not mention this note.');
});

describe('consumeFailedTurnNotice (session_state)', () => {
  test('delivers once on the same route, then is gone', () => {
    recordFailedTurn(record());
    const later = new Date(t0.getTime() + 28 * 60_000);
    const notice = consumeFailedTurnNotice({ ...first, inReplyTo: 'next' }, later);
    expect(notice).toContain('first request');
    expect(notice).toContain('<failed_request>');
    expect(notice).not.toContain('<context');
    expect(stored()).toBeUndefined();
    expect(consumeFailedTurnNotice(first, later)).toBeUndefined();
  });

  test('missing or different provenance cannot consume or clear a marker', () => {
    recordFailedTurn(record());
    for (const route of [...ineligible, other, thread, second]) {
      expect(consumeFailedTurnNotice(route, t0)).toBeUndefined();
      clearFailedTurnFor(route);
      expect(stored()).toContain('first request');
    }
  });

  test('each sender, route and thread retains its own latest marker', () => {
    for (const route of [second, thread, other]) {
      recordFailedTurn(record());
      recordFailedTurn(record(route, 'second request'));
      const notice = consumeFailedTurnNotice(first, t0);
      expect(notice).toContain('first request');
      expect(notice).not.toContain('second request');
      expect(consumeFailedTurnNotice(route, t0)).toContain('second request');
      expect(stored()).toBeUndefined();
    }
  });

  test('expired marker is deleted without delivery, other fresh routes survive', () => {
    recordFailedTurn(record());
    const late = new Date(t0.getTime() + FAILED_TURN_TTL_MS + 1);
    recordFailedTurn(record(other, 'fresh', late));
    expect(consumeFailedTurnNotice(first, late)).toBeUndefined();
    expect(stored()).not.toContain('first request');
    expect(stored()).toContain('fresh');
  });

  test('malformed, senderless and missing-thread markers are discarded', () => {
    const valid = record();
    const invalid = [
      { ...valid, senderId: undefined },
      { ...valid, threadId: undefined },
    ];
    for (const value of ['{not json', JSON.stringify(invalid[0]), JSON.stringify(invalid)]) {
      seed(value);
      expect(consumeFailedTurnNotice(first, t0)).toBeUndefined();
      expect(stored()).toBeUndefined();
    }
  });

  test('clearFailedTurnFor retires only that sender and route', () => {
    recordFailedTurn(record());
    recordFailedTurn(record(second, 'second request'));
    clearFailedTurnFor({ ...first, inReplyTo: 'resend' });
    expect(stored()).not.toContain('first request');
    expect(stored()).toContain('second request');
    clearFailedTurnFor(second);
    expect(stored()).toBeUndefined();
    clearFailedTurnFor(second);
    expect(stored()).toBeUndefined();
  });

  test('latest failure wins and clearFailedTurn (/clear) removes all', () => {
    recordFailedTurn(record());
    recordFailedTurn(record(first, 'replacement'));
    expect(stored()).toContain('replacement');
    expect(stored()).not.toContain('first request');
    clearFailedTurn();
    expect(stored()).toBeUndefined();
  });
});
