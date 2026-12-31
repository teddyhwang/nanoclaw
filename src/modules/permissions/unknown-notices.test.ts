/**
 * Unknown senders and channels stay out, and an owner gets one plain message
 * each: not one per message, and not again after a restart.
 */
import fs from 'fs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { initTestDb, closeDb, getDb, runMigrations } from '../../db/index.js';
import '../../cli/resources/members.js';
import { dispatch } from '../../cli/dispatch.js';
import { parseArgv } from '../../cli/parse-argv.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import type { InboundEvent } from '../../channels/adapter.js';
import type { MessagingGroup } from '../../types.js';
import { createMessagingGroupAgent } from '../../db/messaging-groups.js';
import { upsertUser } from './db/users.js';
import { grantRole } from './db/user-roles.js';

// Mock container runner — prevent actual docker spawn.
vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

// Mock delivery adapter.
const deliverMock = vi.fn().mockResolvedValue('plat-msg-id');
vi.mock('../../delivery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../delivery.js')>()),
  getDeliveryAdapter: () => ({ deliver: deliverMock }),
}));

// Mock ensureUserDm — look up the owner's preconfigured DM row.
vi.mock('./user-dm.js', () => ({
  ensureUserDm: vi.fn(async (userId: string) => {
    const { getDb } = await import('../../db/connection.js');
    const row = await getDb().get(
      `SELECT mg.* FROM messaging_groups mg
           JOIN user_dms ud ON ud.messaging_group_id = mg.id
          WHERE ud.user_id = ?`,
      userId,
    );
    return row;
  }),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-unknown-notices' };
});

const TEST_DIR = '/tmp/nanoclaw-test-unknown-notices';

function now() {
  return new Date().toISOString();
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);

  await createAgentGroup({ id: 'ag-1', name: 'Andy', folder: 'andy', agent_provider: null, created_at: now() });

  await upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
  await grantRole({
    user_id: 'telegram:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-dm-owner',
    channel_type: 'telegram',
    platform_id: 'dm-owner',
    name: 'Owner DM',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await getDb().run(
    `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES (?, ?, ?, ?)`,
    'telegram:owner',
    'telegram',
    'mg-dm-owner',
    now(),
  );

  deliverMock.mockClear();
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

async function group(id: string, policy: MessagingGroup['unknown_sender_policy']): Promise<MessagingGroup> {
  const mg: MessagingGroup = {
    id,
    channel_type: 'telegram',
    platform_id: `chan-${id}`,
    instance: 'telegram',
    name: 'Club',
    is_group: 1,
    unknown_sender_policy: policy,
    created_at: now(),
  };
  await createMessagingGroup(mg);
  return mg;
}

function mention(mg: MessagingGroup, text: string): InboundEvent {
  return {
    channelType: mg.channel_type,
    platformId: mg.platform_id,
    threadId: null,
    message: {
      id: `msg-${text}`,
      kind: 'chat',
      timestamp: now(),
      isMention: true,
      isGroup: true,
      content: JSON.stringify({ senderId: 'stranger', sender: 'Stranger', senderName: 'Stranger', text }),
    },
  };
}

async function route(...events: InboundEvent[]): Promise<void> {
  const { routeInbound } = await import('../../router.js');
  for (const event of events) await routeInbound(event);
  await new Promise((r) => setTimeout(r, 100));
}

const sent = () => deliverMock.mock.calls.map((c) => JSON.parse(c[4] as string) as { type?: string; text: string });

describe('unknown channel', () => {
  it('stays out with one notice, not one per message or per later batch', async () => {
    await import('./index.js');
    const mg = await group('mg-new', 'request_approval');
    await route(mention(mg, 'one'), mention(mg, 'two'));
    await route(mention(mg, 'three'));

    expect(sent()).toHaveLength(1);
    expect(sent()[0].type).toBeUndefined();
    expect(sent()[0].text).toContain('Club');
    expect(sent()[0].text).toContain('Add chat');
    const wired = await getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM messaging_group_agents');
    expect(wired!.c).toBe(0);
  });
});

describe('unknown sender', () => {
  it('stays out with one notice saying how to add them', async () => {
    await import('./index.js');
    const mg = await group('mg-wired', 'request_approval');
    await createMessagingGroupAgent({
      id: 'mga-1',
      messaging_group_id: mg.id,
      agent_group_id: 'ag-1',
      engage_mode: 'mention',
      engage_pattern: null,
      sender_scope: 'known',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
    await route(mention(mg, 'one'), mention(mg, 'two'));

    expect(sent()).toHaveLength(1);
    // The command in the notice is runnable: the real launcher, and arguments the CLI accepts.
    const command = /`([^`]*bin\/ncl) (members add [^`]*)`/.exec(sent()[0].text)!;
    expect(fs.statSync(command[1]).mode & 0o111).not.toBe(0);
    expect(command[2]).toBe('members add --user telegram:stranger --group ag-1');
    const drop = await getDb().get<{ reason: string; message_count: number }>(
      'SELECT reason, message_count FROM unregistered_senders WHERE platform_id = ?',
      mg.platform_id,
    );
    expect(drop).toMatchObject({ reason: 'unknown_sender_request_approval', message_count: 2 });
    const members = () => getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM agent_group_members');
    expect((await members())!.c).toBe(0);
    const parsed = parseArgv(command[2].split(' '));
    const res = await dispatch({ id: 'r1', command: parsed.command, args: parsed.args }, { caller: 'host' });
    expect(res.ok).toBe(true);
    expect((await members())!.c).toBe(1);
  });
});
