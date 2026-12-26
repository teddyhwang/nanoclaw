/**
 * Internal boot shim for the embeddable host.
 *
 * Mirrors the body of `src/index.ts`'s `main()` so that
 * `createNanoClawHost().start()` boots the same way the standalone CLI does.
 * Kept in its own file so `src/index.ts` stays a thin entrypoint and the
 * boot sequence is reachable from both standalone and embedded contexts.
 *
 * NOT part of the public plugin API. Hosts should use `createNanoClawHost`.
 */
import { outboundHistory } from '../channels/outbound-history.js';
import path from 'path';

import { getEnginePaths } from './paths.js';
import { engineEvents, emitEngineEvent } from './events.js';
import { observedRoute } from './observed-route.js';
import { enforceStartupBackoff, resetCircuitBreaker } from '../circuit-breaker.js';
import { initDb } from '../db/connection.js';
import { backfillContainerConfigs } from '../backfill-container-configs.js';
import { runMigrations } from '../db/migrations/index.js';
import {
  abortGatewaySessionObservers,
  adoptRunningSessions,
  resumeGatewaySessionAdmission,
  stopGatewaySessionsForUnavailability,
} from '../container-runner.js';
import { startGatewayApprovalCoordinator, stopGatewayApprovalCoordinator } from '../gateway-approval-coordinator.js';
import { startGatewayAvailabilityMonitor } from '../gateway-availability.js';
import { getGatewayProvider } from '../gateway-providers/index.js';
import { getSessionDriver } from '../drivers/index.js';
import { startActiveDeliveryPoll, startSweepDeliveryPoll, setDeliveryAdapter, stopDeliveryPolls } from '../delivery.js';
import { startHostSweep, stopHostSweep } from '../host-sweep.js';
import { routeAdapterInbound, routeInbound } from '../router.js';
import { log } from '../log.js';
import { logId } from '../log-id.js';
import { getAgentMailbox } from '../mailbox/index.js';
import {
  initChannelAdapters,
  teardownChannelAdapters,
  getChannelAdapterExact,
  MissingChannelAdapterError,
} from '../channels/channel-registry.js';
import type { ChannelAdapter, ChannelSetup } from '../channels/adapter.js';
import { handleChatMigrated } from '../channels/chat-migration.js';
import { dispatchResponse } from '../response-registry.js';
import { startHostModules, stopHostModules } from '../host-lifecycle.js';
import { startHostInstanceLease, stopHostInstanceLease } from '../host-instance.js';
import '../cli/commands/index.js';
import '../cli/delivery-action.js';
import { startCliServer, stopCliServer } from '../cli/socket-server.js';

// Channel barrel — each enabled channel self-registers on import.
import '../channels/index.js';
// Modules barrel — registry-based modules self-register on import.
import '../modules/index.js';

let booted = false;
let signalsInstalled = false;
let stopGatewayMonitor: (() => void) | undefined;
const hostAbortController = new AbortController();

/**
 * Run the engine boot sequence. Idempotent — calling twice is a no-op.
 * The body mirrors `src/index.ts::main()`.
 */
