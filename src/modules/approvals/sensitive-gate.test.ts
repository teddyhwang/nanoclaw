/**
 * Phase 1 — engine-side sensitive-action gate decision.
 *
 * Covers the bridge-decides orchestrator `decideSensitiveGate()`:
 *   - fail-closed on every resolution miss (no agent group / no active
 *     session / no originating chat) — NEVER a silent allow;
 *   - actor-id namespacing matches clicker-auth (prefix only when no `:`);
 *   - live `(session, actor)` grant short-circuits to allow + bumps
 *     last_used_at; expired grant (past the 30-min hard cap) does not;
 *   - an unclassified call ⇒ require_confirmation, and a Confirm/Cancel
 *     card is delivered in-channel with the actor woven in and
 *     `{integration,tool,groupFolder,actorId}` on the row;
 *   - the pure policy over the dashboard-supplied classification
 *     (write/external/destructive any chat; pii-read public only;
 *     unclassified fail-closed).
 *
 * container-runner + session-manager are mocked (requestConfirmation's
 * notify path can reach them); a stub delivery adapter captures the card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wakeContainer = vi.fn(async (..._args: unknown[]) => {});
const writeSessionMessage = vi.fn(async (..._args: unknown[]) => {});

vi.mock('../../container-runner.js', () => ({
  wakeContainer: (...args: unknown[]) => wakeContainer(...args),
}));
vi.mock('../../session-manager.js', () => ({
  writeSessionMessage: (...args: unknown[]) => writeSessionMessage(...args),
}));
vi.mock('../typing/index.js', () => ({
  setTypingAdapter: vi.fn(),
  startTypingRefresh: vi.fn(),
  stopTypingRefresh: vi.fn(),
}));

import { createAgentGroup, closeDb, initTestDb, runMigrations } from '../../db/index.js';
import {
  ensureContainerConfig,
  getSensitiveGateMode,
  updateContainerConfigScalars,
} from '../../db/container-configs.js';
import { createSession, getConfirmationGrant, upsertConfirmationGrant } from '../../db/sessions.js';
import { createMessagingGroup } from '../../db/messaging-groups.js';
import { setDeliveryAdapter, type ChannelDeliveryAdapter } from '../../delivery.js';
import {
  decideSensitiveGate,
  checkSensitiveGateWithoutPrompt,
  namespaceActorId,
  evaluatePolicy,
  parseCallClassification,
  HARD_TTL_MS,
} from './sensitive-gate.js';

function now(): string {
  return new Date().toISOString();
}

const AG = 'ag-gate';
const FOLDER = 'gate-folder';
const SESSION = 'sess-gate';
const MG_PUBLIC = 'mg-pub';

const delivered: Array<{ channelType: string; platformId: string; body: string }> = [];
const stubAdapter: ChannelDeliveryAdapter = {
  async deliver(channelType, platformId, _threadId, _format, body) {
    delivered.push({ channelType, platformId, body });
    return `pmid-${delivered.length}`;
  },
};

async function seedGroupAndSession(isGroup: 0 | 1, withChat = true): Promise<void> {
  await createAgentGroup({ id: AG, name: 'Gate', folder: FOLDER, agent_provider: null, created_at: now() });
  await createMessagingGroup({
    id: MG_PUBLIC,
    channel_type: 'discord',
    platform_id: 'chan-x',
    name: 'C',
    is_group: isGroup,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await createSession({
    id: SESSION,
    agent_group_id: AG,
    messaging_group_id: withChat ? MG_PUBLIC : null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'idle',
    last_active: now(),
    created_at: now(),
  });
}

beforeEach(async () => {
  const db = await initTestDb();
  await runMigrations(db);
  wakeContainer.mockClear();
  writeSessionMessage.mockClear();
  delivered.length = 0;
  setDeliveryAdapter(stubAdapter);
});

afterEach(async () => {
  await closeDb();
});

describe('namespaceActorId — must match clicker-auth', async () => {
  it('prefixes channel only when the raw id has no colon', async () => {
    expect(namespaceActorId('discord', '1234567890')).toBe('discord:1234567890');
    // Already-namespaced (Teams 29:xxx, channel-prefixed @lid) passes through.
    expect(namespaceActorId('teams', '29:abc')).toBe('29:abc');
    expect(namespaceActorId('whatsapp', 'whatsapp:159@lid')).toBe('whatsapp:159@lid');
  });
});

describe('evaluatePolicy — ordered rules + fail-closed', async () => {
  const cls = (risk: 'read' | 'write' | 'external' | 'destructive', pii = false) => ({ risk, pii });
  it('unclassified call → require_confirmation', async () => {
    expect(evaluatePolicy({ classification: null, isPublicChannel: false })).toBe('require_confirmation');
    expect(evaluatePolicy({ classification: undefined, isPublicChannel: false })).toBe('require_confirmation');
  });
  it('write/external/destructive → require_confirmation in ANY chat; read non-pii → allow; pii read public-only', async () => {
    for (const risk of ['write', 'external', 'destructive'] as const) {
      expect(evaluatePolicy({ classification: cls(risk), isPublicChannel: false })).toBe('require_confirmation');
    }
    expect(evaluatePolicy({ classification: cls('read'), isPublicChannel: true })).toBe('allow');
    expect(evaluatePolicy({ classification: cls('read', true), isPublicChannel: false })).toBe('allow');
    expect(evaluatePolicy({ classification: cls('read', true), isPublicChannel: true })).toBe('require_confirmation');
  });
  it('parseCallClassification accepts only the exact bridge shape', async () => {
    expect(parseCallClassification({ risk: 'read', pii: false })).toEqual({ risk: 'read', pii: false });
    expect(parseCallClassification({ risk: 'external', pii: true })).toEqual({ risk: 'external', pii: true });
    expect(parseCallClassification({ risk: 'admin', pii: false })).toBeNull();
    expect(parseCallClassification({ risk: 'read' })).toBeNull();
    expect(parseCallClassification({ risk: 'read', pii: 'no' })).toBeNull();
    expect(parseCallClassification('read')).toBeNull();
    expect(parseCallClassification(null)).toBeNull();
  });
});

describe('decideSensitiveGate — fail-closed resolution', async () => {
  const base = {
    groupFolder: FOLDER,
    sessionId: SESSION,
    integration: 'google',
    tool: 'google_call',
    args: {},
    rawSenderId: '999',
  };

  it('no agent group → fail_closed, no card', async () => {
    const r = await decideSensitiveGate(base);
    expect(r.decision).toBe('fail_closed');
    expect(delivered).toHaveLength(0);
  });

  it('agent group but no active session → fail_closed', async () => {
    await createAgentGroup({ id: AG, name: 'G', folder: FOLDER, agent_provider: null, created_at: now() });
    const r = await decideSensitiveGate(base);
    expect(r.decision).toBe('fail_closed');
  });

  it('missing or cross-group session scope fails closed even for read calls', async () => {
    await seedGroupAndSession(1);
    const missing = await decideSensitiveGate({
      ...base,
      sessionId: undefined,
      classification: { risk: 'read', pii: false },
    });
    expect(missing.decision).toBe('fail_closed');
    await createAgentGroup({
      id: 'ag-other',
      name: 'Other',
      folder: 'other-folder',
      agent_provider: null,
      created_at: now(),
    });
    const wrongGroup = await decideSensitiveGate({ ...base, groupFolder: 'other-folder' });
    expect(wrongGroup.decision).toBe('fail_closed');
    expect(delivered).toHaveLength(0);
  });

  it('session with no originating chat → fail_closed (in-channel only)', async () => {
    await seedGroupAndSession(1, /* withChat */ false);
    const r = await decideSensitiveGate(base);
    expect(r.decision).toBe('fail_closed');
    expect(delivered).toHaveLength(0);
  });
});

