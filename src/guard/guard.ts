/**
 * guard() — the one decision function every privileged action consults.
 *
 * The decision is the action's decide fn — today's code checks,
 * defined per action at the module edges. The consult site holds the
 * GuardedAction value itself (defineGuardedAction), so there is no name
 * lookup and no fail-open path for an unknown action: an unwired consult is
 * a compile error, and a value that didn't come from defineGuardedAction is
 * denied at runtime. Policy-as-data (tighten-only rule sources composing
 * with the decision) is deliberately deferred — a generalized rules table
 * can arrive later, with its first operator-visible consumer; until then
 * the one policy table (agent_message_policies) is consulted inside
 * a2a.send's decide.
 *
 * The guard itself fails closed: a throwing decide denies.
 */
import { log } from '../log.js';
import { isGuardedAction, type GuardedAction } from './guard-actions.js';
import { DENY, type GuardDecision, type GuardInput } from './types.js';

export async function guard(action: GuardedAction, input: GuardInput): Promise<GuardDecision> {
  if (!isGuardedAction(action)) {
    // JS-level backstop — the branded type already forbids this. A
    // hand-rolled object must not carry a decide fn never vetted at
    // definition time.
    log.error('Guard consulted with an undefined action — failing closed', {
      action: (action as { action?: unknown } | null)?.action,
    });
    return DENY('guard consulted with an undefined action (failing closed)');
  }

  try {
    return await action.decide(input);
  } catch (err) {
    log.error('Guard evaluation threw — failing closed', { action: action.action, err });
    return DENY('guard failure (failing closed)');
  }
}
