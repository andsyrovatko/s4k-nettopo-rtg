import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { BackupConfigDto, BackupFileDto } from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import type { PollerBridge } from '../worker/bridge.js';
import {
  closeDb,
  getDbPath,
  isRestoring,
  reopenDb,
  setRestoring,
  type SqliteDatabase,
} from './connection.js';
import { runMigrations } from './migrate.js';
import { recordSystemEvent } from './queries/events.js';

export const BACKUP_CONFIG_KEY = 'backup_config';
const SQLITE_MAGIC_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
const CORE_RTG_TABLES = ['users', 'hosts', 'interfaces', 'app_settings'] as const;
const SAFE_BACKUP_FILENAME_RE = /^[a-zA-Z0-9._-]+\.sqlite$/;
const MAX_TIMER_CHUNK_MS = 12 * 3600 * 1000;

function formatBackupTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const min = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${yyyy}-${mm}-${dd}_${hh}-${min}-${ss}`;
}

function safeChmod0600(filePath: string): void {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // ignore on non-POSIX filesystems
  }
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore cleanup failure
  }
}

export class BackupValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupValidationError';
  }
}

export class BackupConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupConflictError';
  }
}

export class BackupNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupNotFoundError';
  }
}

export class BackupService {
  private readonly db: SqliteDatabase;
  private readonly config: AppConfig;
  private readonly pollerBridge?: PollerBridge;
  private readonly backupDir: string;

  private backupInFlight = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(db: SqliteDatabase, config: AppConfig, pollerBridge?: PollerBridge) {
    this.db = db;
    this.config = config;
    this.pollerBridge = pollerBridge;
    this.backupDir = path.resolve(config.backup.dir);
    this.ensureBackupDir();
  }

  public getBackupDir(): string {
    return this.backupDir;
  }

  public ensureBackupDir(): void {
    fs.mkdirSync(this.backupDir, { recursive: true, mode: 0o700 });
  }

  public getEffectiveConfig(): BackupConfigDto {
    const defaults: BackupConfigDto = {
      enabled: this.config.backup.enabled,
      intervalHours: this.config.backup.intervalHours,
      retentionCount: this.config.backup.retentionCount,
    };

    try {
      const row = this.db
        .prepare('SELECT value FROM app_settings WHERE key = ?')
        .get(BACKUP_CONFIG_KEY) as { value: string } | undefined;

      if (!row) {
        return defaults;
      }

      const parsed = JSON.parse(row.value) as Partial<BackupConfigDto>;
      const enabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled;
      const intervalHours =
        typeof parsed.intervalHours === 'number' &&
        Number.isInteger(parsed.intervalHours) &&
        parsed.intervalHours >= 1 &&
        parsed.intervalHours <= 720
          ? parsed.intervalHours
          : defaults.intervalHours;
      const retentionCount =
        typeof parsed.retentionCount === 'number' &&
        Number.isInteger(parsed.retentionCount) &&
        parsed.retentionCount >= 1 &&
        parsed.retentionCount <= 100
          ? parsed.retentionCount
          : defaults.retentionCount;

      return { enabled, intervalHours, retentionCount };
    } catch {
      return defaults;
    }
  }

  public saveConfig(input: Partial<BackupConfigDto>, actorUsername?: string): BackupConfigDto {
    if (typeof input.enabled !== 'boolean') {
      throw new BackupValidationError('enabled must be a boolean');
    }
    if (
      typeof input.intervalHours !== 'number' ||
      !Number.isInteger(input.intervalHours) ||
      input.intervalHours < 1 ||
      input.intervalHours > 720
    ) {
      throw new BackupValidationError('intervalHours must be an integer between 1 and 720');
    }
    if (
      typeof input.retentionCount !== 'number' ||
      !Number.isInteger(input.retentionCount) ||
      input.retentionCount < 1 ||
      input.retentionCount > 100
    ) {
      throw new BackupValidationError('retentionCount must be an integer between 1 and 100');
    }

    const nextConfig: BackupConfigDto = {
      enabled: input.enabled,
      intervalHours: input.intervalHours,
      retentionCount: input.retentionCount,
    };

    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(BACKUP_CONFIG_KEY, JSON.stringify(nextConfig), now);

    recordSystemEvent(this.db, {
      eventType: 'backup_config_updated',
      severity: 'info',
      message: `Database backup settings updated (enabled=${nextConfig.enabled}, interval=${nextConfig.intervalHours}h, retention=${nextConfig.retentionCount})${actorUsername ? ` by ${actorUsername}` : ''}`,
      details: { ...nextConfig, actor: actorUsername ?? null },
      createdAt: now,
    });

    this.rescheduleBackupTimer();
    return nextConfig;
  }

  public resolveSafeBackupPath(rawFilename: string): string {
    const filename = rawFilename.trim();
    if (
      !filename ||
      filename.includes('/') ||
      filename.includes('\\') ||
      filename.includes('..') ||
      !SAFE_BACKUP_FILENAME_RE.test(filename)
    ) {
      throw new BackupValidationError('Invalid backup filename');
    }

    const resolved = path.resolve(this.backupDir, filename);
    if (!resolved.startsWith(`${this.backupDir}${path.sep}`)) {
      throw new BackupValidationError('Invalid backup filename path');
    }
    return resolved;
  }

  public listBackups(): BackupFileDto[] {
    this.ensureBackupDir();
    const entries = fs.readdirSync(this.backupDir, { withFileTypes: true });
    const files: Array<BackupFileDto & { mtimeMs: number }> = [];

    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      if (!SAFE_BACKUP_FILENAME_RE.test(entry.name)) {
        continue;
      }
      const fullPath = path.join(this.backupDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        files.push({
          filename: entry.name,
          sizeBytes: stat.size,
          createdAt: Math.floor(stat.mtimeMs / 1000),
          isPreRestore: entry.name.startsWith('pre_restore_'),
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // skip unreadable or concurrently deleted entry
      }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.filename.localeCompare(a.filename));
    return files.map(({ mtimeMs: _mtimeMs, ...dto }) => dto);
  }

  public async createBackup(
    prefix: 'nettopo-rtg' | 'pre_restore' = 'nettopo-rtg',
    actorUsername?: string,
  ): Promise<BackupFileDto> {
    if (this.backupInFlight) {
      throw new BackupConflictError('Another database backup is already in progress');
    }
    this.backupInFlight = true;
    this.ensureBackupDir();

    const stamp = formatBackupTimestamp();
    let candidateName = `${prefix}_${stamp}.sqlite`;
    let suffix = 2;
    while (fs.existsSync(path.join(this.backupDir, candidateName))) {
      candidateName = `${prefix}_${stamp}-${suffix}.sqlite`;
      suffix += 1;
    }

    const finalPath = path.join(this.backupDir, candidateName);
    const tmpPath = `${finalPath}.tmp`;

    try {
      if (this.pollerBridge) {
        await this.pollerBridge.flushBuffer().catch(() => {});
      }
      await this.db.backup(tmpPath);

      const stat = fs.statSync(tmpPath);
      if (!stat.isFile() || stat.size <= 0) {
        throw new Error('Created backup file is empty');
      }

      fs.renameSync(tmpPath, finalPath);
      safeChmod0600(finalPath);

      const finalStat = fs.statSync(finalPath);
      const createdDto: BackupFileDto = {
        filename: candidateName,
        sizeBytes: finalStat.size,
        createdAt: Math.floor(finalStat.mtimeMs / 1000),
        isPreRestore: prefix === 'pre_restore',
      };

      recordSystemEvent(this.db, {
        eventType: 'backup_created',
        severity: 'info',
        message: `Created SQLite backup "${candidateName}" (${finalStat.size} bytes)${actorUsername ? ` by ${actorUsername}` : ''}`,
        details: {
          filename: candidateName,
          sizeBytes: finalStat.size,
          prefix,
          actor: actorUsername ?? null,
        },
      });

      if (prefix === 'nettopo-rtg') {
        const effective = this.getEffectiveConfig();
        this.rotateRegularBackups(effective.retentionCount);
      }

      return createdDto;
    } catch (err) {
      safeUnlink(tmpPath);
      throw err;
    } finally {
      this.backupInFlight = false;
    }
  }

  private rotateRegularBackups(retentionCount: number): string[] {
    const keepCount = Math.max(1, Math.trunc(retentionCount));
    const regularBackups = this.listBackups().filter(
      (b) => !b.isPreRestore && b.filename.startsWith('nettopo-rtg_'),
    );

    if (regularBackups.length <= keepCount) {
      return [];
    }

    const toDelete = regularBackups.slice(keepCount);
    const deletedNames: string[] = [];

    for (const item of toDelete) {
      const targetPath = this.resolveSafeBackupPath(item.filename);
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
        deletedNames.push(item.filename);
      }
    }

    if (deletedNames.length > 0) {
      recordSystemEvent(this.db, {
        eventType: 'backup_rotated',
        severity: 'info',
        message: `Rotated ${deletedNames.length} old backup file(s), keeping newest ${keepCount}: ${deletedNames.join(', ')}`,
        details: { deleted: deletedNames, retentionCount: keepCount },
      });
    }

    return deletedNames;
  }

  public deleteBackup(rawFilename: string, actorUsername?: string): void {
    const targetPath = this.resolveSafeBackupPath(rawFilename);
    if (!fs.existsSync(targetPath)) {
      throw new BackupNotFoundError('Backup file not found');
    }
    const filename = path.basename(targetPath);
    fs.unlinkSync(targetPath);

    recordSystemEvent(this.db, {
      eventType: 'backup_deleted',
      severity: 'info',
      message: `Deleted SQLite backup "${filename}"${actorUsername ? ` by ${actorUsername}` : ''}`,
      details: { filename, actor: actorUsername ?? null },
    });
  }

  public recordDownloadEvent(filename: string, actorUsername?: string): void {
    recordSystemEvent(this.db, {
      eventType: 'backup_downloaded',
      severity: 'info',
      message: `Downloaded SQLite backup "${filename}"${actorUsername ? ` by ${actorUsername}` : ''}`,
      details: { filename, actor: actorUsername ?? null },
    });
  }

  public stopBackupTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  public rescheduleBackupTimer(): void {
    this.stopBackupTimer();
    if (this.config.demoMode) {
      return;
    }
    const effective = this.getEffectiveConfig();
    if (!effective.enabled) {
      return;
    }

    const intervalMs = effective.intervalHours * 3600 * 1000;
    this.scheduleNextChunk(intervalMs, intervalMs);
  }

  private scheduleNextChunk(remainingMs: number, fullIntervalMs: number): void {
    if (this.config.demoMode) {
      return;
    }
    const chunkMs = Math.min(remainingMs, MAX_TIMER_CHUNK_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      const nextRemaining = remainingMs - chunkMs;
      if (nextRemaining > 0) {
        this.scheduleNextChunk(nextRemaining, fullIntervalMs);
        return;
      }

      void this.runScheduledBackup().finally(() => {
        const latest = this.getEffectiveConfig();
        if (latest.enabled && !this.config.demoMode) {
          const nextFullMs = latest.intervalHours * 3600 * 1000;
          this.scheduleNextChunk(nextFullMs, nextFullMs);
        }
      });
    }, chunkMs);
    this.timer.unref();
  }

  private async runScheduledBackup(): Promise<void> {
    if (isRestoring() || this.backupInFlight || this.config.demoMode) {
      return;
    }
    try {
      await this.createBackup('nettopo-rtg', 'scheduler');
    } catch (err) {
      console.error('[backupService] Scheduled backup failed:', err);
      try {
        recordSystemEvent(this.db, {
          eventType: 'backup_failed',
          severity: 'error',
          message: `Scheduled SQLite backup failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } catch {
        // ignore logging failure
      }
    }
  }

  public validateBackupFile(sourceDbPath: string): void {
    if (!fs.existsSync(sourceDbPath)) {
      throw new BackupValidationError('Backup file does not exist');
    }

    const stat = fs.statSync(sourceDbPath);
    if (!stat.isFile() || stat.size < 100) {
      throw new BackupValidationError('Backup file is invalid or too small');
    }

    const header = Buffer.alloc(16);
    const fd = fs.openSync(sourceDbPath, 'r');
    try {
      const bytesRead = fs.readSync(fd, header, 0, 16, 0);
      if (bytesRead < 16 || !header.equals(SQLITE_MAGIC_HEADER)) {
        throw new BackupValidationError('File is not a valid SQLite 3 database');
      }
    } finally {
      fs.closeSync(fd);
    }

    let checkDb: Database.Database | null = null;
    try {
      checkDb = new Database(sourceDbPath, { readonly: true, fileMustExist: true });
      checkDb.pragma('cache_size = -16384');
      checkDb.pragma('mmap_size = 0');
      const integrityRows = checkDb.pragma('integrity_check') as Array<{
        integrity_check?: string;
      }>;
      const firstResult = integrityRows[0]?.integrity_check;
      if (integrityRows.length !== 1 || firstResult !== 'ok') {
        throw new BackupValidationError(
          `SQLite integrity check failed: ${firstResult ?? 'unknown error'}`,
        );
      }

      const tables = checkDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tableSet = new Set(tables.map((t) => t.name));

      for (const requiredTable of CORE_RTG_TABLES) {
        if (!tableSet.has(requiredTable)) {
          throw new BackupValidationError(
            `Database is missing required RTG table: ${requiredTable}`,
          );
        }
      }
    } catch (err) {
      if (err instanceof BackupValidationError) {
        throw err;
      }
      throw new BackupValidationError(
        `Failed to validate SQLite backup: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      if (checkDb && checkDb.open) {
        checkDb.close();
      }
    }
  }

  public async restoreDatabaseFromFile(
    sourceDbPath: string,
    sourceLabel: string,
    actorUsername?: string,
  ): Promise<{ preRestoreFilename: string }> {
    if (this.config.demoMode) {
      throw new BackupValidationError('Database restore is disabled in Demo Mode');
    }
    if (isRestoring()) {
      throw new BackupConflictError('Database restore is already in progress');
    }
    if (this.backupInFlight) {
      throw new BackupConflictError('Cannot restore while a backup is in progress');
    }

    const dbPath = getDbPath();
    if (dbPath === ':memory:') {
      throw new BackupValidationError('Cannot restore an in-memory database');
    }

    // Step A: Pre-flight validation BEFORE touching the live database
    this.validateBackupFile(sourceDbPath);

    // Step B: Automatic pre-restore safety snapshot
    const preRestore = await this.createBackup('pre_restore', actorUsername);
    const preRestorePath = path.join(this.backupDir, preRestore.filename);

    // Step C: Worker-safe atomic WAL swap
    const restoreTmpPath = `${dbPath}.restore.tmp`;
    setRestoring(true);
    this.stopBackupTimer();

    try {
      if (this.pollerBridge) {
        await this.pollerBridge.shutdown();
      }

      closeDb();

      safeUnlink(`${dbPath}-wal`);
      safeUnlink(`${dbPath}-shm`);
      safeUnlink(restoreTmpPath);

      fs.copyFileSync(sourceDbPath, restoreTmpPath);
      const copiedStat = fs.statSync(restoreTmpPath);
      if (!copiedStat.isFile() || copiedStat.size <= 0) {
        throw new Error('Copied restore image is empty');
      }

      fs.renameSync(restoreTmpPath, dbPath);
      safeChmod0600(dbPath);

      const newDb = reopenDb(dbPath);
      runMigrations(newDb);

      recordSystemEvent(newDb, {
        eventType: 'db_restored',
        severity: 'warn',
        message: `Database restored from "${sourceLabel}" (pre-restore snapshot: "${preRestore.filename}")${actorUsername ? ` by ${actorUsername}` : ''}`,
        details: {
          source: sourceLabel,
          preRestoreFilename: preRestore.filename,
          actor: actorUsername ?? null,
        },
      });

      if (this.pollerBridge) {
        await this.pollerBridge.restart();
      }
      this.rescheduleBackupTimer();

      return { preRestoreFilename: preRestore.filename };
    } catch (err) {
      safeUnlink(restoreTmpPath);
      try {
        if (!fs.existsSync(dbPath) && fs.existsSync(preRestorePath)) {
          fs.copyFileSync(preRestorePath, dbPath);
        }
        reopenDb(dbPath);
        if (this.pollerBridge) {
          await this.pollerBridge.restart();
        }
        this.rescheduleBackupTimer();
      } catch (recoveryErr) {
        console.error('[backupService] Critical error recovering DB after failed restore:', recoveryErr);
      }
      throw err;
    } finally {
      safeUnlink(restoreTmpPath);
      setRestoring(false);
    }
  }
}
