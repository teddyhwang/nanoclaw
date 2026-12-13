import { afterEach, expect, it } from 'vitest';

import { closeDb, initSqliteTestDb } from '../connection.js';
import { migration031, rollbackMigration031 } from './031-messaging-group-origins.js';
import { migrations, runMigrations } from './index.js';

afterEach(closeDb);

it('adds no history to existing groups, cascades deletes and rolls back independently', async () => {
  const db = await initSqliteTestDb();
  const position = migrations.indexOf(migration031);
  expect(position).toBeGreaterThan(0);
  await runMigrations(db, migrations.slice(0, position));
  await db.run(`INSERT INTO messaging_groups (id, channel_type, platform_id, instance, name, created_at)
    VALUES ('m','telegram','room','telegram','Configured','2026-01-01T00:00:00Z')`);
  const groups = () => db.all('SELECT * FROM messaging_groups');
  const before = await groups();
  await runMigrations(db, [migration031]);
  await runMigrations(db, [migration031]);
  expect(await db.all('SELECT * FROM messaging_group_origins')).toEqual([]);
  await rollbackMigration031(db);
  expect(await groups()).toEqual(before);
  expect(await db.get('SELECT name FROM schema_version WHERE name = ?', migration031.name)).toBeUndefined();
  expect(await db.get("SELECT name FROM sqlite_master WHERE name = 'messaging_group_origins'")).toBeUndefined();
  await runMigrations(db, [migration031]);
  await db.run("INSERT INTO messaging_group_origins VALUES ('m','telegram','telegram','room','1')");
  await db.run("DELETE FROM messaging_groups WHERE id = 'm'");
  expect(await db.all('SELECT * FROM messaging_group_origins')).toEqual([]);
});
