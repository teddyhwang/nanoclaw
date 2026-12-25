/**
 * The guard-consult path for privileged delivery actions.
 *
 * The registry itself — registration and lookup — stays in delivery.ts, close to main's shape. This file holds the new
 * guard logic: the spec a privileged registration carries, and runGuarded,
 * the precheck → guard → deny/allow pipeline every consult runs.
 */
import { guard, type GuardedAction } from './guard/index.js';
import { log } from './log.js';
import type { Session } from './types.js';

/** The delivered row an action came from (see delivery.ts DeliveryActionContext). */
export interface GuardedDeliveryContext {
  messageId: string;
}

/** Handler shape for guard-wrapped actions. `context` is the originating outbound row. */
export type GuardedDeliveryHandler = (
  content: Record<string, unknown>,
  session: Session,
  context?: GuardedDeliveryContext,
) => Promise<void>;

export interface DeliveryGuardSpec {
  /** Guard action consulted before the handler runs — the defined value, not a name. */
  guardAction: GuardedAction;
  /**
   * Domain validation that runs before the guard — malformed requests are
   * answered (notify) before the guard. Return false to stop.
   */
  precheck?: (content: Record<string, unknown>, session: Session) => boolean | Promise<boolean>;
  /** Tell the requester about a deny. */
  onDeny?: (content: Record<string, unknown>, session: Session, reason: string) => void | Promise<void>;
}

/** Run a guarded delivery action: precheck, consult the guard, then deny → onDeny, allow → handler. */
export async function runGuarded(
  action: string,
  spec: DeliveryGuardSpec,
  handler: GuardedDeliveryHandler,
  content: Record<string, unknown>,
  session: Session,
  context?: GuardedDeliveryContext,
): Promise<void> {
  if (spec.precheck && !(await spec.precheck(content, session))) return;

  const decision = await guard(spec.guardAction, {
    actor: { kind: 'agent', agentGroupId: session.agent_group_id, sessionId: session.id },
    payload: content,
  });

  if (decision.effect === 'deny') {
    log.warn('Delivery action denied by guard', { action, reason: decision.reason });
    await spec.onDeny?.(content, session, decision.reason);
    return;
  }
  await handler(content, session, context);
}
