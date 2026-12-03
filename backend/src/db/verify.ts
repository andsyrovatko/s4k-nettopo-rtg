import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.js';
import { closeDb, openDatabase, readDbPragmas } from './connection.js';
import { runMigrations } from './migrate.js';
import { seedInitialSuperadmin } from '../auth/seed.js';
import { verifyPassword } from '../auth/password.js';

const EXPECTED_TABLES = [
  'schema_migrations',
  'users',
  'hosts',
  'interfaces',
  'interfaces_fts',
  'interface_poll_state',
  'metrics_1m',
  'metrics_5m',
  'metrics_30m',
  'metrics_2h',
  'metrics_1d',
  'rollup_state',
  'user_start_charts',
  'app_settings',
  'system_events',
  'host_status_spans',
  'ip_login_blocks',
];

function readExpectedMigrationVersions(): number[] {
  const migrationsDir = fileURLToPath(new URL('./migrations', import.meta.url));
  return fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => /^(\d+)_.*\.sql$/.exec(entry.name)?.[1])
    .filter((v): v is string => Boolean(v))
    .map((v) => Number.parseInt(v, 10))
    .sort((a, b) => a - b);
}

async function runVerification(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-rtg-verify-'));
  const tempDbPath = path.join(tempDir, 'verify.sqlite');

  const db = openDatabase(tempDbPath);
  try {
    // 1. Idempotent migrations
    const expectedVersions = readExpectedMigrationVersions();
    assert.ok(expectedVersions.length > 0, 'Expected at least one migration file');
    const first = runMigrations(db);
    assert.deepEqual(
      first.applied,
      expectedVersions,
      `First migration run should apply versions ${expectedVersions[0]}..${expectedVersions[expectedVersions.length - 1]}`,
    );
    assert.equal(first.total, expectedVersions.length, 'Total migration count should match files on disk');
    const second = runMigrations(db);
    assert.deepEqual(second.applied, [], 'Second migration run should be a no-op');

    // 2. PRAGMA verification
    const pragmas = readDbPragmas(db);
    assert.equal(pragmas.journalMode.toLowerCase(), 'wal', 'journal_mode must be wal');
    assert.equal(pragmas.foreignKeys, 1, 'foreign_keys must be enabled');
    assert.equal(pragmas.cacheSize, -32768, 'cache_size must be -32768');
    assert.equal(pragmas.autoVacuum, 2, 'auto_vacuum must be 2 (INCREMENTAL)');
    assert.equal(pragmas.mmapSize, 0, 'mmap_size must be 0');

    // 3. Table existence check
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
      .all() as { name: string }[];
    const tableSet = new Set(tableRows.map((row) => row.name));
    for (const table of EXPECTED_TABLES) {
      assert.ok(tableSet.has(table), `Expected table/vtable ${table} to exist`);
    }

    // 4. FTS5 trigram trigger consistency (Cyrillic UTF-8)
    const now = Math.floor(Date.now() / 1000);
    const hostInsert = db
      .prepare(
        `INSERT INTO hosts (hostname, group_name, source_path, ip, snmp_community, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('verify-sw-01', 'corporate', 'corporate_switches/verify-sw-01', '192.0.2.10', 'publicro', now, now);

    const ifInsert = db
      .prepare(
        `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, if_alias, speed_bps, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(hostInsert.lastInsertRowid, 1, 'GigabitEthernet0/1', 'Gi0/1', 'Аплинк на 4-й корпус', 1_000_000_000, now);

    const initialSearch = db
      .prepare(
        `SELECT i.id FROM interfaces_fts f
         JOIN interfaces i ON i.id = f.rowid
         WHERE interfaces_fts MATCH ?`,
      )
      .all('"корпус"') as { id: number }[];
    assert.equal(initialSearch.length, 1, 'FTS5 trigram should match Cyrillic substring after insert');

    db.prepare('UPDATE interfaces SET custom_alias = ? WHERE id = ?').run('Магистраль-Корп4', ifInsert.lastInsertRowid);
    const updatedSearch = db
      .prepare(
        `SELECT i.id FROM interfaces_fts f
         JOIN interfaces i ON i.id = f.rowid
         WHERE interfaces_fts MATCH ?`,
      )
      .all('"Магистраль"') as { id: number }[];
    assert.equal(updatedSearch.length, 1, 'FTS5 trigram should match updated custom_alias');

    // 5. WITHOUT ROWID metric tables insert & query
    const ifId = Number(ifInsert.lastInsertRowid);
    db.prepare('INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps) VALUES (?, ?, ?, ?)').run(
      ifId,
      now - 60,
      125_000_000,
      64_000_000,
    );
    for (const table of ['metrics_5m', 'metrics_30m', 'metrics_2h', 'metrics_1d'] as const) {
      db.prepare(
        `INSERT INTO ${table} (interface_id, ts, in_avg, in_max, out_avg, out_max, samples)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(ifId, now - 300, 100_000, 200_000, 50_000, 80_000, 5);

      const row = db
        .prepare(`SELECT samples FROM ${table} WHERE interface_id = ? AND ts = ?`)
        .get(ifId, now - 300) as { samples: number } | undefined;
      assert.equal(row?.samples, 5, `Query on ${table} should return inserted row`);
    }

    db.prepare('DELETE FROM interfaces WHERE id = ?').run(ifId);
    const afterDelete = db
      .prepare('SELECT rowid FROM interfaces_fts WHERE interfaces_fts MATCH ?')
      .all('"Магистраль"') as { rowid: number }[];
    assert.equal(afterDelete.length, 0, 'FTS5 delete trigger should remove deleted interface');

    // 6. Superadmin seeding + Argon2id check
    const config = loadConfig({
      ...process.env,
      DB_PATH: tempDbPath,
      ADMIN_USER: process.env.ADMIN_USER || 'verify_admin',
      ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || 'VerifyPass123!',
    });

    const seed1 = await seedInitialSuperadmin(db, config);
    assert.equal(seed1.seeded, true, 'First seed should create superadmin');
    const seed2 = await seedInitialSuperadmin(db, config);
    assert.equal(seed2.seeded, false, 'Second seed should be idempotent');

    const userRow = db
      .prepare('SELECT username, password_hash, role, theme, language FROM users WHERE username = ?')
      .get(config.adminUser) as
      | { username: string; password_hash: string; role: string; theme: string; language: string }
      | undefined;

    assert.ok(userRow, 'Seeded superadmin row must exist');
    assert.equal(userRow.role, 'superadmin');
    assert.equal(userRow.theme, 'system');
    assert.equal(userRow.language, 'en');
    assert.equal(await verifyPassword(userRow.password_hash, config.adminPassword), true, 'Argon2id verify must pass');

    console.log('Phase 1 DB verification PASSED:', {
      tables: EXPECTED_TABLES.length,
      pragmas,
      fts5Cyrillic: 'ok',
      withoutRowidTiers: ['metrics_1m', 'metrics_5m', 'metrics_30m', 'metrics_2h', 'metrics_1d'],
      superadminSeed: userRow.username,
    });
  } finally {
    closeDb(db);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runVerification().catch((err: unknown) => {
  console.error('Phase 1 DB verification FAILED:', err);
  process.exit(1);
});