describe('decideSensitiveGate — grant + policy path', async () => {
  const base = {
    groupFolder: FOLDER,
    sessionId: SESSION,
    integration: 'google',
    tool: 'google_call',
    args: {},
    rawSenderId: '777',
    senderDisplayName: 'Actor',
  };

  it('unclassified call, no grant → confirm + in-channel card with actor + row payload', async () => {
    await seedGroupAndSession(1);
    const r = await decideSensitiveGate(base);
    expect(r.decision).toBe('confirm');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].channelType).toBe('discord');
    expect(delivered[0].platformId).toBe('chan-x');
    const card = JSON.parse(delivered[0].body);
    if (r.decision === 'confirm') {
      expect(r.approvalId).toBe(card.questionId);
    }
    expect(card.type).toBe('ask_question');
    expect(card.options.map((o: { value: string }) => o.value)).toEqual(['confirm', 'cancel']);
    expect(card.question).toContain('Actor');
  });

  it('live grant → allow (live_grant), no card, last_used_at bumped', async () => {
    await seedGroupAndSession(1);
    const actorId = namespaceActorId('discord', '777'); // discord:777
    const t0 = new Date(Date.now() - 60_000).toISOString();
    await upsertConfirmationGrant(SESSION, actorId, t0);
    // A newer sibling thread must not steal this caller's grant/session.
    await createSession({
      id: 'sess-newer-thread',
      agent_group_id: AG,
      messaging_group_id: MG_PUBLIC,
      thread_id: 'other-thread',
      agent_provider: null,
      status: 'active',
      container_status: 'idle',
      last_active: now(),
      created_at: new Date(Date.now() + 1000).toISOString(),
    });
    const r = await decideSensitiveGate(base);
    expect(r).toEqual({ decision: 'allow', reason: 'live_grant' });
    expect(delivered).toHaveLength(0);
    const g = await getConfirmationGrant(SESSION, actorId);
    expect(g!.granted_at).toBe(t0); // hard cap unchanged
    expect(Date.parse(g!.last_used_at)).toBeGreaterThan(Date.parse(t0)); // bumped
  });

  it('grant past the 30-min hard cap → not live → confirm (re-prompts)', async () => {
    await seedGroupAndSession(1);
    const actorId = namespaceActorId('discord', '777');
    const stale = new Date(Date.now() - HARD_TTL_MS - 1000).toISOString();
    await upsertConfirmationGrant(SESSION, actorId, stale);
    const r = await decideSensitiveGate(base);
    expect(r.decision).toBe('confirm');
    expect(delivered).toHaveLength(1);
  });

  it('noninteractive requests keep policy allows but never submit a confirmation', async () => {
    await seedGroupAndSession(0);
    expect(await checkSensitiveGateWithoutPrompt(base)).toMatchObject({ decision: 'fail_closed' });
    expect(await checkSensitiveGateWithoutPrompt({ ...base, classification: { risk: 'read', pii: false } })).toEqual({
      decision: 'allow',
      reason: 'policy_allow',
    });
    expect(delivered).toHaveLength(0);
  });

  it('read-classified call, no grant → allow (policy_allow), no card', async () => {
    await seedGroupAndSession(0); // private chat
    const r = await decideSensitiveGate({ ...base, classification: { risk: 'read', pii: false } });
    expect(r).toEqual({ decision: 'allow', reason: 'policy_allow' });
    expect(delivered).toHaveLength(0);
  });
});