export async function _bootForHost(opts: { managedSignals: boolean }): Promise<void> {
  if (booted) return;
  booted = true;

  log.info('NanoClaw starting');

  // 0. Circuit breaker — backoff on rapid restarts
  await enforceStartupBackoff();

  // 1. Init central DB (path resolved through engine-paths so overrides apply)
  const dbPath = path.join(getEnginePaths().dataDir, 'v2.db');
  const db = await initDb(dbPath, { role: 'host' });
  await runMigrations(db);
  log.info('Central DB ready', { path: dbPath });

  // 1b. One-time backfill — seed container_configs rows from any pre-DB
  //     `groups/<folder>/container.json` files. Idempotent: rows that
  //     already exist are skipped. Runs here so embedded hosts (e.g.
  //     Optimus) get the same behaviour as the standalone src/index.ts.
  await backfillContainerConfigs();

  // 2. Selected session driver: fail startup if unavailable, then adopt
  // install-owned live sessions and reap only terminal residue.
  await getSessionDriver().ensureReady?.();
  await startHostInstanceLease();
  const gatewayProvider = getGatewayProvider();
  let releaseInbound!: () => void;
  const inboundReady = new Promise<void>((resolve) => {
    releaseInbound = resolve;
  });

  // 3. Channel adapters
  await initChannelAdapters((adapter: ChannelAdapter): ChannelSetup => {
    return {
      onInbound(platformId, threadId, message) {
        const instance = adapter.instance ?? adapter.channelType;
        const receiver =
          adapter.channelType === 'telegram' && instance === 'telegram' && message.kind === 'chat-sdk'
            ? message.receivingBotUserId
            : undefined;
        inboundReady
          .then(() =>
            routeAdapterInbound(
              {
                channelType: adapter.channelType,
                instance,
                platformId,
                threadId,
                message: {
                  id: message.id,
                  kind: message.kind,
                  content: JSON.stringify(message.content),
                  timestamp: message.timestamp,
                  isMention: message.isMention,
                  isGroup: message.isGroup,
                  isBotMessage: message.isBotMessage,
                  isSelfMessage: message.isSelfMessage,
                  isBackfill: message.isBackfill,
                },
              },
              receiver,
            ),
          )
          .catch((err) => {
            log.error('Failed to route inbound message', { channelType: adapter.channelType, err });
          });
      },
      onInboundEvent(event) {
        inboundReady
          .then(() => routeInbound(event))
          .catch((err) => {
            log.error('Failed to route inbound event', {
              sourceAdapter: adapter.channelType,
              targetChannelType: event.channelType,
              err,
            });
          });
      },
      onMetadata(platformId, name, isGroup) {
        // Hashed id only — never the raw platform id (JIDs embed phone
        // numbers) and never the name beside it.
        log.info('Channel metadata discovered', {
          channelType: adapter.channelType,
          instance: adapter.instance ?? adapter.channelType,
          chat: logId(platformId),
          isGroup,
        });
        emitEngineEvent('channel.metadata', {
          channelType: adapter.channelType,
          platformId,
          name,
          isGroup,
        });
      },
      onAction(questionId, selectedOption, userId, address) {
        // Resolves with the click's outcome (never rejects): the bridge shows
        // only what the host did. Handlers are isolated inside dispatchResponse.
        return dispatchResponse({
          questionId,
          value: selectedOption,
          userId,
          channelType: adapter.channelType,
          instance: address?.instance ?? adapter.instance ?? adapter.channelType,
          messageId: address?.messageId,
          platformId: address?.platformId ?? '',
          threadId: address?.threadId ?? null,
        });
      },
      onChatMigrated: handleChatMigrated,
    };
  });

  // 4. Delivery adapter bridge — dispatches to channel adapters
  const deliveryAdapter = {
    async deliver(
      channelType: string,
      platformId: string,
      threadId: string | null,
      kind: string,
      content: string,
      files?: import('../channels/adapter.js').OutboundFile[],
      inReplyTo?: string | null,
      assistantName?: string,
      assistantPrefixSeparator?: string,
      suppressEmbeds?: boolean,
      instance?: string,
      deliveryId?: string,
    ): Promise<string | undefined> {
      const adapter = getChannelAdapterExact(instance ?? channelType);
      if (!adapter) {
        throw new MissingChannelAdapterError(channelType, instance);
      }
      const parsed = JSON.parse(content) as Record<string, unknown>;
      const route = await observedRoute(channelType, platformId, instance ?? channelType);
      const rawOperation = parsed.operation;
      const operation =
        rawOperation === 'edit' || rawOperation === 'delete'
          ? rawOperation
          : rawOperation === undefined
            ? 'send'
            : null;
      const observed = { ...route, channelType, platformId, threadId };
      // A split send is recorded part by part, each under its own id, as it is
      // posted: the platform does not echo our own messages back.
      const reported = new Set<string>();
      const deliveredId = await adapter.deliver(platformId, threadId, {
        kind,
        content: parsed,
        files,
        inReplyTo,
        assistantName,
        assistantPrefixSeparator,
        suppressEmbeds,
        deliveryId,
        onPartPosted:
          operation === 'send'
            ? (part) => {
                reported.add(part.messageId);
                emitEngineEvent('channel.outbound_observed', {
                  ...observed,
                  messageId: part.messageId,
                  operation,
                  text: part.text,
                  ts: part.postedAt,
                  // Attachments are posted with the first part.
                  ...(part.index === 0 && files?.length ? { files } : {}),
                });
              }
            : undefined,
      });
      const messageId =
        operation === 'send' ? deliveredId : typeof parsed.messageId === 'string' ? parsed.messageId : undefined;
      // A fallback that sends the whole text again under a new id is still recorded.
      if (operation && messageId && !reported.has(messageId)) {
        const history = outboundHistory(parsed, operation);
        emitEngineEvent('channel.outbound_observed', {
          ...observed,
          messageId,
          operation,
          text: history.text,
          ...(history.plainText ? { plainText: true } : {}),
          ts: new Date().toISOString(),
          ...(operation === 'send' && files?.length ? { files } : {}),
        });
      }
      return deliveredId;
    },
    async setTyping(
      channelType: string,
      platformId: string,
      threadId: string | null,
      instance?: string,
    ): Promise<void> {
      const adapter = getChannelAdapterExact(instance ?? channelType);
      await adapter?.setTyping?.(platformId, threadId);
    },
  };
  setDeliveryAdapter(deliveryAdapter);

  await startGatewayApprovalCoordinator(gatewayProvider, stopGatewaySessionsForUnavailability, {
    onAvailable: resumeGatewaySessionAdmission,
    waitUntilReady: true,
  });
  stopGatewayMonitor = await startGatewayAvailabilityMonitor(
    gatewayProvider,
    stopGatewaySessionsForUnavailability,
    resumeGatewaySessionAdmission,
  );
  await adoptRunningSessions();
  // Adoption stopped containers still on the old mailbox layout; move their
  // inbound.db into the read-only mailbox folder before any inbound routing.
  try {
    getAgentMailbox().upgradeStoredLayouts?.();
  } catch (err) {
    log.warn('Session mailbox layout migration pass failed; sessions migrate lazily', { err });
  }
  releaseInbound();
  await startHostModules({ db, deliveryAdapter, signal: hostAbortController.signal });

  // 5. Start delivery polls
  startActiveDeliveryPoll();
  startSweepDeliveryPoll();
  log.info('Delivery polls started');

  // 6. One-time legacy-series migration, then start host sweep.
  //
  // Migrate any recurring task series still stranded in per-session
  // inbound.dbs (or the .recurring-carryover.json sidecar) into the new
  // agent-group-scoped schedule.db BEFORE the sweep runs, so the first
  // sweep already materializes from the converged schedule and nothing
  // skips a fire across the cutover. Idempotent + never throws — a
  // converged deployment no-ops, a failure logs and boot continues.
  try {
    const { migrateLegacySeries } = await import('../modules/scheduling/migrate-legacy-series.js');
    migrateLegacySeries();
    // Boot must continue if one-time compatibility migration fails.
    // eslint-disable-next-line no-catch-all/no-catch-all
  } catch (err) {
    log.error('Legacy-series migration threw — continuing boot', { err });
  }

  startHostSweep();
  log.info('Host sweep started');

  // Optional: install SIGTERM/SIGINT handlers. Embedded hosts (Optimus) own
  // signals themselves and should pass managedSignals: false.
  if (opts.managedSignals && !signalsInstalled) {
    signalsInstalled = true;
    process.on('SIGTERM', () => void _shutdownForHost('SIGTERM').then(() => process.exit(0)));
    process.on('SIGINT', () => void _shutdownForHost('SIGINT').then(() => process.exit(0)));
  }

  // Same private host control lifecycle as the standalone entrypoint. Do not
  // expose readback until adoption and host modules have completed startup.
  await startCliServer();
  log.info('NanoClaw running');
}

