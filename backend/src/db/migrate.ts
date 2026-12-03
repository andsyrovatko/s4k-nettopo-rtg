import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqliteDatabase } from './connection.js';

export interface MigrationResult {
  applied: number[];
  total: number;
}

interface MigrationFile {
  version: number;
  filename: string;
  fullPath: string;
}

const MIGRATION_FILE_RE = /^(\d+)_.*\.sql$/;

export function runMigrations(
  db: SqliteDatabase,
  migrationsDir: string = fileURLToPath(new URL('./migrations', import.meta.url)),
): MigrationResult {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     INTEGER PRIMARY KEY,
      applied_at  INTEGER NOT NULL
    );
  `);

  const appliedRows = db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[];
  const appliedSet = new Set<number>(appliedRows.map((row) => row.version));

  const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  const migrationFiles: MigrationFile[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const match = MIGRATION_FILE_RE.exec(entry.name);
    if (!match || !match[1]) {
      continue;
    }
    migrationFiles.push({
      version: Number.parseInt(match[1], 10),
      filename: entry.name,
      fullPath: path.join(migrationsDir, entry.name),
    });
  }

  migrationFiles.sort((a, b) => a.version - b.version);

  const insertMigration = db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)');
  const newlyApplied: number[] = [];

  for (const migration of migrationFiles) {
    if (appliedSet.has(migration.version)) {
      continue;
    }

    const sql = fs.readFileSync(migration.fullPath, 'utf8');
    const applyOne = db.transaction(() => {
      db.exec(sql);
      insertMigration.run(migration.version, Math.floor(Date.now() / 1000));
    });

    applyOne();
    newlyApplied.push(migration.version);
  }

  return {
    applied: newlyApplied,
    total: migrationFiles.length,
  };
}