describe('Phase 5 — admin-controlled per-agent gate disable', async () => {
  const base = {
    groupFolder: FOLDER,
    sessionId: SESSION,
    integration: 'google',
    tool: 'google_call', // unclassified ⇒ would normally require_confirmation
    args: {},
    rawSenderId: '777',
    senderDisplayName: 'Actor',
  };

  it('getSensitiveGateMode: no config row ⇒ enforce (fail-safe)', async () => {
    await seedGroupAndSession(1);
    expect(await getSensitiveGateMode(AG)).toBe('enforce');
  });

  it('getSensitiveGateMode: NULL column ⇒ enforce; explicit enforce ⇒ enforce', async () => {
    await seedGroupAndSession(1);
    await ensureContainerConfig(AG); // row exists, sensitive_gate_mode NULL
    expect(await getSensitiveGateMode(AG)).toBe('enforce');
    await updateContainerConfigScalars(AG, { sensitive_gate_mode: 'enforce' });
    expect(await getSensitiveGateMode(AG)).toBe('enforce');
  });

  it('getSensitiveGateMode: any junk value ⇒ enforce (only literal "off" disables)', async () => {
    await seedGroupAndSession(1);
    await ensureContainerConfig(AG);
    // Simulate a bad/legacy value sneaking in — must still fail safe.
    await updateContainerConfigScalars(AG, {
      sensitive_gate_mode: 'disabled' as unknown as 'off',
    });
    expect(await getSensitiveGateMode(AG)).toBe('enforce');
  });

  it('mode unset ⇒ gate still runs (unclassified call ⇒ confirm + card)', async () => {
    await seedGroupAndSession(1);
    const r = await decideSensitiveGate(base);
    expect(r.decision).toBe('confirm');
    expect(delivered).toHaveLength(1);
  });

  it('mode "off" ⇒ allow with reason gate_disabled_by_admin, BEFORE policy, no card', async () => {
    await seedGroupAndSession(1);
    await ensureContainerConfig(AG);
    await updateContainerConfigScalars(AG, { sensitive_gate_mode: 'off' });
    // Call is unclassified — without the bypass this is a guaranteed confirm.
    const r = await decideSensitiveGate(base);
    expect(r).toEqual({ decision: 'allow', reason: 'gate_disabled_by_admin' });
    expect(delivered).toHaveLength(0); // short-circuited before requestConfirmation
  });

  it('mode "off" short-circuits even a write-classified tool (before policy eval)', async () => {
    await seedGroupAndSession(1); // public channel — a write here would always confirm
    await ensureContainerConfig(AG);
    await updateContainerConfigScalars(AG, { sensitive_gate_mode: 'off' });
    const r = await decideSensitiveGate({ ...base, classification: { risk: 'write', pii: false } });
    expect(r).toEqual({ decision: 'allow', reason: 'gate_disabled_by_admin' });
    expect(delivered).toHaveLength(0);
  });

  it('disable is keyed per agent group: an unresolvable folder still fail-closes', async () => {
    // No agent group seeded at all. 'off' cannot be reached because there
    // is no group to carry the setting — the resolution miss wins. Proves
    // the bypass requires a real, admin-configured group (not a forged or
    // missing folder).
    const r = await decideSensitiveGate({ ...base, groupFolder: 'no-such-folder' });
    expect(r.decision).toBe('fail_closed');
    expect(delivered).toHaveLength(0);
  });

  it('flipping "off" → "enforce" re-arms the gate on the next call', async () => {
    await seedGroupAndSession(1);
    await ensureContainerConfig(AG);
    await updateContainerConfigScalars(AG, { sensitive_gate_mode: 'off' });
    const off = await decideSensitiveGate(base);
    expect(off).toEqual({ decision: 'allow', reason: 'gate_disabled_by_admin' });
    await updateContainerConfigScalars(AG, { sensitive_gate_mode: 'enforce' });
    delivered.length = 0;
    const reenforced = await decideSensitiveGate(base);
    expect(reenforced.decision).toBe('confirm');
    expect(delivered).toHaveLength(1);
  });
});

