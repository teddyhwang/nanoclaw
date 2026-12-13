import { describe, expect, it, vi } from 'vitest';

import { formatClientTransportError, formatResponse } from './format.js';

vi.mock('../config.js', () => ({ TIMEZONE: 'UTC' }));
vi.mock('../install-slug.js', () => ({
  getLaunchdLabel: () => 'test-label',
  getSystemdUnit: () => 'test-unit',
}));

describe('client output', () => {
  // Wire text has no provenance for individual line breaks (src/cli/format.ts),
  // so a server-provided human view prints as one escaped value.
  it('escapes server human views, including line breaks, without changing JSON', () => {
    const frame = { id: 'test', ok: true, data: 'raw\n\x9b', human: 'Title\n\n  café\r\x1b\u2067\x9b' } as const;
    expect(formatResponse(frame, 'human')).toBe('Title\\n\\n  café\\r\\u001b\\u2067\\u009b\n');
    expect(formatResponse(frame, 'json')).toBe(JSON.stringify(frame, null, 2) + '\n');
  });

  it('escapes non-Error transport failures', () => {
    expect(formatClientTransportError('a\n\x07\u200e')).toBe('ncl: transport error: a\\n\\u0007\\u200e\n');
  });

  it('retains transport help lines but not newlines from the message or path', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/test\npath\u202e');
    try {
      const lines = formatClientTransportError(new Error('ENOENT\nitem\x1b')).split('\n');
      expect(lines).toHaveLength(7);
      expect(lines[0]).toContain('ENOENT\\nitem\\u001b');
      expect(lines[1]).toContain('Is the host running?');
      expect(lines[5]).toContain('/test\\npath\\u202e');
    } finally {
      cwd.mockRestore();
    }
  });
});
