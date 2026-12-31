import { describe, it, expect, vi } from 'vitest';

import { getLaunchdLabel, getSystemdUnit } from '../install-slug.js';
import { formatTransportError } from './transport-errors.js';

describe('formatTransportError', () => {
  it('escapes generic failures from errors and strings', () => {
    const text = 'a\r\nb\x9b0m\u202e';
    for (const error of [text, new Error(text)]) {
      expect(formatTransportError(error)).toBe('ncl: transport error: a\\r\\nb\\u009b0m\\u202e\n');
    }
  });

  it('keeps only renderer-generated line breaks in service guidance', () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/test\nfolder\u2066');
    try {
      const out = formatTransportError(new Error('ENOENT\nmissing\x1b[0m'));
      expect(out.split('\n')).toHaveLength(7);
      expect(out).toContain('(ENOENT\\nmissing\\u001b[0m).\nIs the host running?');
      expect(out).toContain('(from /test\\nfolder\\u2066)\n');
    } finally {
      cwd.mockRestore();
    }
  });

  it('renders per-install service names on ENOENT, not the bare v1 names', () => {
    const out = formatTransportError(new Error('connect ENOENT /tmp/nanoclaw.sock'));

    // Regression for #2484: pre-fix, this string was a hardcoded
    // `com.nanoclaw` / `nanoclaw`, which doesn't match the actual
    // v2 per-install slug-suffixed unit and label.
    expect(out).toContain(`gui/$(id -u)/${getLaunchdLabel()}`);
    expect(out).toContain(`systemctl --user restart ${getSystemdUnit()}`);
    expect(out).not.toMatch(/gui\/\$\(id -u\)\/com\.nanoclaw\b(?!-v2)/);
    expect(out).not.toMatch(/systemctl --user restart nanoclaw\b(?!-v2)/);
  });

  it('names the nohup launcher for Linux without systemd (WSL), with the folder to run it from', () => {
    const out = formatTransportError(new Error('connect ENOENT /tmp/nanoclaw.sock'));
    expect(out).toContain(`bash start-nanoclaw.sh (from ${process.cwd()})`);
  });

  it('leaves service names to the embedding project', () => {
    vi.stubEnv('NANOCLAW_EMBEDDED_ROOT', '/srv/host');
    try {
      const out = formatTransportError(new Error('connect ENOENT /srv/host/data/ncl.sock'));
      expect(out).toContain('embedded in /srv/host;');
      expect(out).not.toContain('launchctl');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('renders the same on ECONNREFUSED', () => {
    const out = formatTransportError(new Error('connect ECONNREFUSED'));
    expect(out).toContain(getLaunchdLabel());
    expect(out).toContain(getSystemdUnit());
  });

  it('falls back to a generic transport error for other failures', () => {
    const out = formatTransportError(new Error('some unrelated failure'));
    expect(out).toBe('ncl: transport error: some unrelated failure\n');
    expect(out).not.toContain('launchctl');
    expect(out).not.toContain('systemctl');
  });
});
