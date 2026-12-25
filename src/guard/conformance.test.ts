/** Guard conformance, checked with the real registries. */

import { describe, expect, it } from 'vitest';

// Production barrels — side-effect imports populate the real registries.
import '../cli/commands/index.js';
import '../modules/index.js';
import '../cli/delivery-action.js';
import '../cli/dispatch.js'; // loads the dispatcher

import { defineGuardedAction, listGuardedActions } from './guard-actions.js';
import { ALLOW } from './types.js';

describe('guard conformance', () => {
  it('the domain catalog entries are defined once the module barrels load', () => {
    const actions = new Set(listGuardedActions().map((s) => s.action));
    for (const expected of [
      'agents.create',
      'a2a.send',
      'self_mod.install_packages',
      'self_mod.add_mcp_server',
      'senders.admit',
    ]) {
      expect(actions.has(expected), `catalog is missing "${expected}"`).toBe(true);
    }
  });

  it('defining the same action twice throws — names are the catalog key', () => {
    defineGuardedAction({ action: 'test.dup-define', decide: () => ALLOW('x') });
    expect(() => defineGuardedAction({ action: 'test.dup-define', decide: () => ALLOW('x') })).toThrow(
      /already defined/,
    );
  });
});
