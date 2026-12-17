/** Only the host that observed both runtime generations may bridge them.
 * A restart, adoption, extra turn or teardown failure loses that proof.
 * No capability is passed through the runner-owned outbound database. */
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
type Origin = { epoch: string; spent: boolean };
type Run = { owner: object; origin: Origin; previous?: Origin; claimed: boolean; dirty: boolean; eligible: boolean };
const runs = new Map<string, Run>();
const stopped = new Map<string, Origin>();
const writing = new Map<string, number>();
const context = new AsyncLocalStorage<{ session: string; origin: Origin }>();
export function openWriter(session: string, owner: object, adopted: boolean) {
  const previous = stopped.get(session);
  stopped.delete(session);
  const dirty = adopted || runs.has(session) || writing.has(session);
  runs.set(session, {
    owner,
    origin: { epoch: randomUUID(), spent: false },
    previous,
    claimed: false,
    dirty,
    eligible: false,
  });
}
/** Called only after the supervised handle has stopped and before another
 * spawn can be admitted. Inspect delayed, delivered and malformed rows too.
 * Errors are a veto, not a failed container stop. */
export async function stoppedWriter(session: string, owner: object, empty: () => Promise<boolean | undefined>) {
  const run = runs.get(session);
  if (run?.owner !== owner) return;
  const clean =
    run.eligible &&
    !run.dirty &&
    (await Promise.resolve()
      .then(empty)
      .catch(() => false));
  if (runs.get(session) !== run) return;
  runs.delete(session);
  if (clean && !run.dirty && !writing.has(session)) {
    if (stopped.size >= 2048) stopped.clear();
    stopped.set(session, run.origin);
  }
}
export function revokeWriter(session: string) {
  const run = runs.get(session);
  if (run) run.dirty = true;
  stopped.delete(session);
}
/** Accepted host trigger only. Duplicate beginnings and warm extensions
 * disqualify the entire run, never choose a turn by reply id. */
export function reserveWriter(session: string) {
  const run = runs.get(session);
  if (!run || run.dirty || run.claimed || writing.has(session)) {
    revokeWriter(session);
    return;
  }
  run.claimed = true;
  const current = () => runs.get(session) === run && !run.dirty && !writing.has(session);
  return {
    epoch: run.origin.epoch,
    previous: run.previous?.epoch,
    current,
    bind: () => {
      if (current()) run.eligible = true;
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
