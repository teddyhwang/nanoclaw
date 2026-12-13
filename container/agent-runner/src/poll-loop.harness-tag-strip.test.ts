import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { stripHarnessTagArtifacts } from './harness-tag-strip.js';
import { deliverMidTurnBlocks, dispatchResultText, processQuery } from './poll-loop.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';
import { GENERIC_FAILURE_NOTICE } from './formatter.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

/**
 * Build a one-shot stub query that yields init + a single result event, then
 * ends. `pushes` records any follow-ups the loop tried to inject (e.g. the
 * re-wrap nudge), so a test can assert the loop did NOT re-hammer.
 */
function makeResultQuery(result: ProviderEvent): { query: AgentQuery; pushes: string[] } {
  const pushes: string[] = [];
  async function* events(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 'sess-1' };
    yield result;
  }
  return {
    pushes,
    query: {
      push: (m: string) => {
        pushes.push(m);
      },
      end: () => {},
      events: events(),
      abort: () => {},
    },
  };
}

const ROUTING = {
  platformId: 'chan-1',
  channelType: 'discord',
  threadId: null,
  inReplyTo: 'm1',
  taskFire: false,
};

describe('stripHarnessTagArtifacts', () => {
  it('strips a single trailing orphan closing tag', () => {
    expect(stripHarnessTagArtifacts('Deploy is done.\n</parameter>')).toBe('Deploy is done.');
  });

  it('strips a single trailing orphan opening tag', () => {
    expect(stripHarnessTagArtifacts('Deploy is done.\n<parameter>')).toBe('Deploy is done.');
  });

  it('strips opening tags with attributes', () => {
    expect(stripHarnessTagArtifacts('Deploy is done.\n<invoke name="Bash">')).toBe('Deploy is done.');
  });

  it('strips a mixed trailing run with whitespace and newlines between tags', () => {
    expect(stripHarnessTagArtifacts('All set.\n<invoke name="Bash">\n </parameter>\n<dispatch>\n')).toBe('All set.');
  });

  it('is case-insensitive', () => {
    expect(stripHarnessTagArtifacts('ok <PARAMETER NAME="VALUE">')).toBe('ok');
  });

  it('preserves tags that appear mid-text', () => {
    const text = 'the <parameter> and </parameter> tags delimit a parameter element';
    expect(stripHarnessTagArtifacts(text)).toBe(text);
  });

  it('preserves mid-text tags while stripping the trailing run', () => {
    expect(stripHarnessTagArtifacts('use <invoke> to open it\n</parameter>')).toBe('use <invoke> to open it');
  });

  it('collapses text consisting only of tags to empty', () => {
    expect(stripHarnessTagArtifacts('<invoke name="Bash"></parameter>')).toBe('');
  });

  it('leaves unrelated trailing opening and closing tags alone', () => {
    expect(stripHarnessTagArtifacts('done <message></message>')).toBe('done <message></message>');
  });

  it('leaves text without any tags unchanged', () => {
    expect(stripHarnessTagArtifacts('a perfectly normal reply')).toBe('a perfectly normal reply');
  });
});

// Delivery boundaries exercised through the real processQuery path:
// - Wrapped result message bodies are sanitized before delivery.
// - Bare error-result diagnostics without result.error receive a generic notice.
// Mid-turn sanitization is covered in poll-loop.midturn.test.ts; provider billing
// errors are covered separately in providers/claude.errors.test.ts.
describe('harness tag artifacts stripped from deliveries (wiring)', () => {
  it.each(['stream', 'result', 'recovered'])('cleans decoded %s bodies exactly once', async (path) => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('test-chat', 'test-chat', 'channel', 'discord', 'chan-1', NULL)`,
      )
      .run();
    const prefix = '<message to="test-chat">**Q&amp;A** &lt;inter';
    const suffix =
      'nal role=&quot;note&quot;&gt;draft&lt;/internal&gt;`&lt;dispatch&gt;` &amp;lt;literal&amp;gt;\n' +
      '&#60;/parameter&#62;&lt;internal&gt;unfinished';
    if (path === 'stream') {
      const { tail } = await deliverMidTurnBlocks(prefix, ROUTING);
      await deliverMidTurnBlocks(`${suffix}</message>`, ROUTING, undefined, tail);
    } else {
      await dispatchResultText(prefix + suffix + (path === 'result' ? '</message>' : ''), ROUTING);
    }
    const chat = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(chat).toHaveLength(1);
    expect(JSON.parse(chat[0].content).text).toBe('**Q&A** `&lt;dispatch&gt;` &lt;literal&gt;');
  });

  it('sanitizes a <message> block body before it reaches messages_out', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('discord-main', 'discord-main', 'channel', 'discord', 'chan-1', NULL)`,
      )
      .run();

    const { query, pushes } = makeResultQuery({
      type: 'result',
      text: '<message to="discord-main">Deploy is done.\n<invoke name="Bash"></parameter></message>',
    });

    await processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);

    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe('Deploy is done.');
    expect(pushes).toHaveLength(0);
  });

  it('replaces bare error-result text and artifacts with a safe notice', async () => {
    const { query, pushes } = makeResultQuery({
      type: 'result',
      text: 'Raw provider diagnostic: transport terminated.\n<dispatch>',
      isError: true,
    });

    await processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);

    const out = getUndeliveredMessages().filter((row) => row.kind === 'chat');
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0].content).text).toBe(GENERIC_FAILURE_NOTICE);
    // No re-wrap nudge — an error result must not re-hammer the gateway.
    expect(pushes).toHaveLength(0);
  });
});

it('sanitizes the dedicated provider error field without delivering private result text', async () => {
  const { query, pushes } = makeResultQuery({
    type: 'result',
    text: 'Private raw transport diagnostic',
    error: 'Please try again later.\n<invoke name="retry"></parameter>',
    isError: true,
  });

  await processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);

  const out = getUndeliveredMessages().filter((row) => row.kind === 'chat');
  expect(out).toHaveLength(1);
  // Provider error text never reaches the channel verbatim, even when it reads
  // like a user-facing sentence: only the fixed notices do.
  expect(JSON.parse(out[0].content).text).toBe(GENERIC_FAILURE_NOTICE);
  expect(out[0].content).not.toContain('Private raw transport diagnostic');
  expect(out[0].content).not.toContain('invoke');
  expect(pushes).toHaveLength(0);
});
