// Limits are UTF-16 code units, matching JS RegExp without the unicode flag.
export const MAX_TRIGGER_PATTERN = 256;
export const MAX_TRIGGER_TEXT = 8192;
const CACHE_SIZE = 128;
const cache = new Map<string, RegExp | null>();

// Flat alternatives only. Each branch must consume text and has a fixed
// width: no repetitions, groups, references or lookarounds. Each candidate
// position therefore costs at most a pass over the bounded pattern.
function supported(source: string): boolean {
  let inClass = false;
  let consumes = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      const escaped = source[++i];
      if (!escaped || !'\\.^$|?*+()[]{}-/bBdDsSwWtnrfv'.includes(escaped)) return false;
      if (!inClass && escaped !== 'b' && escaped !== 'B') consumes = true;
    } else if (inClass) {
      if (c === ']') inClass = false;
    } else if (c === '[') {
      inClass = true;
      consumes = true;
    } else if (c === '|') {
      if (!consumes) return false;
      consumes = false;
    } else if ('()*+?{}]'.includes(c)) {
      return false;
    } else if (c !== '^' && c !== '$') {
      consumes = true;
    }
  }
  return !inClass && consumes;
}

function compile(source: unknown): RegExp | null {
  if (typeof source !== 'string' || !source.length || source.length > MAX_TRIGGER_PATTERN) return null;
  const cached = cache.get(source);
  if (cached !== undefined) return cached;

  let regex: RegExp | null = null;
  if (supported(source)) {
    try {
      regex = new RegExp(source, 'i');
    } catch (err) {
      // Native syntax checks still apply, e.g. character range ordering.
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  // Bound negative entries too, so stale rows don't cause repeated parsing.
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
  cache.set(source, regex);
  return regex;
}

/** Validate a configured trigger before persistence, including resolved defaults. */
export function validateTriggerPattern(source: unknown): asserts source is string {
  // Explicit never-match sentinel for muted wirings; no regex evaluation.
  if (source === '(?!)') return;
  if (!compile(source)) {
    throw new Error(
      `Invalid --engage-pattern: use at most ${MAX_TRIGGER_PATTERN} UTF-16 units, literals, character classes, anchors, boundaries or flat alternatives; no groups or quantifiers.`,
    );
  }
}

/** Only legacy NULL and the explicit always-on sentinel bypass regex matching. */
export function matchesTrigger(source: string | null, text: string): boolean {
  if (source === null || source === '.') return true;
  if (source === '(?!)') return false;
  // Truncation could manufacture an end anchor or word boundary.
  if (text.length > MAX_TRIGGER_TEXT) return false;
  return compile(source)?.test(text) ?? false;
}
