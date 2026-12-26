import { expect, it, vi } from 'vitest';
import type { ChannelAdapter, ChannelSetup } from '../channels/adapter.js';
import type { ResponseOutcome } from '../response-registry.js';

const { order, routed, responses, setups, delivery, channelAdapter } = vi.hoisted(() => ({
  delivery: { current: undefined as unknown },
  channelAdapter: { deliver: vi.fn(async () => 'sent-card') },
  order: [] as string[],
  routed: vi.fn(),
  responses: vi.fn(async (): Promise<ResponseOutcome> => 'ignored'),
  setups: [] as ChannelSetup[],
}));
vi.mock('../circuit-breaker.js', () => ({ enforceStartupBackoff: async () => {}, resetCircuitBreaker: () => {} }));
vi.mock('../db/connection.js', () => ({ initDb: async () => ({}) }));
vi.mock('../db/messaging-groups.js', () => ({
  getMessagingGroupByPlatform: async (channel_type: string, platform_id: string, instance: string) => ({
    id: 'fixture-owner',
    channel_type,
    platform_id,
    instance,
  }),
}));
vi.mock('../db/migrations/index.js', () => ({ runMigrations: async () => order.push('migrations') }));
vi.mock('../backfill-container-configs.js', () => ({ backfillContainerConfigs: async () => {} }));
vi.mock('../container-runner.js', () => ({
  adoptRunningSessions: async () => {
    expect(routed).not.toHaveBeenCalled();
    order.push('adopt');
  },
  abortGatewaySessionObservers: async () => order.push('gateway-detach'),
  resumeGatewaySessionAdmission: vi.fn(),
  stopGatewaySessionsForUnavailability: vi.fn(),
}));
vi.mock('../gateway-approval-coordinator.js', () => ({
  startGatewayApprovalCoordinator: async () => order.push('gateway-ready'),
  stopGatewayApprovalCoordinator: async () => order.push('gateway-stop'),
}));
vi.mock('../gateway-availability.js', () => ({ startGatewayAvailabilityMonitor: async () => () => {} }));
vi.mock('../drivers/index.js', () => ({ getSessionDriver: () => ({ ensureReady: async () => order.push('ready') }) }));
vi.mock('../host-instance.js', () => ({
  startHostInstanceLease: async () => order.push('lease-start'),
  stopHostInstanceLease: async () => order.push('lease-stop'),
}));
vi.mock('../delivery.js', () => ({
  startActiveDeliveryPoll: () => order.push('delivery-start'),
  startSweepDeliveryPoll: () => {},
  setDeliveryAdapter: (adapter: unknown) => {
    delivery.current = adapter;
  },
  stopDeliveryPolls: () => order.push('delivery-stop'),
}));
vi.mock('../host-sweep.js', () => ({
  startHostSweep: () => order.push('sweep-start'),
  stopHostSweep: () => order.push('sweep-stop'),
}));
vi.mock('../router.js', () => ({
  routeInbound: async (event: unknown) => routed(event),
  routeAdapterInbound: async (event: unknown, receiver?: string) => routed(event, receiver),
}));
vi.mock('../channels/channel-registry.js', () => ({
  initChannelAdapters: async (factory: (adapter: ChannelAdapter) => ChannelSetup) => {
    const setup = factory({ channelType: 'discord', instance: 'bot-one' } as ChannelAdapter);
    setups.push(setup);
    void setup.onInbound('room', 'thread', {
      id: 'm1',
      kind: 'chat',
      content: { text: 'hello' },
      timestamp: '2026-09-25T12:00:00Z',
      isBackfill: true,
      receivingBotUserId: '123',
    });
    const telegram = factory({ channelType: 'telegram' } as ChannelAdapter);
    void telegram.onInbound('room', null, {
      id: 'm2',
      kind: 'chat-sdk',
      content: { receivingBotUserId: '999' },
      timestamp: '2026-09-25T12:00:00Z',
      receivingBotUserId: '123',
    });
    void telegram.onInboundEvent({
      channelType: 'telegram',
      platformId: 'room',
      threadId: null,
      message: {
        id: 'm3',
        kind: 'chat-sdk',
        timestamp: '2026-09-25T12:00:00Z',
        content: '{}',
        ...{ receivingBotUserId: '999' },
      },
    });
    await Promise.resolve();
    expect(routed).not.toHaveBeenCalled();
  },
  teardownChannelAdapters: async () => order.push('channels-stop'),
  getChannelAdapterExact: () => channelAdapter,
}));
vi.mock('../channels/chat-migration.js', () => ({ handleChatMigrated: async () => {} }));
vi.mock('../channels/index.js', () => ({}));
vi.mock('../modules/index.js', () => ({}));
vi.mock('../cli/commands/index.js', () => ({}));
vi.mock('../cli/delivery-action.js', () => ({}));
vi.mock('../cli/socket-server.js', () => ({
  startCliServer: async () => order.push('cli-start'),
  stopCliServer: async () => order.push('cli-stop'),
}));
vi.mock('../response-registry.js', () => ({ dispatchResponse: responses }));
vi.mock('../host-lifecycle.js', () => ({
  startHostModules: async ({ signal }: { signal: AbortSignal }) => {
    expect(signal.aborted).toBe(false);
    signal.addEventListener('abort', () => order.push('modules-abort'));
    order.push('modules-start');
  },
  stopHostModules: async () => order.push('modules-stop'),
}));
vi.mock('../modules/scheduling/migrate-legacy-series.js', () => ({ migrateLegacySeries: () => {} }));

