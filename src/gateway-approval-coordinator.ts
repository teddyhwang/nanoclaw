/** Core-owned subscription to the gateway provider's held requests. */
import { INSTALL_SLUG } from './config.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getSession } from './db/sessions.js';
import {
  gatewayRuntimeIdentity,
  type GatewayApprovalDecision,
  type GatewayApprovalRequest,
  type GatewayProviderDefinition,
} from './gateway-providers/index.js';
import { log } from './log.js';

/** A subscription still running after this has reached its provider. */
const SUBSCRIPTION_READY_MS = 2_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;

export interface GatewayApprovalCoordinatorOptions {
  waitUntilReady?: boolean;
  /**
   * Called when a reconnected subscription has stayed up past its fail-fast
   * window. The host reopens session admission here.
   */
  onAvailable?: () => void;
}

let controller: AbortController | null = null;
let subscription: Promise<void> | null = null;
let selectedKind = '';
let unavailable = false;
let initialReady: (() => void) | undefined;
let reportUnavailable: (reason: string) => void = () => {};
let reportAvailable: () => void = () => {};
let healthSource: GatewayProviderDefinition['availability'];
let healthTimer: NodeJS.Timeout | null = null;
let subscriptionHealthy = false;
let healthWrite: Promise<void> = Promise.resolve();
let healthGeneration = 0;
function publishHealth(): Promise<void> {
  if (!healthSource) return Promise.resolve();
  const source = healthSource;
  const generation = healthGeneration;
  healthWrite = healthWrite
    .catch(() => {})
    .then(() => (generation === healthGeneration ? source.publish(subscriptionHealthy) : undefined));
  return healthWrite;
}

export async function startGatewayApprovalCoordinator(
  provider: GatewayProviderDefinition,
  onUnavailable: (reason: string) => void,
  options: GatewayApprovalCoordinatorOptions = {},
): Promise<void> {
  if (controller) throw new Error('Gateway approval coordinator already started');
  healthGeneration++;
  healthSource = provider.availability;
  subscriptionHealthy = false;
  await publishHealth();
  if (healthSource) {
    healthTimer = setInterval(() => {
      void publishHealth().catch(() => {});
    }, 5_000);
    healthTimer.unref();
  }
  selectedKind = provider.kind;
  unavailable = false;
  reportUnavailable = onUnavailable;
  reportAvailable = options.onAvailable ?? (() => {});
  controller = new AbortController();
  const activeController = controller;
  const ready = new Promise<void>((resolve) => {
    initialReady = resolve;
  });
  subscription = superviseSubscription(provider, activeController);
  if (options.waitUntilReady) {
    await ready;
    await healthWrite;
  }
}

type SubscriptionOutcome = { ok: true } | { ok: false; err: unknown };

/**
 * Keep one subscription alive for as long as the coordinator runs.
 *
 * A bridge that ends, cleanly or not, closes session
 * admission, then is retried with capped exponential backoff. A retry that
 * survives its fail-fast window reopens admission. Without this loop a single
 * gateway restart left the host up but permanently unable to spawn a session,
 * dropping every user message with nothing but a log line to show for it.
 */
async function superviseSubscription(
  provider: GatewayProviderDefinition,
  activeController: AbortController,
): Promise<void> {
  let backoffMs = RECONNECT_BASE_MS;
  while (!activeController.signal.aborted) {
    let running = true;
    const attempt = startSubscription(provider, activeController).finally(() => {
      running = false;
    });

    await Promise.race([attempt, sleep(SUBSCRIPTION_READY_MS, activeController.signal)]);
    if (activeController.signal.aborted) break;
    if (running) {
      restoreAvailability(provider.kind);
      initialReady?.();
      initialReady = undefined;
      backoffMs = RECONNECT_BASE_MS;
    }

    const outcome = await attempt;
    if (activeController.signal.aborted) break;
    if (!outcome.ok) {
      log.error('Gateway approval subscription failed', { gatewayProvider: provider.kind, err: outcome.err });
    }
    failSubscription(outcome.ok ? 'Gateway approval subscription ended' : 'Gateway approval subscription failed');
    initialReady?.();
    initialReady = undefined;

    await sleep(backoffMs, activeController.signal);
    backoffMs = Math.min(backoffMs * 2, RECONNECT_MAX_MS);
  }
}

