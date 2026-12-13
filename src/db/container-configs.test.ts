/**
 * ensureContainerConfig provider stamping (global-default-provider feature).
 *
 * Two load-bearing guarantees:
 *   1. A fresh row is stamped with the given provider (claude → NULL), so a new
 *      group is created on the instance default.
 *   2. An existing row is never overwritten (INSERT OR IGNORE), so enabling a
 *      non-claude default never retroactively flips existing groups.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { ContainerConfigRow } from '../types.js';
import * as connection from './connection.js';

import { initTestDb, closeDb } from './connection.js';
import { runMigrations } from './migrations/index.js';
import { createAgentGroup } from './agent-groups.js';
import {
  compareAndSwapSelfModConfig,
  createContainerConfig,
  createContainerConfigIfAbsent,
  ensureContainerConfig,
  getContainerConfig,
  updateContainerConfigJson,
  updateContainerConfigScalars,
} from './container-configs.js';

describe('package policy on config writes', () => {
  const row = { packages_apt: '["fixture-a"]', packages_npm: '["@fixture/tool"]' } as ContainerConfigRow;
  const run = vi.fn(async () => ({ changes: 1 }));
  const get = vi.fn(async () => row);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(connection, 'getDb').mockReturnValue({ get, run } as unknown as ReturnType<typeof connection.getDb>);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('checks both serialized lists before insert', async () => {
    await expect(createContainerConfig({ ...row, packages_apt: '[' })).rejects.toThrow(/packages_apt/);
    await expect(createContainerConfig({ ...row, packages_npm: '[false]' })).rejects.toThrow(/packages_npm/);
    expect(run).not.toHaveBeenCalled();
    await createContainerConfig(row);
    expect(run).toHaveBeenCalledOnce();
  });

  it('rejects invalid replacements and checks the combined count against stored packages', async () => {
    await expect(updateContainerConfigJson('ag', 'packages_npm', 'fixture')).rejects.toThrow(/packages_npm/);
    await expect(updateContainerConfigJson('ag', 'packages_apt', ['fixture', 'bad name'])).rejects.toThrow(
      /packages_apt/,
    );
    await expect(updateContainerConfigJson('ag', 'packages_npm', Array(20).fill('fixture'))).rejects.toThrow(/20/);
    get.mockResolvedValueOnce({ ...row, packages_apt: 'null' });
    await expect(updateContainerConfigJson('ag', 'packages_npm', [])).rejects.toThrow(/packages_apt/);
    expect(run).not.toHaveBeenCalled();
  });

  it('conditions the write on the checked sibling list and reports conflicts', async () => {
    await updateContainerConfigJson('ag', 'packages_npm', ['@fixture/new']);
    expect(run).toHaveBeenCalledWith(
      expect.stringContaining('AND packages_apt = ?'),
      '["@fixture/new"]',
      expect.any(String),
      'ag',
      row.packages_apt,
      row.packages_npm,
    );
    run.mockResolvedValueOnce({ changes: 0 });
    await expect(updateContainerConfigJson('ag', 'packages_apt', [])).rejects.toThrow(/retry/);
  });
});

async function makeGroup(id: string): Promise<void> {
  await createAgentGroup({ id, name: id, folder: id, agent_provider: null, created_at: new Date().toISOString() });
}

describe('self-mod configuration compare-and-swap', () => {
  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await makeGroup('ag');
    await ensureContainerConfig('ag');
  });
  afterEach(async () => {
    await closeDb();
  });

  it.each(['packages_apt', 'packages_npm', 'mcp_servers'] as const)(
    'rejects stale %s even with an identical timestamp',
    async (column) => {
      const prior = (await getContainerConfig('ag'))!;
      const manual = column === 'mcp_servers' ? '{"docs":{"command":"manual"}}' : '["manual"]';
      await connection.getDb().run(`UPDATE container_configs SET ${column} = ? WHERE agent_group_id = ?`, manual, 'ag');
      expect(await compareAndSwapSelfModConfig(prior, { apt: ['new'], npm: ['tool'] })).toBe(false);
      expect(await compareAndSwapSelfModConfig(prior, { servers: { docs: { command: 'new' } } })).toBe(false);
      expect(await getContainerConfig('ag')).toEqual({ ...prior, [column]: manual });
    },
  );

  it.each(['skills', 'additional_mounts', 'mcp_servers', 'packages_apt', 'packages_npm'] as const)(
    'rejects a stale %s edit but allows complete setup replacements',
    async (column) => {
      const prior = (await getContainerConfig('ag'))!;
      const manual = column === 'mcp_servers' ? { docs: { command: 'manual' } } : ['manual'];
      await updateContainerConfigJson('ag', column, manual, prior);
      const replacement = column === 'mcp_servers' ? {} : [];
      await expect(updateContainerConfigJson('ag', column, replacement, prior)).rejects.toThrow(/changed/);
      expect((await getContainerConfig('ag'))![column]).toBe(JSON.stringify(manual));
      await updateContainerConfigJson('ag', column, replacement);
      expect((await getContainerConfig('ag'))![column]).toBe(JSON.stringify(replacement));
    },
  );

  it('checks the original sibling list and group identity', async () => {
    const prior = (await getContainerConfig('ag'))!;
    await updateContainerConfigJson('ag', 'packages_apt', ['manual']);
    await expect(updateContainerConfigJson('ag', 'packages_npm', ['new'], prior)).rejects.toThrow(/changed/);
    await expect(updateContainerConfigJson('other', 'skills', [], prior)).rejects.toThrow(/mismatch/);
  });

  it('lets concurrent initialization win over backfill without weakening strict insert', async () => {
    const prior = (await getContainerConfig('ag'))!;
    expect(await createContainerConfigIfAbsent({ ...prior, model: 'legacy' })).toBe(false);
    expect(await getContainerConfig('ag')).toEqual(prior);
    await expect(createContainerConfig(prior)).rejects.toThrow();
    await makeGroup('fresh');
    expect(await createContainerConfigIfAbsent({ ...prior, agent_group_id: 'fresh' })).toBe(true);
  });

  it('compares the raw stored JSON and leaves unrelated settings untouched', async () => {
    await connection
      .getDb()
      .run('UPDATE container_configs SET packages_apt = ? WHERE agent_group_id = ?', '[ "manual" ]', 'ag');
    const prior = (await getContainerConfig('ag'))!;
    await updateContainerConfigScalars('ag', { model: 'manual' });
    expect(await compareAndSwapSelfModConfig(prior, { servers: { docs: { command: 'new' } } })).toBe(true);
    expect(await getContainerConfig('ag')).toMatchObject({
      model: 'manual',
      packages_apt: prior.packages_apt,
      mcp_servers: '{"docs":{"command":"new"}}',
    });
  });
});

describe('ensureContainerConfig provider stamping', () => {
  beforeEach(async () => {
    const db = await initTestDb();
    await runMigrations(db);
  });
  afterEach(async () => {
    await closeDb();
  });

  it('stamps a non-default provider on a fresh row; claude is stored as NULL', async () => {
    await makeGroup('ag-codex');
    await ensureContainerConfig('ag-codex', 'codex');
    expect((await getContainerConfig('ag-codex'))?.provider).toBe('codex');

    await makeGroup('ag-claude');
    await ensureContainerConfig('ag-claude', 'claude');
    expect((await getContainerConfig('ag-claude'))?.provider).toBeNull();

    // Casing is normalized to match what resolution lowercases to.
    await makeGroup('ag-cased');
    await ensureContainerConfig('ag-cased', 'Codex');
    expect((await getContainerConfig('ag-cased'))?.provider).toBe('codex');

    await makeGroup('ag-cased-claude');
    await ensureContainerConfig('ag-cased-claude', 'Claude');
    expect((await getContainerConfig('ag-cased-claude'))?.provider).toBeNull();
  });

  it('never overwrites an existing row — existing groups are not flipped', async () => {
    await makeGroup('ag-existing');
    await ensureContainerConfig('ag-existing', 'codex'); // existing group already on codex
    expect((await getContainerConfig('ag-existing'))?.provider).toBe('codex');

    // A later bare ensure (defensive re-init, or a changed instance default)
    // must NOT change it — INSERT OR IGNORE keeps the row frozen.
    await ensureContainerConfig('ag-existing');
    expect((await getContainerConfig('ag-existing'))?.provider).toBe('codex');
  });

  it('sets and clears the timezone override (NULL = follow the install default)', async () => {
    await makeGroup('ag-tz');
    await ensureContainerConfig('ag-tz');
    expect((await getContainerConfig('ag-tz'))?.timezone).toBeNull();

    await updateContainerConfigScalars('ag-tz', { timezone: 'Asia/Tokyo' });
    expect((await getContainerConfig('ag-tz'))?.timezone).toBe('Asia/Tokyo');

    // `ncl groups config update --timezone ""` maps to null — the clear path.
    await updateContainerConfigScalars('ag-tz', { timezone: null });
    expect((await getContainerConfig('ag-tz'))?.timezone).toBeNull();
  });
});