it('the embedded boot owns a durable lease before adoption and releases it after stopping reconciliation', async () => {
  const { _bootForHost, _shutdownForHost } = await import('./host-boot.js');
  await _bootForHost({ managedSignals: false });
  await _bootForHost({ managedSignals: false });
  expect(order).toEqual([
    'migrations',
    'ready',
    'lease-start',
    'gateway-ready',
    'adopt',
    'modules-start',
    'delivery-start',
    'sweep-start',
    'cli-start',
  ]);
  expect(routed).toHaveBeenCalledWith(
    expect.objectContaining({ instance: 'bot-one', message: expect.objectContaining({ isBackfill: true }) }),
    undefined,
  );
  expect(routed.mock.calls[1][0].message).not.toHaveProperty('receivingBotUserId');
  expect(routed).toHaveBeenCalledWith(expect.objectContaining({ channelType: 'telegram' }), '123');
  expect(routed).toHaveBeenCalledWith(expect.objectContaining({ message: expect.objectContaining({ id: 'm3' }) }));
  // The click's outcome reaches the bridge, so it can show what the host did.
  responses.mockResolvedValueOnce('accepted');
  await expect(
    setups[0].onAction('approval', 'approve', 'user', { messageId: 'card', platformId: 'room', threadId: 'thread' }),
  ).resolves.toBe('accepted');
  expect(responses).toHaveBeenCalledWith(
    expect.objectContaining({ instance: 'bot-one', messageId: 'card', platformId: 'room', threadId: 'thread' }),
  );
  await _shutdownForHost('test');
  expect(order).toEqual(expect.arrayContaining(['modules-abort', 'gateway-stop', 'gateway-detach', 'modules-stop']));
  expect(order.filter((step) => step === 'cli-start')).toHaveLength(1);
  expect(order.indexOf('cli-stop')).toBeLessThan(order.indexOf('gateway-stop'));
  expect(order.indexOf('gateway-stop')).toBeLessThan(order.indexOf('modules-stop'));
  expect(order.slice(-4)).toEqual(['delivery-stop', 'sweep-stop', 'lease-stop', 'channels-stop']);
});

