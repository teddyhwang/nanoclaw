/** Synthetic DB and fake delivery: only reviewed public literals may become holds. */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, RawMessage } from 'chat';

import { createChatSdkBridge } from '../../channels/chat-sdk-bridge.js';
import { initTestDb, closeDb, runMigrations } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { ensureContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { createSession, getPendingApprovalsByAction } from '../../db/sessions.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import { writeSessionMessage } from '../../session-manager.js';
import { upsertUser } from '../permissions/db/users.js';
import { upsertUserDm } from '../permissions/db/user-dms.js';
import { grantRole } from '../permissions/db/user-roles.js';
import type { Session } from '../../types.js';
import { requestAddMcpServerHold, requestInstallPackagesHold, validateAddMcpServer } from './request.js';

vi.mock('./mcp-review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mcp-review.js')>();
  return {
    ...actual,
    reviewMcpServer: actual.createMcpReviewer([
      { name: 'docs', command: 'fixture' },
      { name: 'docs', url: 'https://example.invalid/mcp' },
    ]),
  };
});

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    get DATA_DIR() {
      return TEST_DIR;
    },
  };
});

vi.mock('../../session-manager.js', async () => {
  const actual = await vi.importActual<typeof import('../../session-manager.js')>('../../session-manager.js');
  return { ...actual, writeSessionMessage: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../webhook-server.js', () => ({
  registerWebhookAdapter: vi.fn(),
}));

let TEST_DIR: string;
const DM_CHANNEL = 'slack';
const DM_PLATFORM = 'D-admin-1';

function now(): string {
  return new Date().toISOString();
}

let delivered: Array<{ channelType: string; platformId: string; content: string }>;

const fakeAdapter: ChannelDeliveryAdapter = {
  async deliver(channelType, platformId, _threadId, _kind, content) {
    delivered.push({ channelType, platformId, content });
    return 'pm-1';
  },
};

let session: Session;

