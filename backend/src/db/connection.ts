import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export interface DbPragmaSnapshot {
  journalMode: string;
  synchronous: number;
  foreignKeys: number;
  busyTimeout: number;
  tempStore: number;
  cacheSize: number;
  mmapSize: number;
  autoVacuum: number;
  walAutocheckpoint: number;
}

let activeDb: SqliteDatabase | null = null;
let activeDbPath: string | null = null;
let restoringFlag = false;

function enforceRestrictedFileMode(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.chmodSync(filePath, 0o600);
    }
  } catch {
    // Non-POSIX or read-only filesystems should not crash startup
  }
}

export function applySqliteCacheSizeMb(db: SqliteDatabase, cacheSizeMb: number): number {
  const safeMb = Math.max(16, Math.min(512, Math.trunc(Number.isFinite(cacheSizeMb) ? cacheSizeMb : 64)));
  const kb = safeMb * 1024;
  db.pragma(`cache_size = -${kb}`);
  return safeMb;
}

export function applyStoredSqliteCacheSize(db: SqliteDatabase, fallbackMb: number = 64): number {
  let effectiveMb = fallbackMb;
  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'")
      .get();
    if (hasTable) {
      const row = db
        .prepare("SELECT value FROM app_settings WHERE key = 'runtime_tuning'")
        .get() as { value: string } | undefined;
      if (row) {
        const parsed = JSON.parse(row.value) as { sqliteCacheSizeMb?: unknown };
        if (
          typeof parsed.sqliteCacheSizeMb === 'number' &&
          Number.isInteger(parsed.sqliteCacheSizeMb) &&
          parsed.sqliteCacheSizeMb >= 16 &&
          parsed.sqliteCacheSizeMb <= 512
        ) {
          effectiveMb = parsed.sqliteCacheSizeMb;
        }
      }
    }
  } catch {
    // Fallback cleanly if app_settings does not exist yet or JSON is invalid
  }
  return applySqliteCacheSizeMb(db, effectiveMb);
}

/**
 * Opens an SQLite connection and applies memory-bounded WAL PRAGMAs.
 * `auto_vacuum = INCREMENTAL` is applied first so newly created databases enable incremental vacuum.
 */
export function openDatabase(dbPath: string, initialCacheSizeMb: number = 64): SqliteDatabase {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  }

  const db = new Database(dbPath);

  db.pragma('trusted_schema = OFF');
  db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 15000');
  db.pragma('temp_store = MEMORY');
  db.pragma('wal_autocheckpoint = 0');
  applyStoredSqliteCacheSize(db, initialCacheSizeMb);
  db.pragma('mmap_size = 0');

  if (dbPath !== ':memory:') {
    enforceRestrictedFileMode(dbPath);
    enforceRestrictedFileMode(`${dbPath}-wal`);
    enforceRestrictedFileMode(`${dbPath}-shm`);
  }

  activeDb = db;
  activeDbPath = dbPath;
  return db;
}

export function getDb(): SqliteDatabase {
  if (!activeDb || !activeDb.open) {
    throw new Error('Database has not been opened yet.');
  }
  return activeDb;
}

export function getDbPath(): string {
  if (!activeDbPath) {
    throw new Error('Database path has not been initialized.');
  }
  return activeDbPath;
}

export function isRestoring(): boolean {
  return restoringFlag;
}

export function setRestoring(value: boolean): void {
  restoringFlag = value;
}

export function closeDb(db: SqliteDatabase | null = activeDb): void {
  if (db && db.open) {
    db.close();
  }
  if (db === activeDb) {
    activeDb = null;
  }
}

export function reopenDb(dbPath: string | undefined = activeDbPath ?? undefined): SqliteDatabase {
  if (!dbPath) {
    throw new Error('Cannot reopen database without an initialized dbPath.');
  }
  if (activeDb && activeDb.open) {
    activeDb.close();
  }
  return openDatabase(dbPath);
}

/**
 * Returns a proxy that always forwards database operations to the currently active
 * SQLite connection, allowing safe hot-swapping during a live restore.
 */
export function createLiveDbProxy(fallbackDb?: SqliteDatabase): SqliteDatabase {
  const resolveTarget = (): SqliteDatabase => {
    if (fallbackDb && fallbackDb.open) {
      return fallbackDb;
    }
    return getDb();
  };

  return new Proxy({} as SqliteDatabase, {
    get(_target, prop) {
      const targetDb = resolveTarget();
      const value = Reflect.get(targetDb, prop, targetDb);
      return typeof value === 'function' ? value.bind(targetDb) : value;
    },
  });
}

export function getWalFileSizeBytes(db: SqliteDatabase): number {
  const dbName = (db as unknown as { name?: string }).name;
  if (!dbName || dbName === ':memory:') {
    return 0;
  }
  try {
    return fs.statSync(`${dbName}-wal`).size;
  } catch {
    return 0;
  }
}

export function readDbPragmas(db: SqliteDatabase): DbPragmaSnapshot {
  return {
    journalMode: String(db.pragma('journal_mode', { simple: true })),
    synchronous: Number(db.pragma('synchronous', { simple: true })),
    foreignKeys: Number(db.pragma('foreign_keys', { simple: true })),
    busyTimeout: Number(db.pragma('busy_timeout', { simple: true })),
    tempStore: Number(db.pragma('temp_store', { simple: true })),
    cacheSize: Number(db.pragma('cache_size', { simple: true })),
    mmapSize: Number(db.pragma('mmap_size', { simple: true })),
    autoVacuum: Number(db.pragma('auto_vacuum', { simple: true })),
    walAutocheckpoint: Number(db.pragma('wal_autocheckpoint', { simple: true })),
  };
}