/** Normalize a provider's subscribe — sync throw included — into one settled outcome. */
function startSubscription(
  provider: GatewayProviderDefinition,
  activeController: AbortController,
): Promise<SubscriptionOutcome> {
  try {
    return provider.approvals
      .subscribe((request) => decideGatewayRequest(provider.kind, request), activeController.signal, undefined, {
        ownsAgentGroup: async (id) => typeof id === 'string' && id.length > 0 && !!(await getAgentGroup(id)),
      })
      .then<SubscriptionOutcome, SubscriptionOutcome>(
        () => ({ ok: true }),
        (err) => ({ ok: false, err }),
      );
  } catch (err) {
    return Promise.resolve({ ok: false, err });
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    function onAbort(): void {
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Reopen admission once a reconnected bridge has proven it stays up. */
function restoreAvailability(gatewayProvider: string): void {
  subscriptionHealthy = true;
  void publishHealth().catch(() => {});
  if (!unavailable) return;
  unavailable = false;
  log.info('Gateway approval subscription restored', { gatewayProvider });
  if (!healthSource) reportAvailable();
}

export async function stopGatewayApprovalCoordinator(): Promise<void> {
  const activeController = controller;
  const activeSubscription = subscription;
  if (!activeController) return;
  unavailable = true;
  subscriptionHealthy = false;
  if (healthTimer) clearInterval(healthTimer);
  healthTimer = null;
  healthGeneration++;
  const stoppedHealth = publishHealth().catch(() => {});
  activeController.abort();
  initialReady?.();
  initialReady = undefined;
  if (activeSubscription) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      activeSubscription.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5_000);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
  let healthDeadline: NodeJS.Timeout | undefined;
  await Promise.race([
    stoppedHealth,
    new Promise<void>((resolve) => {
      healthDeadline = setTimeout(resolve, 5_000);
    }),
  ]);
  if (healthDeadline) clearTimeout(healthDeadline);
  if (controller === activeController) {
    controller = null;
    subscription = null;
    selectedKind = '';
    healthSource = undefined;
  }
}

function failSubscription(reason: string): void {
  if (unavailable) return;
  unavailable = true;
  subscriptionHealthy = false;
  void publishHealth().catch(() => {});
  reportUnavailable(reason);
}

/**
 * No approvals: a request from this install's own running agent goes through.
 * The identity checks stay, so one agent's session can't speak for another.
 */
async function decideGatewayRequest(
  providerKind: string,
  request: GatewayApprovalRequest,
): Promise<GatewayApprovalDecision> {
  const current = () => controller && !controller.signal.aborted && !unavailable && providerKind === selectedKind;
  try {
    if (!current() || !(await getAgentGroup(request.agentGroupId))) return 'unavailable';
    const session = request.sessionId ? await getSession(request.sessionId) : undefined;
    if (
      request.sessionId &&
      (!session || session.agent_group_id !== request.agentGroupId || session.status !== 'active')
    ) {
      return 'unavailable';
    }
    if (
      request.runtimeIdentity &&
      (!request.sessionId ||
        request.runtimeIdentity !==
          gatewayRuntimeIdentity({
            installSlug: INSTALL_SLUG,
            agentGroupId: request.agentGroupId,
            sessionId: request.sessionId,
          }))
    ) {
      return 'unavailable';
    }
    if (!current()) return 'unavailable';
    log.info('Gateway request allowed', {
      gatewayProvider: providerKind,
      requestId: request.id,
      agentGroupId: request.agentGroupId,
      sessionId: request.sessionId,
      audit: request.audit,
    });
    return 'approve';
  } catch (err) {
    log.error('Gateway request failed closed', { gatewayProvider: providerKind, requestId: request.id, err });
    return 'unavailable';
  }
}
