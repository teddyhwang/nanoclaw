import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readEnvFile } from '../src/env.js';
import { removeEnvVar, upsertEnvVar, upsertEnvVars } from './set-env.js';

let root: string;
const cwd = process.cwd();
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'env-write-'));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
  expect(process.cwd()).toBe(cwd);
});

describe('atomic configuration writes', () => {
  it('writes single and batch updates to the explicit project root', () => {
    const projectRoot = path.join(root, 'selected-project');
    fs.mkdirSync(projectRoot);
    fs.writeFileSync(path.join(root, '.env'), 'TOKEN=current-directory\n');
    fs.writeFileSync(path.join(projectRoot, '.env'), 'TOKEN=old\n');

    expect(upsertEnvVar('TOKEN', 'single-update', projectRoot)).toEqual({ existed: true });
    expect(readEnvFile(['TOKEN'], projectRoot)).toEqual({ TOKEN: 'single-update' });
    expect([...upsertEnvVars({ TOKEN: 'batch-update', URL: 'https://selected.test' }, projectRoot)]).toEqual(['TOKEN']);
    expect(readEnvFile(['TOKEN', 'URL'], projectRoot)).toEqual({
      TOKEN: 'batch-update',
      URL: 'https://selected.test',
    });
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe('TOKEN=current-directory\n');
    expect(fs.readdirSync(projectRoot)).toEqual(['.env']);
  });

  it('replaces duplicate and whitespace assignments the host reader accepts, preserving unrelated content', () => {
    fs.writeFileSync(path.join(root, '.env'), '# keep\nTOKEN=old\nUNRELATED="literal"\n TOKEN = older\nTOKEN=\n', {
      mode: 0o640,
    });
    expect([...upsertEnvVars({ TOKEN: 'new', URL: 'https://selected.test' })]).toEqual(['TOKEN']);
    expect(readEnvFile(['TOKEN', 'URL', 'UNRELATED'], root)).toEqual({
      TOKEN: 'new',
      URL: 'https://selected.test',
      UNRELATED: 'literal',
    });
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe(
      '# keep\nTOKEN=new\nUNRELATED="literal"\nURL=https://selected.test\n',
    );
    expect(fs.statSync(path.join(root, '.env')).mode & 0o777).toBe(0o600);
  });

  it.each(['writeFileSync', 'renameSync'] as const)(
    'keeps the old file on %s failure and removes temporary files',
    (operation) => {
      const file = path.join(root, '.env');
      fs.writeFileSync(file, 'URL=old\nTOKEN=old\n');
      vi.spyOn(fs, operation).mockImplementationOnce(() => {
        throw new Error('disk failure');
      });
      expect(() => upsertEnvVars({ URL: 'new', TOKEN: 'new' })).toThrow('disk failure');
      expect(fs.readFileSync(file, 'utf8')).toBe('URL=old\nTOKEN=old\n');
      expect(fs.readdirSync(root)).toEqual(['.env']);
    },
  );

  it.each([
    [0o777, 0o600],
    [0o400, 0o400],
  ])('limits replacement permissions for mode %i', (before, after) => {
    const file = path.join(root, '.env');
    fs.writeFileSync(file, 'SETTING=old\n');
    fs.chmodSync(file, before);
    upsertEnvVar('SETTING', 'new');
    expect(fs.statSync(file).mode & 0o777).toBe(after);
    expect(fs.readFileSync(file, 'utf8')).toBe('SETTING=new\n');
  });

  it('updates the target of a relative link without replacing the link', () => {
    const file = path.join(root, '.env');
    const target = path.join(root, 'config', 'settings');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, 'SETTING=old\nKEEP=yes\n');
    fs.symlinkSync('config/settings', file);
    fs.chmodSync(target, 0o644);
    upsertEnvVar('SETTING', 'new');
    expect(fs.readFileSync(target, 'utf8')).toBe('SETTING=new\nKEEP=yes\n');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    fs.chmodSync(target, 0o640);
    expect(removeEnvVar('SETTING')).toEqual({ existed: true });
    expect(fs.readlinkSync(file)).toBe('config/settings');
    expect(fs.readFileSync(target, 'utf8')).toBe('KEEP=yes\n');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  it('leaves a dangling link intact', () => {
    const file = path.join(root, '.env');
    fs.symlinkSync('missing', file);
    expect(() => upsertEnvVar('SETTING', 'new')).toThrow();
    expect(fs.readlinkSync(file)).toBe('missing');
  });

  it.each(['\n', '\r', '\0', '\t', '\x1b', '\x7f', '\x85', '\u2028', '\u2029'])(
    'rejects control or line separator %# before writing any settings',
    (character) => {
      expect(() => upsertEnvVars({ FIRST: 'ok', SECOND: `a${character}b` })).toThrow('multiline');
      expect(fs.readdirSync(root)).toEqual([]);
    },
  );

  it('creates a private file', () => {
    expect(fs.readdirSync(root)).toEqual([]);
    upsertEnvVars({ TOKEN: 'new' });
    expect(fs.statSync(path.join(root, '.env')).mode & 0o777).toBe(0o600);
  });
});
