/** Exercise real embedded boot order, permission registration, routing and
 * session storage. No network adapters, background loops or Docker. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createNanoClawHost } from './host.js';
import { closeDb, createAgentGroup, createMessagingGroup, createMessagingGroupAgent } from '../db/index.js';
import { findSession } from '../db/sessions.js';
import { routeInbound } from '../router.js';
import { createUser } from '../modules/permissions/db/users.js';
import { addMember } from '../modules/permissions/db/agent-group-members.js';

vi.mock('../channels/index.js', () => ({}));
vi.mock('../cli/commands/index.js', () => ({}));
vi.mock('../cli/delivery-action.js', () => ({}));
vi.mock('../cli/socket-server.js', () => ({ startCliServer: vi.fn(), stopCliServer: vi.fn() }));
vi.mock('../modules/index.js', async () => {
  await import('../modules/permissions/index.js');
  return {};
});
vi.mock('../db/connection.js', async (original) => {
  const actual = await original<typeof import('../db/connection.js')>();
  return { ...actual, initDb: () => actual.initTestDb() };
});
vi.mock('../backfill-container-configs.js', () => ({ backfillContainerConfigs: vi.fn() }));
vi.mock('../host-instance.js', () => ({ startHostInstanceLease: vi.fn(), stopHostInstanceLease: vi.fn() }));
vi.mock('../drivers/index.js', () => ({ getSessionDriver: () => ({}) }));
vi.mock('../circuit-breaker.js', () => ({ enforceStartupBackoff: vi.fn(), resetCircuitBreaker: vi.fn() }));
vi.mock('../gateway-approval-coordinator.js', () => ({
  startGatewayApprovalCoordinator: vi.fn(),
  stopGatewayApprovalCoordinator: vi.fn(),
}));
vi.mock('../gateway-availability.js', () => ({ startGatewayAvailabilityMonitor: () => () => {} }));
vi.mock('../host-lifecycle.js', () => ({ startHostModules: vi.fn(), stopHostModules: vi.fn() }));
vi.mock('../host-sweep.js', () => ({ startHostSweep: vi.fn(), stopHostSweep: vi.fn() }));
vi.mock('../modules/scheduling/migrate-legacy-series.js', () => ({ migrateLegacySeries: vi.fn() }));
vi.mock('../delivery.js', async (original) => ({
  ...(await original<typeof import('../delivery.js')>()),
  startActiveDeliveryPoll: vi.fn(),
  startSweepDeliveryPoll: vi.fn(),
  stopDeliveryPolls: vi.fn(),
}));
vi.mock('../container-runner.js', () => ({
  wakeContainer: vi.fn(async () => true),
  isContainerRunning: () => false,
  getActiveContainerCount: () => 0,
  adoptRunningSessions: vi.fn(),
  abortGatewaySessionObservers: vi.fn(),
  resumeGatewaySessionAdmission: vi.fn(),
  stopGatewaySessionsForUnavailability: vi.fn(),
}));

it('preserves denials from a host plugin registered before permissions and from the core gate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-gates-'));
  const checked: (string | null)[] = [];
  const host = await createNanoClawHost({
    managedSignals: false,
    paths: { dataDir: dir, groupsDir: path.join(dir, 'groups') },
    plugins: [
      {
        name: 'fixture-allowlist',
        register({ router }) {
          router.addAccessGate((_event, id) => {
            checked.push(id);
            return id === 'testchat:blocked' ? { allowed: false, reason: 'not listed' } : { allowed: true };
          });
        },
      },
    ],
  });
  try {
    await host.start();
    const created_at = new Date().toISOString();
    await createAgentGroup({ id: 'ag', name: 'Agent', folder: 'fixture', agent_provider: null, created_at });
    await createMessagingGroup({
      id: 'mg',
      channel_type: 'testchat',
      platform_id: 'room',
      name: 'Room',
      is_group: 1,
      unknown_sender_policy: 'strict',
      created_at,
    });
    await createMessagingGroupAgent({
      id: 'wire',
      messaging_group_id: 'mg',
      agent_group_id: 'ag',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'accumulate',
      session_mode: 'shared',
      priority: 0,
      created_at,
    });
    for (const id of ['testchat:blocked', 'testchat:allowed']) {
      await createUser({ id, kind: 'testchat', display_name: null, created_at });
      await addMember({ user_id: id, agent_group_id: 'ag', added_by: null, added_at: created_at });
    }
    const inbound = (id: string) =>
      routeInbound({
        channelType: 'testchat',
        platformId: 'room',
        threadId: null,
        message: {
          id,
          kind: 'chat-sdk',
          content: JSON.stringify({ sender: 'allowed', author: { userId: id }, text: 'fixture message' }),
          timestamp: created_at,
          isMention: true,
          isGroup: true,
        },
      });
    await inbound('blocked');
    expect(checked).toEqual(['testchat:blocked']);
    expect(await findSession('mg', null)).toBeUndefined();
    await inbound('not-a-member');
    expect(await findSession('mg', null)).toBeUndefined();
    await inbound('allowed');
    expect((await findSession('mg', null))?.agent_group_id).toBe('ag');
  } finally {
    await host.stop();
    await closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
