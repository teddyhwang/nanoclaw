import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { PERSONA_MAX_BYTES, PERSONA_PREPEND_FILE, readGroupPersona, stageGroupPersona } from './group-persona.js';
import { log } from './log.js';

const TMP = '/tmp/nanoclaw-group-persona-test';

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
});

afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('readGroupPersona', () => {
  it('returns null when the prepend file is absent', () => {
    expect(readGroupPersona(TMP)).toBeNull();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('returns null for an empty / whitespace-only file', () => {
    fs.writeFileSync(path.join(TMP, PERSONA_PREPEND_FILE), '  \n\n');
    expect(readGroupPersona(TMP)).toBeNull();
  });

  it('returns the trimmed content when present', () => {
    fs.writeFileSync(path.join(TMP, PERSONA_PREPEND_FILE), '\nYou are an SDR agent.\n\n');
    expect(readGroupPersona(TMP)).toBe('You are an SDR agent.');
  });

  it('does not follow a symlink', () => {
    const target = path.join(TMP, 'outside.md');
    fs.writeFileSync(target, 'host-only content\n');
    fs.symlinkSync(target, path.join(TMP, PERSONA_PREPEND_FILE));

    expect(readGroupPersona(TMP)).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      'Could not read group standing instructions; omitting persona',
      expect.objectContaining({ file: path.join(TMP, PERSONA_PREPEND_FILE) }),
    );
  });

  it('warns when the prepend file is not a regular file', () => {
    // A directory opens without blocking, so this runs in-process.
    fs.mkdirSync(path.join(TMP, PERSONA_PREPEND_FILE));

    expect(readGroupPersona(TMP)).toBeNull();
    // Fork: AnchoredDir refuses it, so the generic read warning carries the reason.
    expect(log.warn).toHaveBeenCalledWith(
      'Could not read group standing instructions; omitting persona',
      expect.objectContaining({
        file: path.join(TMP, PERSONA_PREPEND_FILE),
        error: expect.stringContaining('not a regular file'),
      }),
    );
  });

  it('refuses a FIFO without blocking', () => {
    execFileSync('mkfifo', [path.join(TMP, PERSONA_PREPEND_FILE)]);
    // Run in a child with a timeout: a blocking open would hang this worker
    // instead of failing the test.
    const source = `
      const { readGroupPersona } = await import('./src/group-persona.ts');
      console.log('persona=' + JSON.stringify(readGroupPersona(process.argv[1])));
    `;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source, TMP], {
      cwd: path.resolve(import.meta.dirname, '..'),
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result.signal, 'readGroupPersona blocked on a FIFO').toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('persona=null');
  }, 30_000);
});

describe('readGroupPersona bounds', () => {
  it('reads a file at the limit and refuses one past it, without reading it whole', () => {
    const file = path.join(TMP, PERSONA_PREPEND_FILE);
    fs.writeFileSync(file, 'a'.repeat(PERSONA_MAX_BYTES));
    expect(readGroupPersona(TMP)).toHaveLength(PERSONA_MAX_BYTES);
    fs.writeFileSync(file, 'a'.repeat(PERSONA_MAX_BYTES + 1));
    const readSync = vi.spyOn(fs, 'readFileSync');
    expect(readGroupPersona(TMP)).toBeNull();
    expect(readSync).not.toHaveBeenCalled();
    readSync.mockRestore();
    expect(log.warn).toHaveBeenCalledWith(
      'Could not read group standing instructions; omitting persona',
      expect.objectContaining({ error: expect.stringContaining('read limit') }),
    );
  });

  it('does not block on a planted FIFO', () => {
    execFileSync('mkfifo', [path.join(TMP, PERSONA_PREPEND_FILE)]);
    expect(readGroupPersona(TMP)).toBeNull();
  });
});

describe('stageGroupPersona', () => {
  it('creates standing instructions once', () => {
    expect(stageGroupPersona(TMP, 'You are concise.\n\n')).toBe(true);
    expect(stageGroupPersona(TMP, 'replacement')).toBe(false);
    expect(fs.readFileSync(path.join(TMP, PERSONA_PREPEND_FILE), 'utf-8')).toBe('You are concise.\n');
  });

  it('does not replace an existing symlink', () => {
    const target = path.join(TMP, 'target.md');
    fs.writeFileSync(target, 'keep me\n');
    fs.symlinkSync(target, path.join(TMP, PERSONA_PREPEND_FILE));

    expect(stageGroupPersona(TMP, 'replacement')).toBe(false);
    expect(fs.readFileSync(target, 'utf-8')).toBe('keep me\n');
  });
});
