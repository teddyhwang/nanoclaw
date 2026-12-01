import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getPendingMessages } from './db/messages-in.js';
import { formatMessages } from './formatter.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { RECENT_REPLY_WINDOW_MS, recordChatReply } from './recent-reply.js';
import { TIMEZONE } from './timezone.js';
import { _resetShutdownStateForTests, runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent } from './providers/types.js';

// Nicole DM, 2026-11-30: the comparison went out at 3:32:33 PM EST and
// "Compare the two jackets" arrived four seconds later.
const T = new Date('2026-11-30T20:32:33.286Z');
const PLUS = (ms: number) => new Date(T.getTime() + ms).toISOString();
let seq = 1;

function inbound(id: string, text: string, timestamp: string, platformId = 'tg:nicole', trigger: 0 | 1 = 1): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, content, seq, "trigger", platform_id, channel_type)
       VALUES (?, 'chat-sdk', ?, 'pending', ?, ?, ?, ?, 'telegram')`,
    )
    .run(id, timestamp, JSON.stringify({ senderName: 'Nicole', text }), seq++, trigger, platformId);
}

function reply(id = 'out-1', text = 'Between the two, I would get the Cascade 2.0 for $79.98.'): void {
  recordChatReply({ id, channelType: 'telegram', platformId: 'tg:nicole', text, at: T });
}

function sentLabel(): string {
  return T.toLocaleTimeString('en-US', {
    timeZone: TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
}

beforeEach(() => {
  seq = 1;
  initTestSessionDb();
  getInboundDb().exec(`
    INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
    VALUES ('nicole-dm', 'Nicole', 'channel', 'telegram', 'tg:nicole');
  `);
});
afterEach(() => closeSessionDb());

describe('recent-reply marker', () => {
  it('marks a reply sent 4 s before the next message, ahead of that message', () => {
    reply();
    inbound('m1', 'Compare the two jackets', PLUS(4_000));
    const prompt = formatMessages(getPendingMessages());
    const marker = `<recent-reply to="nicole-dm" sent="${sentLabel()}" seconds_before_next_message="4" status="queued">Between the two, I would get the Cascade 2.0 for $79.98.</recent-reply>`;
    expect(prompt).toContain(marker);
    expect(prompt.indexOf(marker)).toBeLessThan(prompt.indexOf('Compare the two jackets'));
  });

  it('reports a delivered reply as delivered', () => {
    reply();
    getInboundDb()
      .prepare(
        "INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES ('out-1', 'tg-1', 'delivered', ?)",
      )
      .run(PLUS(500));
    inbound('m1', 'Compare the two jackets', PLUS(4_000));
    expect(formatMessages(getPendingMessages())).toContain('seconds_before_next_message="4" status="delivered"');
  });

  it('truncates long replies and escapes markup', () => {
    reply('out-1', `<b>${'x'.repeat(400)}`);
    inbound('m1', 'Compare', PLUS(4_000));
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain(`>&lt;b&gt;${'x'.repeat(277)}…</recent-reply>`);
  });

  it('omits the marker outside the window, for failed sends, other chats and earlier messages', () => {
    reply();
    inbound('late', 'Compare', PLUS(RECENT_REPLY_WINDOW_MS + 1_000));
    expect(formatMessages(getPendingMessages())).not.toContain('<recent-reply');
    closeSessionDb();

    initTestSessionDb();
    reply();
    getInboundDb()
      .prepare(
        "INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES ('out-1', NULL, 'failed', ?)",
      )
      .run(PLUS(500));
    inbound('failed', 'Compare', PLUS(4_000));
    expect(formatMessages(getPendingMessages())).not.toContain('<recent-reply');
    closeSessionDb();

    initTestSessionDb();
    reply();
    inbound('other', 'Compare', PLUS(4_000), 'tg:someone-else');
    inbound('before', 'Compare', PLUS(-1_000));
    expect(formatMessages(getPendingMessages())).not.toContain('<recent-reply');
  });

  it('a dispatched reply marks the follow-up pushed 4 s later (real poll loop)', async () => {
    _resetShutdownStateForTests();
    inbound('link', 'https://www.sportchek.ca/second-jacket', new Date().toISOString());
    const pushed: string[] = [];
    const controller = new AbortController();
    const provider: AgentProvider = {
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      query: () => ({
        delivery: { providerName: 'synthetic', emitsMidTurnText: false },
        push: (prompt) => {
          pushed.push(prompt);
        },
        end: () => {},
        abort: () => {},
        events: (async function* (): AsyncGenerator<ProviderEvent> {
          yield { type: 'init', continuation: 'synthetic' };
          yield { type: 'result', text: '<message to="nicole-dm">Between the two, get the Cascade 2.0.</message>' };
          await new Promise((r) => setTimeout(r, 50));
          inbound('compare', 'Compare the two jackets', new Date(Date.now() + 4_000).toISOString());
          for (let i = 0; i < 40 && pushed.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
          yield { type: 'result', text: '<message to="nicole-dm">That is in my last message.</message>' };
          controller.abort();
        })(),
      }),
    };
    const timer = setTimeout(() => controller.abort(), 4_000);
    try {
      await runPollLoop({
        provider,
        providerName: 'synthetic',
        providerContract: { textDelivery: 'result', commands: { formatting: 'xml' } },
        cwd: '/tmp',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      _resetShutdownStateForTests();
    }
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatch(
      /<recent-reply to="nicole-dm" sent="[^"]+" seconds_before_next_message="4" status="queued">Between the two, get the Cascade 2\.0\.<\/recent-reply>/,
    );
    expect(pushed[0].indexOf('<recent-reply')).toBeLessThan(pushed[0].indexOf('Compare the two jackets'));
  });

  it('ignores context-only rows and never throws without a recorded reply', () => {
    inbound('ctx', 'Compare', PLUS(4_000), 'tg:nicole', 0);
    expect(formatMessages(getPendingMessages())).not.toContain('<recent-reply');
  });
});