describe('source-chat card routing — merged agent-shared groups (2026-06-15)', async () => {
  // A second, SIBLING channel in the same agent group — the chat the trigger
  // actually came from. The shared session is pinned to MG_PUBLIC (the
  // canonical channel), so without the source-coords stamp the card would
  // misroute to MG_PUBLIC's platform id (the boys-night → ai-friends bug).
  const SOURCE_CHANNEL = 'discord';
  const SOURCE_PLATFORM = 'chan-source';

  async function seedSiblingSource(): Promise<void> {
    await createMessagingGroup({
      id: 'mg-source',
      channel_type: SOURCE_CHANNEL,
      platform_id: SOURCE_PLATFORM,
      name: 'Source',
      is_group: 1,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
  }

  const base = {
    groupFolder: FOLDER,
    sessionId: SESSION,
    integration: 'google',
    tool: 'google_call', // unclassified ⇒ require_confirmation
    args: {},
    rawSenderId: '777',
    senderDisplayName: 'JCho',
  };

  it('delivers the card to the SOURCE chat, not the session canonical chat', async () => {
    await seedGroupAndSession(1); // session pinned to MG_PUBLIC (platform 'chan-x')
    await seedSiblingSource();
    const r = await decideSensitiveGate({
      ...base,
      sourceChannelType: SOURCE_CHANNEL,
      sourcePlatformId: SOURCE_PLATFORM,
    });
    expect(r.decision).toBe('confirm');
    expect(delivered).toHaveLength(1);
    // The card lands on the SOURCE channel, not the session's 'chan-x'.
    expect(delivered[0].platformId).toBe(SOURCE_PLATFORM);
    expect(delivered[0].platformId).not.toBe('chan-x');
  });

  it('falls back to the session chat when no source coords are supplied', async () => {
    await seedGroupAndSession(1);
    await seedSiblingSource();
    const r = await decideSensitiveGate(base); // no source coords
    expect(r.decision).toBe('confirm');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].platformId).toBe('chan-x'); // session canonical
  });

  it('falls back to the session chat when source coords resolve to no group', async () => {
    await seedGroupAndSession(1);
    // No sibling seeded — the source coords point at an unregistered chat.
    const r = await decideSensitiveGate({
      ...base,
      sourceChannelType: SOURCE_CHANNEL,
      sourcePlatformId: 'totally-unregistered',
    });
    expect(r.decision).toBe('confirm');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].platformId).toBe('chan-x'); // safe fallback
  });

  it('namespaces the actor with the SOURCE channel (grant keyed to source chat)', async () => {
    await seedGroupAndSession(1);
    await seedSiblingSource();
    // Pre-seed a live grant keyed by the SOURCE-namespaced actor id; the gate
    // must find it (proving it namespaced via the source channel), short-
    // circuiting to allow with NO card.
    await upsertConfirmationGrant(SESSION, namespaceActorId(SOURCE_CHANNEL, '777'), now());
    const r = await decideSensitiveGate({
      ...base,
      sourceChannelType: SOURCE_CHANNEL,
      sourcePlatformId: SOURCE_PLATFORM,
    });
    expect(r).toEqual({ decision: 'allow', reason: 'live_grant' });
    expect(delivered).toHaveLength(0);
  });
});