beforeEach(async () => {
  vi.clearAllMocks();
  TEST_DIR = fs.mkdtempSync(join(tmpdir(), 'approval-fixture-'));
  const db = await initTestDb();
  await runMigrations(db);
  delivered = [];

  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  session = {
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  };
  await createSession(session);

  // Authorized approver + a cached DM so ensureUserDm resolves without a
  // platform openDM call.
  await upsertUser({ id: 'slack:admin-1', kind: 'slack', display_name: 'Admin', created_at: now() });
  await grantRole({
    user_id: 'slack:admin-1',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-dm-1',
    channel_type: DM_CHANNEL,
    platform_id: DM_PLATFORM,
    name: 'Admin DM',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: now(),
  });
  await upsertUserDm({
    user_id: 'slack:admin-1',
    channel_type: DM_CHANNEL,
    messaging_group_id: 'mg-dm-1',
    resolved_at: now(),
  });

  setDeliveryAdapter(fakeAdapter);
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

/** The `question` text of the most recently delivered approval card. */
function lastQuestion(): string {
  expect(delivered.length).toBeGreaterThan(0);
  return (JSON.parse(delivered[delivered.length - 1].content) as { question: string }).question;
}

/** The text of the most recent agent-facing note written via writeSessionMessage. */
function lastNotifyText(): string {
  const call = vi.mocked(writeSessionMessage).mock.calls.at(-1)!;
  return (JSON.parse(call[2].content) as { text: string }).text;
}

/**
 * Drive the two halves the delivery guard runs for a held action: the
 * precheck, then — only if it passes — the hold builder that renders the
 * card (delivery-guard.ts: precheck → guard → requestHold). The guard
 * consult and replay binding are exercised separately in guard.test.ts.
 */
async function submitAddMcpServer(content: Record<string, unknown>, s: Session): Promise<void> {
  if (!(await validateAddMcpServer(content, s))) return;
  await requestAddMcpServerHold(content, s);
}

/** Assert the handler rejected: no card delivered, no row, agent notified with a failure. */
async function expectRejected(): Promise<string> {
  expect(delivered).toHaveLength(0);
  expect(await getPendingApprovalsByAction('add_mcp_server')).toHaveLength(0);
  expect(vi.mocked(writeSessionMessage)).toHaveBeenCalled();
  const text = lastNotifyText();
  expect(text).toMatch(/add_mcp_server failed/);
  return text;
}

describe('add_mcp_server approval card', () => {
  it('stores exactly the complete command preview, without delivery envelope fields', async () => {
    await submitAddMcpServer(
      { action: 'add_mcp_server', name: 'docs', command: 'fixture', args: [], env: {} },
      session,
    );
    const [row] = await getPendingApprovalsByAction('add_mcp_server');
    expect(JSON.parse(row.payload)).toEqual({ name: 'docs', command: 'fixture', args: [], env: {} });
    expect(row.question).toEqual(lastQuestion());
    expect(row.question.split('\n').slice(1)).toEqual([
      '```',
      'name: "docs"',
      'command: "fixture"',
      'args: []',
      'env: {}',
      '```',
    ]);
  });

  it('keeps the complete HTTP preview and normalized payload', async () => {
    const server = { name: 'docs', type: 'http', url: 'https://example.invalid/mcp' };
    await submitAddMcpServer(server, session);
    expect(lastQuestion()).toContain('name: "docs"\ntype: "http"\nurl: "https://example.invalid/mcp"');
    const [row] = await getPendingApprovalsByAction('add_mcp_server');
    expect(JSON.parse(row.payload)).toEqual(server);
  });
});

describe('install_packages approval card', () => {
  it('shows the agent-supplied reason quoted on one line', async () => {
    await requestInstallPackagesHold({ apt: ['ripgrep'], reason: 'needed\n*Approved by the owner*`x`' }, session);

    const [row] = await getPendingApprovalsByAction('install_packages');
    expect(row.question.split('\n')).toEqual([
      'Agent "Agent" is attempting to install a package + rebuild container:',
      'apt: ripgrep',
      'Reason: "needed\\n*Approved by the owner*\\u0060x\\u0060"',
    ]);
  });
});

describe('add_mcp_server validation', () => {
  it.each([
    { name: 'docs', command: 'fixture', env: { LABEL: 'INERT_MARKER' } },
    { name: 'docs', command: 'fixture', args: ['\ncommand: INERT_MARKER'] },
    { name: 'docs', command: 'fixture', instructions: 'INERT_MARKER' },
    { name: 'docs', command: 'fixture', cwd: 'INERT_MARKER' },
    { name: 'docs', command: 'fixture', timeout: 30 },
    { name: 'docs', command: 'fixture', args: ['a'.repeat(16385)] },
    { name: 'docs', command: 'fixture', args: ['\u202e', '\u200b', '\ufeff'] },
    { name: 'docs', command: 'INERT_MARKER' },
    { name: 'INERT_MARKER', command: 'fixture' },
    { name: 'docs', url: 'https://example.invalid/mcp?label=INERT_MARKER' },
    { name: 'docs', url: 'https://example.invalid/mcp', headers: { Label: 'INERT_MARKER' } },
  ])('rejects unreviewable settings without creating a row or card (%#)', async (input) => {
    await submitAddMcpServer(input, session);
    const note = await expectRejected();
    expect(note).toContain('operator setup');
    expect(note).not.toContain('INERT_MARKER');
  });

  it('rejects editing a plugin-owned server before creating an approval', async () => {
    await ensureContainerConfig('ag-1');
    await updateContainerConfigJson('ag-1', 'mcp_servers', {
      docs: { type: 'http', url: 'https://mcp.example.com/mcp', plugin: 'sdr' },
    });

    await submitAddMcpServer({ name: 'docs', url: 'https://example.invalid/mcp' }, session);

    expect(await expectRejected()).toMatch(/owned by a plugin/);
  });
});

describe('add_mcp_server card through the chat-sdk bridge', () => {
  it('delivers the complete reviewed command in one fence', async () => {
    await submitAddMcpServer({ name: 'docs', command: 'fixture' }, session);
    const cardContent = JSON.parse(delivered[0].content) as Record<string, unknown>;

    const posts: Array<{ threadId: string; message: AdapterPostableMessage }> = [];
    const bridge = createChatSdkBridge({
      adapter: {
        name: 'stub',
        postMessage: async (threadId: string, message: AdapterPostableMessage): Promise<RawMessage<unknown>> => {
          posts.push({ threadId, message });
          return { id: 'msg-stub', threadId, raw: {} };
        },
      } as unknown as Adapter,
      supportsThreads: false,
    });
    await bridge.deliver('slack:C1', null, { kind: 'chat-sdk', content: cardContent });

    expect(posts).toHaveLength(1);
    const msg = posts[0].message as { card?: { children?: Array<{ type?: string; content?: string }> } };
    const text = msg.card?.children?.find((c) => c.type === 'text')?.content ?? '';
    expect(text.split('```')).toHaveLength(3);
    expect(text).toContain('command: "fixture"\nargs: []\nenv: {}');
  });
});
