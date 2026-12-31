/** bin/ncl picks the folder whose data/ holds the live host socket. */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const LAUNCHER = path.resolve(import.meta.dirname, '../../bin/ncl');
let tmp: string;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ncl-launcher-')));
  fs.mkdirSync(path.join(tmp, 'elsewhere'));
  // Stand-in for pnpm: report where the launcher ran and what it passed.
  fs.writeFileSync(path.join(tmp, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "$PWD" "$NANOCLAW_EMBEDDED_ROOT" "$@"\n', {
    mode: 0o755,
  });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function install(root: string): string {
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  const script = path.join(root, 'bin/ncl');
  fs.copyFileSync(LAUNCHER, script);
  fs.chmodSync(script, 0o755);
  return script;
}

function run(script: string): string[] {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${tmp}:${process.env.PATH}` };
  delete env.NANOCLAW_EMBEDDED_ROOT;
  return execFileSync(script, ['messaging-groups', 'list'], { cwd: path.join(tmp, 'elsewhere'), env })
    .toString()
    .split('\n')
    .slice(0, -1);
}

function expected(runDir: string, embeddedRoot: string, checkout: string): string[] {
  return [runDir, embeddedRoot, 'exec', 'tsx', path.join(checkout, 'src/cli/client.ts'), 'messaging-groups', 'list'];
}

describe('bin/ncl', () => {
  it('runs a standalone checkout from its own root, from any folder', () => {
    const checkout = path.join(tmp, 'nanoclaw');
    expect(run(install(checkout))).toEqual(expected(checkout, '', checkout));
  });

  it('stays standalone under a packages/ folder that does not embed it', () => {
    const checkout = path.join(tmp, 'work/packages/nanoclaw');
    expect(run(install(checkout))).toEqual(expected(checkout, '', checkout));
  });

  it('runs from the host root when embedded as packages/nanoclaw, including through symlinks', () => {
    const host = path.join(tmp, 'host');
    const checkout = path.join(host, 'packages/nanoclaw');
    const script = install(checkout);
    fs.writeFileSync(path.join(host, '.gitmodules'), '[submodule "packages/nanoclaw"]\n\tpath = packages/nanoclaw\n');
    expect(run(script)).toEqual(expected(host, host, checkout));

    fs.symlinkSync(script, path.join(tmp, 'direct'));
    fs.symlinkSync('direct', path.join(tmp, 'chained'));
    expect(run(path.join(tmp, 'chained'))).toEqual(expected(host, host, checkout));
  });
});
