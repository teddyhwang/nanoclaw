/**
 * Step: set-env — Write or update a KEY=VALUE in .env.
 *
 * Usage:
 *   pnpm exec tsx setup/index.ts --step set-env -- \
 *     --key TELEGRAM_BOT_TOKEN --stdin
 *   Pipe one private line to stdin. Only public settings may use --value.
 *
 * Exists so channel-install flows don't have to invent grep/sed/rm pipelines
 * (which can't be allowlisted tightly — sed can read any file, and each
 * segment of an && chain is matched separately).
 *
 * Logs the key but never the value.
 */
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'node:crypto';

import { log } from '../src/log.js';
import { emitStatus } from './status.js';

/**
 * Upsert a `KEY=VALUE` line into the project's `.env`, returning whether the
 * key already existed. The canonical writer for new `.env` edits (legacy setup
 * steps still write directly) so flows don't invent grep/sed pipelines (which
 * can't be allowlisted tightly).
 */
export function upsertEnvVar(key: string, value: string, projectRoot = process.cwd()): { existed: boolean } {
  return { existed: upsertEnvVars({ [key]: value }, projectRoot).has(key) };
}

/** Commit related settings together, removing every assignment the reader accepts.
 * A failed write or rename leaves the previous configuration intact. */
export function upsertEnvVars(values: Record<string, string>, projectRoot = process.cwd()): Set<string> {
  for (const [key, value] of Object.entries(values)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Invalid env key: ${key} (must be UPPER_SNAKE_CASE)`);
    if (/[\p{Cc}\u2028\u2029]/u.test(value)) {
      throw new Error(`Invalid multiline or control character in env value for ${key}`);
    }
  }
  const namedFile = path.join(projectRoot, '.env');
  // Resolve links before replacement; a dangling link must not be overwritten.
  const exists = fs.lstatSync(namedFile, { throwIfNoEntry: false });
  const envFile = exists ? fs.realpathSync(namedFile) : namedFile;
  const content = exists ? fs.readFileSync(envFile, 'utf8') : '';
  const existed = new Set<string>();
  const lines = content.split(/(?<=\n)/).map((line) => {
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    const key = trimmed.slice(0, eq).trim();
    if (trimmed.startsWith('#') || eq < 0 || !Object.hasOwn(values, key)) return line;
    if (existed.has(key)) return '';
    existed.add(key);
    return `${key}=${values[key]}\n`;
  });
  let next = lines.join('');
  if (next && !next.endsWith('\n')) next += '\n';
  next += Object.entries(values)
    .filter(([key]) => !existed.has(key))
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
  replaceEnvFile(envFile, next, exists ? fs.statSync(envFile).mode : undefined);
  return existed;
}

function replaceEnvFile(envFile: string, next: string, mode?: number): void {
  const temporary = `${envFile}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, next);
    if (mode !== undefined) fs.fchmodSync(fd, mode & 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, envFile);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Remove a key's line from `.env` entirely, returning whether it was there.
 *
 * Distinct from writing an empty or `false` value: for keys where setup tells
 * "unset" and "answered no" apart, only removal restores the unanswered state.
 */
export function removeEnvVar(key: string): { existed: boolean } {
  const namedFile = path.join(process.cwd(), '.env');
  if (!fs.existsSync(namedFile)) return { existed: false };
  const envFile = fs.realpathSync(namedFile);
  const content = fs.readFileSync(envFile, 'utf-8');
  const lineRegex = new RegExp(`^${key}=.*\\n?`, 'm');
  if (!lineRegex.test(content)) return { existed: false };
  replaceEnvFile(envFile, content.replace(lineRegex, ''), fs.statSync(envFile).mode);
  return { existed: true };
}

const publicSettings = new Set(['DEFAULT_AGENT_PROVIDER', 'TELEGRAM_INSTANCES']);

async function readPrivateLine(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('Pipe one private line to --stdin instead of typing at a terminal');
  let value: string;
  try {
    const bytes = Buffer.alloc(64 * 1024);
    let length = 0;
    for await (const part of process.stdin) {
      const chunk = typeof part === 'string' ? Buffer.from(part) : part;
      if (chunk.length > bytes.length - length) throw new Error('oversized input');
      bytes.set(chunk, length);
      length += chunk.length;
    }
    value = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)).replace(/\r?\n$/, '');
  } catch {
    // A stream error may contain input bytes. Never attach it to a public error.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('Could not read UTF-8 input from --stdin');
  }
  if (!value.trim()) throw new Error('--stdin requires one non-empty line');
  return value;
}

export async function run(args: string[]): Promise<void> {
  const usage = 'Expected --key <KEY> and exactly one of --stdin or --value <PUBLIC_VALUE>';
  let key: string | undefined;
  let value: string | undefined;
  let stdin = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--stdin' && !stdin) {
      stdin = true;
      continue;
    }
    const arg = args[++i];
    if (arg === undefined || arg.startsWith('--')) throw new Error(usage);
    if (flag === '--key' && key === undefined) key = arg;
    else if (flag === '--value' && value === undefined) value = arg;
    else throw new Error(usage);
  }
  if (!key || !/^[A-Z][A-Z0-9_]*$/.test(key) || stdin === (value !== undefined)) throw new Error(usage);
  if (value === undefined) value = await readPrivateLine();
  else if (!publicSettings.has(key)) throw new Error('--value is restricted to public settings; use --stdin');

  const { existed } = upsertEnvVar(key, value);
  log.info('Updated .env', { key, existed });

  emitStatus('SET_ENV', {
    KEY: key,
    EXISTED: existed,
    STATUS: 'success',
  });
}
