import { afterEach, expect, it } from 'vitest';
import { closeDb, initSqliteTestDb } from '../connection.js';
import { migration029, rollbackMigration029 } from './029-session-scope.js';
import { migrations, runMigrations } from './index.js';

afterEach(async () => {
  await closeDb();
});

it('adds nullable scope without interpreting current wiring and rolls back without dropping history', async () => {
  const db = await initSqliteTestDb();
  const position = migrations.indexOf(migration029);
  expect(position).toBeGreaterThan(0);
  await runMigrations(db, migrations.slice(0, position));
  const now = new Date().toISOString();
  await db.run("INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('a','a','a',?)", now);
  await db.run(
    "INSERT INTO messaging_groups (id, channel_type, platform_id, instance, created_at) VALUES ('m','test','m','test',?)",
    now,
  );
  await db.run(
    `INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, session_mode, created_at)
    VALUES ('w','m','a','agent-shared',?)`,
    now,
  );
  for (const [id, status] of [
    ['one', 'active'],
    ['two', 'active'],
    ['three', 'closed'],
  ]) {
    await db.run(
      "INSERT INTO sessions (id, agent_group_id, messaging_group_id, status, created_at) VALUES (?, 'a', 'm', ?, ?)",
      id,
      status,
      now,
    );
  }
  const rows = () => db.all<Record<string, unknown>>('SELECT * FROM sessions ORDER BY id');
  const before = await rows();
  await runMigrations(db, [migration029]);
  await runMigrations(db, [migration029]);
  expect(await rows()).toEqual(before.map((row) => ({ ...row, session_mode: null })));
  await rollbackMigration029(db);
  expect(await rows()).toEqual(before);
  expect(await db.get('SELECT name FROM schema_version WHERE name = ?', migration029.name)).toBeUndefined();
  await runMigrations(db, [migration029]);
  expect(await rows()).toEqual(before.map((row) => ({ ...row, session_mode: null })));
});
