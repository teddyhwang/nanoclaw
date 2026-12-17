/** Only the host that observed both runtime generations may bridge them.
 * A restart, adoption, extra turn or teardown failure loses that proof.
 * No capability is passed through the runner-owned outbound database. */
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
type Origin = { epoch: string; spent: boolean; incarnation: number };
type Run = {
  verify: () => Promise<boolean>;
  closing?: boolean;
  trigger?: string;
  owner: object;
  origin: Origin;
  previous?: Origin;
  claimed: boolean;
  dirty: boolean;
  eligible: boolean;
};
const runs = new Map<string, Run>();
const stopped = new Map<string, Origin>();
const writing = new Map<string, number>();
const context = new AsyncLocalStorage<{ session: string; origin: Origin }>();
// Capture asynchronous driver callbacks, without making a starting handle
// reservable. A direct write during startup vetoes the whole incarnation.
const starting = new Map<string, Origin & { dirty?: boolean }>();
export async function startingWriter<T>(session: string, incarnation: number, start: () => Promise<T>) {
  const origin = { incarnation, spent: false, epoch: '' };
  starting.set(session, origin);
  try {
    return await context.run({ session, origin }, start);
  } finally {
    if (starting.get(session) === origin) starting.delete(session);
  }
}
export function openWriter(session: string, owner: object, incarnation: number, verify: () => Promise<boolean>) {
  const previous = stopped.get(session),
    pending = starting.get(session);
  stopped.delete(session);
  if (
    !pending ||
    incarnation < 1 ||
    pending.incarnation !== incarnation ||
    pending.dirty ||
    runs.has(session) ||
    writing.has(session)
  ) {
    revokeWriter(session);
    return;
  }
  const origin = pending;
  origin.epoch = randomUUID();
  runs.set(session, {
    owner,
    verify,
    origin,
    previous: previous?.incarnation === incarnation - 1 ? previous : undefined,
    claimed: false,
    dirty: false,
    eligible: false,
  });
}
/** Called only after the supervised handle has stopped and before another
 * spawn can be admitted. Inspect delayed, delivered and malformed rows too.
 * Errors are a veto, not a failed container stop. */
export async function stoppedWriter(
  session: string,
  owner: object,
  empty: (trigger?: string) => Promise<boolean | undefined>,
) {
  const run = runs.get(session);
  if (run?.owner !== owner) return;
  const clean =
    run.eligible &&
    !run.dirty &&
    (await Promise.resolve()
      .then(() => empty(run.trigger))
      .catch(() => false));
  if (runs.get(session) !== run) return;
  runs.delete(session);
  if (clean && !run.dirty && !writing.has(session)) {
    if (stopped.size >= 2048) stopped.clear();
    stopped.set(session, run.origin);
  }
}
export function closingWriter(session: string, owner: object) {
  const run = runs.get(session);
  if (run?.owner === owner) run.closing = true;
}
export function revokeWriter(session: string) {
  const run = runs.get(session);
  if (run) run.dirty = true;
  const pending = starting.get(session);
  if (pending) pending.dirty = true;
  stopped.delete(session);
}
/** Accepted host trigger only. Duplicate beginnings and warm extensions
 * disqualify the entire run, never choose a turn by reply id. */
export function reserveWriter(session: string) {
  const run = runs.get(session);
  if (!run) {
    revokeWriter(session);
    return;
  }
  if (run.closing || run.dirty || run.claimed || writing.has(session)) {
    revokeWriter(session);
    return;
  }
  run.claimed = true;
  const current = () => runs.get(session) === run && !run.closing && !run.dirty && !writing.has(session);
  return {
    epoch: run.origin.epoch,
    previous: run.previous?.epoch,
    current,
    verified: async () => current() && (await run.verify().catch(() => false)) && current(),
    bind: (trigger: string) => {
      if (current()) {
        run.eligible = true;
        run.trigger = trigger;
      }
    },
    spend: (commit: () => boolean) => {
      const prior = run.previous;
      if (!current() || !prior || prior.spent || !commit()) return false;
      prior.spent = true;
      return true;
    },
  };
}
export function inWriter<T>(session: string, action: () => T): T {
  const run = runs.get(session);
  const inherited = context.getStore();
  if (inherited?.session === session) return action();
  return run ? context.run({ session, origin: run.origin }, action) : action();
}
/** Reserve synchronously at invocation, not when the mailbox lock clears.
 * A bound async producer retains its original epoch after session rollover.
 * Unrelated legacy traffic can veto recovery, but is never retired by target. */
export async function directWrite<T>(session: string, action: () => Promise<T>) {
  const source = context.getStore();
  if (source?.session === session && source.origin.spent) throw Error('Originating writer spent');
  revokeWriter(session);
  writing.set(session, (writing.get(session) ?? 0) + 1);
  try {
    return await action();
  } finally {
    const left = writing.get(session)! - 1;
    if (left) writing.set(session, left);
    else writing.delete(session);
  }
}
