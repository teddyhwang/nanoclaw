import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-test-voice-history';

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-voice-history' };
});
vi.mock('../container-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../container-runner.js')>()),
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
}));
vi.mock('../request-wake.js', () => ({ requestWake: vi.fn().mockResolvedValue(true) }));
vi.mock('./transcription.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./transcription.js')>()),
  transcribeAudio: vi.fn(),
}));

import { initTestDb, closeDb, runMigrations, createAgentGroup } from '../db/index.js';
import { createMessagingGroup, createMessagingGroupAgent } from '../db/messaging-groups.js';
import { engineEvents } from '../engine/events.js';
import { routeInbound, setSenderResolver } from '../router.js';
import { requestWake } from '../request-wake.js';
import { inboundDbPath } from '../mailbox/sqlite/paths.js';
import { resolveSession } from '../session-manager.js';
import type { InboundEvent } from '../channels/adapter.js';

import { claimMedia } from './reservation.js';
import { transcribeAudio, VOICE_TRANSCRIPTION_FAILED } from './transcription.js';
import { setVoiceHistoryPolicy } from './voice-history.js';

const now = () => new Date().toISOString();
const heard: string[] = [];
let off: () => void;
let sender: string | null;
let seq = 0;
let room = '';

// One resolver per process; tests steer it through `sender`.
setSenderResolver(async () => sender);

async function wire(agent: string, pattern: string, ignored: 'drop' | 'accumulate') {
  await createAgentGroup({ id: agent, name: agent, folder: agent, agent_provider: null, created_at: now() });
  await createMessagingGroupAgent({
    id: 'mga-' + agent,
    messaging_group_id: 'mg',
    agent_group_id: agent,
    engage_mode: 'pattern',
    engage_pattern: pattern,
    sender_scope: 'all',
    ignored_message_policy: ignored,
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });
}

function voice(id: string, extra: Partial<InboundEvent['message']> = {}, text = ''): InboundEvent {
  return {
    channelType: 'discord',
    platformId: room,
    threadId: null,
    message: {
      id,
      kind: 'chat',
      timestamp: now(),
      content: JSON.stringify({
        text,
        attachments: [
          { type: 'audio', name: 'v.ogg', mimeType: 'audio/ogg', data: Buffer.from('made up').toString('base64') },
        ],
      }),
      ...extra,
    },
  };
}

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  // A fresh room per test: settled transcriptions are shared by address.
  room = 'discord:room-' + ++seq;
  await createMessagingGroup({
    id: 'mg',
    channel_type: 'discord',
    platform_id: room,
    name: 'Room',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  sender = 'discord:u1';
  setVoiceHistoryPolicy(() => true);
  heard.length = 0;
  off = engineEvents.on('inbound.transcribed', ({ text }) => void heard.push(text));
  vi.mocked(transcribeAudio).mockResolvedValue('see you at nine');
});

afterEach(async () => {
  off();
  setVoiceHistoryPolicy(null);
  vi.mocked(transcribeAudio).mockReset();
  vi.mocked(requestWake).mockClear();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('voice history', () => {
  it.each(['drop', 'accumulate'] as const)(
    'transcribes an unaddressed message without waking (%s)',
    async (ignored) => {
      await wire('ag-a', 'hey bot', ignored);
      await routeInbound(voice('m1'));
      await vi.waitFor(() => expect(heard).toEqual(['[Voice: see you at nine]']));
      expect(transcribeAudio).toHaveBeenCalledOnce();
      expect(requestWake).not.toHaveBeenCalled();
    },
  );

  it('shares one transcription between agents in a channel and history', async () => {
    await wire('ag-a', '.', 'drop');
    await wire('ag-b', '.', 'drop');
    await routeInbound(voice('m1'));
    await vi.waitFor(() => expect(heard).toEqual(['[Voice: see you at nine]']));
    expect(transcribeAudio).toHaveBeenCalledOnce();
    for (const agent of ['ag-a', 'ag-b']) {
      const { session } = await resolveSession(agent, 'mg', null, 'shared');
      const db = new Database(inboundDbPath(agent, session.id), { readonly: true });
      const row = db.prepare('SELECT content FROM messages_in').get() as { content: string };
      db.close();
      expect(JSON.parse(row.content).attachments[0].transcript).toBe('see you at nine');
    }
  });

  it('does nothing outside an opted-in chat, and nothing without a policy', async () => {
    await wire('ag-a', 'hey bot', 'accumulate');
    setVoiceHistoryPolicy(() => false);
    await routeInbound(voice('m1'));
    setVoiceHistoryPolicy(null);
    await routeInbound(voice('m2'));
    await settle();
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
  });

  it('ignores bots, self echoes and backfill', async () => {
    await wire('ag-a', 'hey bot', 'drop');
    await routeInbound(voice('m1', { isBotMessage: true }));
    await routeInbound(voice('m2', { isSelfMessage: true }));
    await routeInbound(voice('m3', { isBackfill: true }));
    await settle();
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
  });

  it('notes a failure, an unverified sender, a late arrival and the per-sender limit', async () => {
    await wire('ag-a', 'hey bot', 'drop');
    vi.mocked(transcribeAudio).mockResolvedValueOnce(VOICE_TRANSCRIPTION_FAILED);
    await routeInbound(voice('m1'));
    await vi.waitFor(() => expect(heard).toEqual(['[Voice message not transcribed: transcription failed]']));
    sender = null;
    await routeInbound(voice('m2'));
    sender = 'discord:u1';
    await routeInbound(voice('m3', { timestamp: new Date(Date.now() - 3_600_000).toISOString() }));
    for (const id of ['m4', 'm5', 'm6', 'm7']) await routeInbound(voice(id));
    await vi.waitFor(() => expect(heard).toHaveLength(7));
    expect(heard).toContain('[Voice message not transcribed: the sender could not be verified]');
    expect(heard).toContain('[Voice message not transcribed: it arrived late]');
    expect(heard).toContain('[Voice message not transcribed: rate limit reached]');
    expect(transcribeAudio).toHaveBeenCalledTimes(4);
  });

  it('keeps different audio under the same id apart', async () => {
    await wire('ag-a', 'hey bot', 'drop');
    vi.mocked(transcribeAudio).mockImplementation(async (buffer) => buffer.toString());
    const other = voice('m1');
    other.message.content = (other.message.content as string).replace(
      Buffer.from('made up').toString('base64'),
      Buffer.from('other').toString('base64'),
    );
    await routeInbound(voice('m1'));
    await routeInbound(other);
    await vi.waitFor(() => expect(heard).toEqual(['[Voice: made up]', '[Voice: other]']));
  });

  it('does not hold up routing on a slow provider', async () => {
    await wire('ag-a', 'hey bot', 'accumulate');
    let finish!: (text: string) => void;
    vi.mocked(transcribeAudio).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    await routeInbound(voice('m1'));
    expect(heard).toEqual([]);
    finish('late words');
    await vi.waitFor(() => expect(heard).toEqual(['[Voice: late words]']));
  });

  it('never repeats a message claimed by an earlier process', async () => {
    await wire('ag-a', 'hey bot', 'drop');
    const work = {
      agentGroupId: 'history',
      sessionId: 's',
      messageId: 'm1',
      channelType: 'discord',
      senderId: 'discord:u1',
      units: 1,
      replayKey: [
        'voice',
        'discord',
        room,
        'm1',
        createHash('sha256').update(createHash('sha256').update('made up').digest()).digest('hex'),
      ],
    };
    expect(claimMedia(TEST_DIR, work)).toBe('reserved');
    await routeInbound(voice('m1'));
    await settle();
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
  });
});
