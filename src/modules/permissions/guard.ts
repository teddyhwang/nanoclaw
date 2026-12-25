/**
 * Permissions guard: senders.admit — unknown_sender_policy, verbatim.
 */
import { ALLOW, DENY, defineGuardedAction } from '../../guard/index.js';

export const sendersAdmit = defineGuardedAction({
  action: 'senders.admit',
  decide: async (input) => {
    const policy = input.payload.policy;
    if (policy === 'public') return ALLOW('public messaging group');
    if (policy === 'request_approval') {
      return DENY('unknown sender is not admitted until an owner adds them');
    }
    if (policy === 'decline_notify') {
      // Deny, not hold: nothing pends and no grant path exists — the caller
      // sends the polite decline + owner FYI itself (sender-approval.ts).
      return DENY('unknown sender declined (decline-and-notify policy)');
    }
    return DENY('unknown sender on a strict messaging group');
  },
});
