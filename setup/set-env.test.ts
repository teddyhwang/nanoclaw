import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readEnvFile } from '../src/env.js';
import { log } from '../src/log.js';
import { emitStatus } from './status.js';
import { removeEnvVar, run, upsertEnvVar, upsertEnvVars } from './set-env.js';

vi.mock('../src/log.js', () => ({ log: { info: vi.fn(), debug: vi.fn() } }));
vi.mock('./status.js', () => ({ emitStatus: vi.fn() }));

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

describe('set-env input', () => {
  const key = 'TELEGRAM_BOT_TOKEN_TEST';
  const args = ['--key', key, '--stdin'];

  function pipe(input: string | Buffer, isTTY = false) {
    const stream = Object.assign(Readable.from([input]), { isTTY });
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(stream as typeof process.stdin);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['', '\n', '\r\n'])('accepts one line with terminator %# without logging its contents', async (end) => {
    const value = '  synthetic=value  ';
    pipe(value + end);
    await run(args);
    expect(fs.readFileSync(path.join(root, '.env'), 'utf8')).toBe(`${key}=${value}\n`);
    expect(log.info).toHaveBeenCalledExactlyOnceWith('Updated .env', { key, existed: false });
    expect(emitStatus).toHaveBeenCalledExactlyOnceWith('SET_ENV', { KEY: key, EXISTED: false, STATUS: 'success' });
  });

  it.each(['', '\n', '  ', 'synthetic\n\n', 'synthetic\r', 'synthetic\nother', 'synthetic\0', Buffer.from([255])])(
    'rejects invalid private input %# without writing or echoing it',
    async (input) => {
      pipe(input);
      await expect(run(args)).rejects.toThrow(/^(?!.*synthetic).*(stdin|multiline)/);
      expect(fs.readdirSync(root)).toEqual([]);
      expect(log.info).not.toHaveBeenCalled();
      expect(emitStatus).not.toHaveBeenCalled();
    },
  );

  it('bounds aggregate stdin bytes without writing a truncated value', async () => {
    const stream = Readable.from([Buffer.alloc(65536, 97), Buffer.from('b')]);
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(stream as typeof process.stdin);
    await expect(run(args)).rejects.toThrow(/stdin/);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('does not expose the underlying stream error', async () => {
    pipe('');
    process.stdin.destroy(new Error('synthetic private input'));
    await expect(run(args)).rejects.toMatchObject({ message: 'Could not read UTF-8 input from --stdin' });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('refuses an echoing terminal', async () => {
    pipe('synthetic', true);
    await expect(run(args)).rejects.toThrow('terminal');
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it.each(['TELEGRAM_BOT_TOKEN', key, 'UNKNOWN_SETTING'])('requires stdin for %s', async (name) => {
    await expect(run(['--key', name, '--value', 'synthetic'])).rejects.toThrow(
      '--value is restricted to public settings; use --stdin',
    );
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it.each([
    ['DEFAULT_AGENT_PROVIDER', 'codex'],
    ['DEFAULT_AGENT_PROVIDER', 'cursor'],
    ['TELEGRAM_INSTANCES', 'one,two'],
  ])('allows public --value for %s', async (name, value) => {
    await run(['--key', name, '--value', value]);
    expect(readEnvFile([name], root)).toEqual({ [name]: value });
  });

  it.each([
    ['--stdin'],
    ['--key', key],
    ['--key', key, '--value'],
    [...args, '--stdin'],
    [...args, '--value', 'synthetic'],
    [...args, '--key', key],
    [...args, 'synthetic'],
    ['--key', 'DEFAULT_AGENT_PROVIDER', '--value', '--stdin'],
  ])('rejects malformed or ambiguous options %# before reading', async (...options) => {
    const stdin = vi.spyOn(process, 'stdin', 'get');
    await expect(run(options)).rejects.toThrow('exactly one');
    expect(stdin).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });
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