export async function _shutdownForHost(reason: string): Promise<void> {
  log.info('Shutdown requested', { reason });
  await stopCliServer();
  hostAbortController.abort();
  stopGatewayMonitor?.();
  await stopGatewayApprovalCoordinator();
  await abortGatewaySessionObservers();
  // Unified lifecycle registry (upstream v2.2.0 replaced response-registry's
  // onShutdown/getShutdownCallbacks). Runs callbacks LIFO with per-callback
  // error isolation — same guarantee the inline loop here used to give.
  await stopHostModules();
  stopDeliveryPolls();
  stopHostSweep();
  await stopHostInstanceLease();
  try {
    await teardownChannelAdapters();
  } finally {
    resetCircuitBreaker();
  }
  // Drop any event subscribers — host may be re-created in long-running tests.
  // (Note: in production process exits, this is a no-op.)
  // intentionally not clearing engineEvents — listeners may want shutdown
  // events; an external host can clear if needed.
  void engineEvents; // keep import alive for clarity
}

export async function _reloadForHost(): Promise<void> {
  // No-op for now. Future: re-read container.json across active sessions and
  // request a soft re-spawn on next idle. Plugins can subscribe to a future
  // 'host.reload' event to re-initialize their state.
  log.info('Reload requested (no-op)');
}