it('observes question cards and terminal edits as readable history, not blank text', async () => {
  const { _bootForHost, _shutdownForHost } = await import('./host-boot.js');
  const { engineEvents } = await import('./events.js');
  const observed = vi.fn();
  const off = engineEvents.on('channel.outbound_observed', observed);
  await _bootForHost({ managedSignals: false });
  const adapter = delivery.current as { deliver: (...args: unknown[]) => Promise<unknown> };
  try {
    await adapter.deliver(
      'discord',
      'discord:@me:room',
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'ask_question',
        title: '📣 Bot mentioned in new channel',
        question: 'Connect Gaming?',
        options: [
          { label: 'Choose existing agent', value: 'choose' },
          { label: 'Ignore', value: 'reject' },
        ],
      }),
    );
    expect(observed).toHaveBeenLastCalledWith(
      expect.objectContaining({
        operation: 'send',
        instance: 'discord',
        messagingGroupId: 'fixture-owner',
        messageId: 'sent-card',
        text: '📣 Bot mentioned in new channel\n\nConnect Gaming?\nOptions: Choose existing agent, Ignore',
      }),
    );
    await adapter.deliver(
      'discord',
      'discord:@me:room',
      null,
      'chat-sdk',
      JSON.stringify({
        operation: 'edit',
        messageId: 'sent-card',
        terminalCard: { title: 'Choose an agent', question: 'Which agent?', resolution: 'Degenerates by Teddy' },
      }),
    );
    expect(observed).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: 'edit', text: 'Choose an agent\n\nWhich agent?\n\nDegenerates by Teddy' }),
    );
    expect(observed.mock.lastCall?.[0]).not.toHaveProperty('plainText');
    await adapter.deliver(
      'discord',
      'discord:@me:room',
      null,
      'chat-sdk',
      JSON.stringify({ text: 'fallback', markdown: '**shown**' }),
    );
    expect(observed).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: 'send', text: '**shown**', plainText: true }),
    );
    expect(observed.mock.lastCall?.[0]).not.toHaveProperty('files');
    const files = [{ filename: 'chart.png', data: Buffer.from('png') }];
    await adapter.deliver(
      'discord',
      'discord:@me:room',
      null,
      'chat-sdk',
      JSON.stringify({ text: 'Here it is', files: ['chart.png'] }),
      files,
    );
    expect(observed).toHaveBeenLastCalledWith(
      expect.objectContaining({ operation: 'send', messageId: 'sent-card', files }),
    );
    // A split send is observed part by part, not once under the first id, and
    // the delivery id reaches the bridge so a retry can resume.
    observed.mockClear();
    channelAdapter.deliver.mockImplementationOnce((async (...args: unknown[]) => {
      const message = args[2] as import('../channels/adapter.js').OutboundMessage;
      expect(message.deliveryId).toBe('session:out-1');
      for (const [index, messageId] of ['head', 'tail'].entries())
        message.onPartPosted?.({ index, messageId, text: messageId, postedAt: `2026-12-26T00:00:0${index}Z` });
      return 'head';
    }) as never);
    await adapter.deliver(
      'discord',
      'discord:@me:room',
      null,
      'chat-sdk',
      JSON.stringify({ text: 'head tail' }),
      files,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'session:out-1',
    );
    expect(observed.mock.calls.map(([e]) => [e.messageId, e.text, e.ts, !!e.files, e.messagingGroupId])).toEqual([
      ['head', 'head', '2026-12-26T00:00:00Z', true, 'fixture-owner'],
      ['tail', 'tail', '2026-12-26T00:00:01Z', false, 'fixture-owner'],
    ]);
  } finally {
    off();
    await _shutdownForHost('test');
  }
});

it('logs channel metadata with a hashed id only — no raw JID, no group name', async () => {
  const { _bootForHost } = await import('./host-boot.js');
  const { setLogIdHasher } = await import('../log-id.js');
  const { engineEvents } = await import('./events.js');
  await _bootForHost({ managedSignals: false });
  const jid = '120363012345678901@g.us';
  setLogIdHasher((raw) => (raw === jid ? 'abcdef0123' : 'other'));
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  });
  const emitted = vi.fn();
  const off = engineEvents.on('channel.metadata', emitted);
  try {
    setups[0].onMetadata(jid, 'Secret Family Group', true);
  } finally {
    spy.mockRestore();
    off();
    setLogIdHasher(undefined);
  }
  const line = writes.find((w) => w.includes('Channel metadata discovered'));
  expect(line).toBeDefined();
  expect(line).toContain('abcdef0123');
  expect(line).not.toContain('120363012345678901');
  expect(line).not.toContain('Secret Family Group');
  // The engine event still carries the raw id for host inventory.
  expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ platformId: jid, name: 'Secret Family Group' }));
});
