import { describe, expect, it } from 'vitest';

import { MAX_TRIGGER_PATTERN, MAX_TRIGGER_TEXT, matchesTrigger, validateTriggerPattern } from './trigger-matcher.js';

describe('message triggers', () => {
  it('keeps explicitly muted bindings muted', () => {
    validateTriggerPattern('(?!)');
    expect(matchesTrigger('(?!)', '')).toBe(false);
    expect(matchesTrigger('(?!)', 'hello')).toBe(false);
  });

  it('preserves escaped names, boundaries and case-insensitive substring matches', () => {
    const name = String.raw`\bC-3PO \(dev\)\+`;
    expect(matchesTrigger(name, 'hey c-3po (DEV)+')).toBe(true);
    expect(matchesTrigger(name, 'abc-3po (dev)+')).toBe(false);
    expect(matchesTrigger(name, 'C-3PO dev')).toBe(false);
  });

  it('reuses patterns without match state or changing alternative anchoring', () => {
    const pattern = String.raw`^bot\s[0-9]$|@helper\b`;
    validateTriggerPattern(pattern);
    expect(matchesTrigger(pattern, 'BOT 2')).toBe(true);
    expect(matchesTrigger(pattern, 'BOT 2')).toBe(true);
    expect(matchesTrigger(pattern, 'hey @Helper!')).toBe(true);
    expect(matchesTrigger(pattern, 'hey BOT 2')).toBe(false);
  });

  it.each(['', 'a|', '^$', '[', '[z-a]', 'a*', 'a+', 'a?', 'a{2}', '(a)', '(?=a)', '\\1', 'a\\', 'a\\\\+'])(
    'rejects %j at write and read time',
    (pattern) => {
      expect(() => validateTriggerPattern(pattern)).toThrow(/--engage-pattern/);
      expect(matchesTrigger(pattern, 'a')).toBe(false);
    },
  );

  it('rejects non-string writes and never truncates a pattern', () => {
    const limit = 'a'.repeat(MAX_TRIGGER_PATTERN);
    expect(matchesTrigger(limit, limit)).toBe(true);
    for (const value of [null, undefined, 1, limit + 'b']) {
      expect(() => validateTriggerPattern(value)).toThrow(/--engage-pattern/);
    }
    expect(matchesTrigger(limit + 'b', limit)).toBe(false);
  });

  it('rejects oversized text rather than manufacturing an end boundary', () => {
    const text = 'a'.repeat(MAX_TRIGGER_TEXT);
    expect(matchesTrigger('a$', text)).toBe(true);
    expect(matchesTrigger('a$', text + 'b')).toBe(false);
    expect(matchesTrigger('^a', text + 'b')).toBe(false);
    for (const pattern of [null, '.']) {
      expect(matchesTrigger(pattern, '')).toBe(true);
      expect(matchesTrigger(pattern, text + 'b')).toBe(true);
    }
  });
});
