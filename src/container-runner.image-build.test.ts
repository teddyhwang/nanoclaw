import fs from 'fs';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const root = mkdtempSync(join(tmpdir(), 'image-build-'));
  return { root, dataDir: join(root, 'My NanoClaw', 'data') };
});

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: vi.fn((_bin, _args, _options, done) => done(null, { stdout: 'sha256:fixture' })),
}));
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  DATA_DIR: fixture.dataDir,
  CONTAINER_IMAGE: 'nanoclaw-agent:fixture',
  CONTAINER_IMAGE_BASE: 'nanoclaw-agent',
}));
vi.mock('./db/agent-groups.js', () => ({
  getAgentGroup: vi.fn(async (id: string) => ({ id })),
}));
vi.mock('./db/container-configs.js', () => ({
  getContainerConfig: vi.fn(),
  updateContainerConfigScalars: vi.fn(async () => undefined),
}));
vi.mock('./drivers/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./drivers/index.js')>()),
  getSessionDriver: () => ({ capabilities: () => ({ imageBuild: true }) }),
}));
vi.mock('./log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { execFile } from 'child_process';
import { buildAgentGroupImage, refreshStaleGroupImage } from './container-runner.js';
import { getContainerConfig, updateContainerConfigScalars } from './db/container-configs.js';
import { log } from './log.js';
import type { ContainerConfigRow } from './types.js';

const row = {
  packages_apt: '["fixture-a+1","fixture-b"]',
  packages_npm: '["@fixture/tool","fixture-cli"]',
  image_tag: 'nanoclaw-agent:ag-1',
} as ContainerConfigRow;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getContainerConfig).mockResolvedValue(row);
  fs.mkdirSync(fixture.dataDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(fixture.root, { recursive: true, force: true });
});

describe('buildAgentGroupImage package policy', () => {
  it('keeps every package and passes a path containing spaces as one argument', async () => {
    const write = vi.spyOn(fs, 'writeFileSync');
    try {
      await buildAgentGroupImage('ag-1');
      const file = path.join(fixture.dataDir, 'Dockerfile.ag-1');
      expect(write).toHaveBeenCalledWith(file, expect.stringContaining('apt-get install -y fixture-a+1 fixture-b '));
      expect(write).toHaveBeenCalledWith(file, expect.stringContaining('pnpm install -g @fixture/tool fixture-cli\n'));
      expect(vi.mocked(execFile).mock.calls.map((call) => call[1])).toEqual([
        ['image', 'inspect', '--format', '{{.Id}}', 'nanoclaw-agent:fixture'],
        ['build', '-t', 'nanoclaw-agent:ag-1', '-f', file, '.'],
      ]);
    } finally {
      write.mockRestore();
    }
  });

  it.each([
    { packages_apt: '["fixture-a","bad name"]' },
    { packages_npm: '["@fixture/tool",null]' },
    { packages_apt: '""' },
    { packages_npm: '{' },
    { packages_npm: JSON.stringify(Array(19).fill('fixture-cli')) },
  ])('rejects invalid stored lists before image inspection, build or pinning: %j', async (invalid) => {
    vi.mocked(getContainerConfig).mockResolvedValue({ ...row, ...invalid });
    await expect(buildAgentGroupImage('ag-1')).rejects.toThrow(/Invalid package/);
    await refreshStaleGroupImage('ag-1', row.image_tag);
    expect(log.warn).toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
    expect(updateContainerConfigScalars).not.toHaveBeenCalled();
    expect(fs.readdirSync(fixture.dataDir)).toEqual([]);
  });
});
