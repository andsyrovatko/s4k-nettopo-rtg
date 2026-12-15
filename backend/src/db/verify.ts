import '../testEnv.js';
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
    assert.equal(pragmas.synchronous, 1, 'synchronous must be 1 (NORMAL)');
    assert.equal(pragmas.foreignKeys, 1, 'foreign_keys must be enabled');
    assert.equal(pragmas.busyTimeout, 15000, 'busy_timeout must be 15000');
    assert.equal(pragmas.tempStore, 2, 'temp_store must be 2 (MEMORY)');
    assert.equal(pragmas.walAutocheckpoint, 0, 'wal_autocheckpoint must be 0 (managed passive checkpointing)');
    assert.equal(pragmas.cacheSize, -65536, 'cache_size must be -65536 (64 MB)');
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

    // 5b. EXPLAIN QUERY PLAN verification (skip-scan + 5m rollup + composite indexes)
    const explainPlanText = (sql: string, params: unknown[] = []): string => {
      const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
      return rows.map((r) => r.detail).join(' | ');
    };

    const skipScanPlan = explainPlanText(`
      WITH RECURSIVE distinct_if(interface_id) AS (
        SELECT MIN(interface_id) FROM metrics_1m
        UNION ALL
        SELECT (SELECT MIN(m.interface_id) FROM metrics_1m m WHERE m.interface_id > d.interface_id)
        FROM distinct_if d
        WHERE d.interface_id IS NOT NULL
      )
      SELECT interface_id FROM distinct_if WHERE interface_id IS NOT NULL
    `);
    assert.ok(!/SCAN metrics_1m/i.test(skipScanPlan), `Skip-scan must never scan metrics_1m: ${skipScanPlan}`);
    assert.ok(/SEARCH .*USING PRIMARY KEY/i.test(skipScanPlan), `Skip-scan must use PK search: ${skipScanPlan}`);

    const rollup5mPlan = explainPlanText(
      `SELECT interface_id, ? AS bucket_ts,
              CAST(ROUND(AVG(in_bps)) AS INTEGER), MAX(in_bps),
              CAST(ROUND(AVG(out_bps)) AS INTEGER), MAX(out_bps), COUNT(*)
       FROM metrics_1m
       WHERE interface_id = ? AND ts >= ? AND ts < ?
       GROUP BY interface_id`,
      [now - 300, ifId, now - 300, now],
    );
    assert.ok(!/SCAN metrics_1m/i.test(rollup5mPlan), `5m rollup must never scan metrics_1m: ${rollup5mPlan}`);
    assert.ok(!/TEMP B-TREE/i.test(rollup5mPlan), `5m rollup must not allocate temp B-tree: ${rollup5mPlan}`);
    assert.ok(/SEARCH metrics_1m USING PRIMARY KEY/i.test(rollup5mPlan), `5m rollup must search PK: ${rollup5mPlan}`);

    const chart1mPlan = explainPlanText(
      'SELECT ts, in_bps, out_bps FROM metrics_1m WHERE interface_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC',
      [ifId, now - 3600, now],
    );
    assert.ok(/SEARCH metrics_1m USING PRIMARY KEY/i.test(chart1mPlan), `1m chart query must use PK: ${chart1mPlan}`);

    const chart5mPlan = explainPlanText(
      'SELECT ts, in_avg, in_max, out_avg, out_max FROM metrics_5m WHERE interface_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC',
      [ifId, now - 86400, now],
    );
    assert.ok(/SEARCH metrics_5m USING PRIMARY KEY/i.test(chart5mPlan), `5m chart query must use PK: ${chart5mPlan}`);

    const schedSlotPlan = explainPlanText(
      'SELECT id, hostname, ip FROM hosts WHERE is_archived = 0 AND poll_interval_sec = 60 AND (id % 12) = 0',
    );
    assert.ok(/idx_hosts_poll_schedule/i.test(schedSlotPlan), `Slot query must use idx_hosts_poll_schedule: ${schedSlotPlan}`);

    const emptyDiscoveryPlan = explainPlanText(
      `SELECT h.id FROM hosts h
       WHERE h.is_archived = 0 AND h.status = 'UP'
         AND (h.last_discovery_at IS NULL OR h.last_discovery_at <= ?)
       ORDER BY h.last_discovery_at ASC LIMIT 2`,
      [now - 3600],
    );
    assert.ok(
      /idx_hosts_active_status_discovery/i.test(emptyDiscoveryPlan),
      `Rediscovery query must use idx_hosts_active_status_discovery: ${emptyDiscoveryPlan}`,
    );

    const droppedIndex = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_interface_poll_state_poll_ts'")
      .get();
    assert.equal(
      droppedIndex,
      undefined,
      'Unused secondary index idx_interface_poll_state_poll_ts must be dropped by migration 016',
    );

    const pollStateLookupPlan = explainPlanText(
      'SELECT last_poll_ts_ms, last_in_bps, last_out_bps FROM interface_poll_state WHERE interface_id = ?',
      [ifId],
    );
    assert.ok(
      /USING INTEGER PRIMARY KEY/i.test(pollStateLookupPlan),
      `interface_poll_state lookup must use primary key: ${pollStateLookupPlan}`,
    );

    // Index-aligned retention pruning query plans on WITHOUT ROWID PRIMARY KEY (interface_id, ts)
    const pruneProbePlan = explainPlanText(
      'SELECT ts FROM metrics_1m WHERE interface_id = ? ORDER BY ts ASC LIMIT 1',
      [ifId],
    );
    assert.ok(!/SCAN metrics_1m/i.test(pruneProbePlan), `Prune probe must never scan metrics_1m: ${pruneProbePlan}`);
    assert.ok(/SEARCH metrics_1m USING PRIMARY KEY/i.test(pruneProbePlan), `Prune probe must use PK: ${pruneProbePlan}`);

    const pruneBoundaryPlan = explainPlanText(
      'SELECT ts FROM metrics_1m WHERE interface_id = ? AND ts < ? ORDER BY ts ASC LIMIT 1 OFFSET ?',
      [ifId, now, 2999],
    );
    assert.ok(!/SCAN metrics_1m/i.test(pruneBoundaryPlan), `Prune boundary must never scan metrics_1m: ${pruneBoundaryPlan}`);
    assert.ok(!/TEMP B-TREE/i.test(pruneBoundaryPlan), `Prune boundary must not use temp B-tree: ${pruneBoundaryPlan}`);
    assert.ok(/SEARCH metrics_1m USING PRIMARY KEY/i.test(pruneBoundaryPlan), `Prune boundary must use PK: ${pruneBoundaryPlan}`);

    const pruneDeleteLtePlan = explainPlanText(
      'DELETE FROM metrics_1m WHERE interface_id = ? AND ts <= ?',
      [ifId, now],
    );
    assert.ok(!/SCAN metrics_1m/i.test(pruneDeleteLtePlan), `Prune range delete (<=) must never scan metrics_1m: ${pruneDeleteLtePlan}`);
    assert.ok(/SEARCH metrics_1m USING PRIMARY KEY/i.test(pruneDeleteLtePlan), `Prune range delete (<=) must use PK: ${pruneDeleteLtePlan}`);

    const pruneDeleteLtPlan = explainPlanText(
      'DELETE FROM metrics_1m WHERE interface_id = ? AND ts < ?',
      [ifId, now],
    );
    assert.ok(!/SCAN metrics_1m/i.test(pruneDeleteLtPlan), `Prune range delete (<) must never scan metrics_1m: ${pruneDeleteLtPlan}`);
    assert.ok(/SEARCH metrics_1m USING PRIMARY KEY/i.test(pruneDeleteLtPlan), `Prune range delete (<) must use PK: ${pruneDeleteLtPlan}`);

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
      .prepare('SELECT username, password_hash, role, theme, language, sync_tooltips FROM users WHERE username = ?')
      .get(config.adminUser) as
      | { username: string; password_hash: string; role: string; theme: string; language: string; sync_tooltips: number }
      | undefined;

    assert.ok(userRow, 'Seeded superadmin row must exist');
    assert.equal(userRow.role, 'superadmin');
    assert.equal(userRow.theme, 'system');
    assert.equal(userRow.language, 'en');
    assert.equal(userRow.sync_tooltips, 0, 'sync_tooltips must default to 0');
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
