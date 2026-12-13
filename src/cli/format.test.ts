import { describe, expect, it, vi } from 'vitest';

import { escapeTerminalValue, formatClientTransportError, formatResponse } from './format.js';

vi.mock('../config.js', () => ({ TIMEZONE: 'UTC' }));

function human(data: unknown): string {
  return formatResponse({ id: 'test', ok: true, data }, 'human');
}

describe('human formatting', () => {
  it('makes controls visible without changing ordinary Unicode', () => {
    expect(human('日本語 😀\n\r\t\0\x1b\x7f\x85\x9b\u2028\u2029\u202e\u2066\ufeff\u{e0001}')).toBe(
      '日本語 😀\\n\\r\\t\\u0000\\u001b\\u007f\\u0085\\u009b\\u2028\\u2029\\u202e\\u2066\\ufeff\\u{e0001}\n',
    );
    for (let n = 0; n <= 0x9f; n++) {
      if (n < 32 || n >= 127) expect(escapeTerminalValue(String.fromCharCode(n))).toMatch(/^\\[a-z0-9]+$/);
    }
  });

  it('looks up original keys and sizes columns after escaping headers and cells', () => {
    expect(
      human([
        { 'a\n': 'x\x07', b: 1 },
        { 'a\n': 'y', b: 2 },
      ]),
    ).toBe('a\\n      b\n───────  ─\nx\\u0007  1\ny        2\n');
  });

  it('retains pretty-print layout but escapes nested keys and values', () => {
    expect(human({ 'a\u2069': ['b\x9c\nc'] })).toBe('{\n  "a\\u2069": [\n    "b\\u009c\\nc"\n  ]\n}\n');
  });

  it('treats a server-provided human view as one value without changing the JSON frame', () => {
    const frame = { id: 'test', ok: true, data: [], human: 'a\n\nb\r\n\x1b[0m\u2069\n' } as const;
    expect(formatResponse(frame, 'human')).toBe('a\\n\\nb\\r\\n\\u001b[0m\\u2069\\n\n');
    expect(formatResponse(frame, 'json')).toBe(JSON.stringify(frame, null, 2) + '\n');
  });

  it('keeps the client transport formatter safe through its existing export', () => {
    expect(formatClientTransportError('a\nb')).toBe('ncl: transport error: a\\nb\n');
  });

  it('keeps response errors on one line and preserves their JSON', () => {
    const frame = { id: 'test', ok: false, error: { code: 'invalid-args', message: 'a\nb\u202e' } } as const;
    expect(formatResponse(frame, 'human')).toBe('error (invalid-args): a\\nb\\u202e\n');
    expect(formatResponse(frame, 'json')).toBe(JSON.stringify(frame, null, 2) + '\n');
  });
});
