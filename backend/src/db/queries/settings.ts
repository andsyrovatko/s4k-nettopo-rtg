import {
  DISK_IO_PROFILE_PRESETS,
  parseDurationIntervalSec,
  resolveDiskIoProfile,
  type DiskIoProfile,
  type RuntimeTuningSettingsDto,
} from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';
import { validateSafeRegex } from '../../security/sanitize.js';

export const IGNORED_INTERFACES_KEY = 'ignored_interface_patterns';
export const AUTO_REDISCOVERY_KEY = 'auto_rediscovery_interval';
export const STALE_INTERFACE_RETENTION_DAYS_KEY = 'stale_interface_retention_days';
export const RUNTIME_TUNING_KEY = 'runtime_tuning';
export const DEFAULT_AUTO_REDISCOVERY_INTERVAL = '12h';
export const DEFAULT_AUTO_REDISCOVERY_SEC = 12 * 3600;
export const DEFAULT_STALE_INTERFACE_RETENTION_DAYS = 30;
export const DEFAULT_ROLLUP_CHUNK_SIZE = 1500;
export const DEFAULT_ROLLUP_CHUNK_PAUSE_MS = 50;
export const DEFAULT_METRICS_FLUSH_INTERVAL_MINUTES = 10;
export const DEFAULT_SQLITE_CACHE_SIZE_MB = 64;
export const DEFAULT_AUTO_REDISCOVERY_INTERVAL_HOURS = 12;
export const DEFAULT_AUTO_REDISCOVERY_CONCURRENCY = 2;
export const DEFAULT_SNMP_BACKOFF_THRESHOLD = 3;
export const DEFAULT_SNMP_BACKOFF_MINUTES = 5;

export const DEFAULT_IGNORED_PATTERNS = [
  '^System',
  '^802\\.1',
  '^Null0$',
  '^Loopback',
  '^StackPort',
  '^lo$',
];

export function getIgnoredInterfacePatterns(db: SqliteDatabase): string[] {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(IGNORED_INTERFACES_KEY) as { value: string } | undefined;

  if (!row) {
    return [...DEFAULT_IGNORED_PATTERNS];
  }

  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
    }
  } catch {
    // fallback to defaults if corrupted
  }
  return [...DEFAULT_IGNORED_PATTERNS];
}

export function validateAndSaveIgnoredPatterns(
  db: SqliteDatabase,
  patterns: string[],
): string[] {
  if (patterns.length > 100) {
    throw new Error('Cannot exceed 100 ignored interface regex patterns');
  }
  const cleaned: string[] = [];
  const seen = new Set<string>();

  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) {
      continue;
    }
    validateSafeRegex(pattern);
    if (!seen.has(pattern)) {
      seen.add(pattern);
      cleaned.push(pattern);
    }
  }

  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(IGNORED_INTERFACES_KEY, JSON.stringify(cleaned), now);

  return cleaned;
}

export function compileIgnoredRegexes(patterns: string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const p of patterns) {
    try {
      compiled.push(new RegExp(p));
    } catch {
      // skip malformed pattern defensively
    }
  }
  return compiled;
}

export function matchesIgnoredPattern(
  ifName: string | null | undefined,
  ifDescr: string | null | undefined,
  regexes: RegExp[],
): boolean {
  if (regexes.length === 0) {
    return false;
  }
  for (const re of regexes) {
    if ((ifName && re.test(ifName)) || (ifDescr && re.test(ifDescr))) {
      return true;
    }
  }
  return false;
}

export function getAutoRediscoveryInterval(db: SqliteDatabase): {
  interval: string;
  intervalSec: number;
} {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(AUTO_REDISCOVERY_KEY) as { value: string } | undefined;

  if (row) {
    const parsed = parseDurationIntervalSec(row.value);
    if (parsed !== null) {
      return { interval: row.value.trim(), intervalSec: parsed };
    }
  }

  return {
    interval: DEFAULT_AUTO_REDISCOVERY_INTERVAL,
    intervalSec: DEFAULT_AUTO_REDISCOVERY_SEC,
  };
}

export function validateAndSaveAutoRediscoveryInterval(
  db: SqliteDatabase,
  rawInterval: string,
): { interval: string; intervalSec: number } {
  const trimmed = rawInterval.trim();
  const parsed = parseDurationIntervalSec(trimmed);
  if (parsed === null) {
    throw new Error(
      'Invalid interval: must be between 30s and 2w (e.g. 30s, 60s, 30m, 1h, 12h, 1d, 1w, 2w)',
    );
  }

  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(AUTO_REDISCOVERY_KEY, trimmed, now);

  return { interval: trimmed, intervalSec: parsed };
}

export function getStaleInterfaceRetentionDays(db: SqliteDatabase): number {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(STALE_INTERFACE_RETENTION_DAYS_KEY) as { value: string } | undefined;

  if (row) {
    const parsed = Number.parseInt(row.value, 10);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 3650) {
      return parsed;
    }
  }
  return DEFAULT_STALE_INTERFACE_RETENTION_DAYS;
}

export function validateAndSaveStaleInterfaceRetentionDays(
  db: SqliteDatabase,
  days: unknown,
): number {
  if (typeof days !== 'number' || !Number.isFinite(days) || !Number.isInteger(days)) {
    throw new Error('staleInterfaceRetentionDays must be an integer between 1 and 3650');
  }
  if (days < 1 || days > 3650) {
    throw new Error('staleInterfaceRetentionDays must be between 1 and 3650');
  }

  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(STALE_INTERFACE_RETENTION_DAYS_KEY, String(days), now);

  return days;
}

function normalizeBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    return fallback;
  }
  if (value < min || value > max) {
    return fallback;
  }
  return value;
}

function assertBoundedInt(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  if (value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function resolveRuntimeTuningDefaults(
  defaults?: Partial<RuntimeTuningSettingsDto>,
): RuntimeTuningSettingsDto {
  const rollupChunkSize = normalizeBoundedInt(
    defaults?.rollupChunkSize,
    DEFAULT_ROLLUP_CHUNK_SIZE,
    100,
    10000,
  );
  const rollupChunkPauseMs = normalizeBoundedInt(
    defaults?.rollupChunkPauseMs,
    DEFAULT_ROLLUP_CHUNK_PAUSE_MS,
    0,
    2000,
  );
  const metricsFlushIntervalMinutes = normalizeBoundedInt(
    defaults?.metricsFlushIntervalMinutes,
    DEFAULT_METRICS_FLUSH_INTERVAL_MINUTES,
    1,
    15,
  );
  return {
    diskIoProfile: resolveDiskIoProfile(
      rollupChunkSize,
      rollupChunkPauseMs,
      metricsFlushIntervalMinutes,
    ),
    rollupChunkSize,
    rollupChunkPauseMs,
    metricsFlushIntervalMinutes,
    sqliteCacheSizeMb: normalizeBoundedInt(
      defaults?.sqliteCacheSizeMb,
      DEFAULT_SQLITE_CACHE_SIZE_MB,
      16,
      512,
    ),
    autoRediscoveryIntervalHours: normalizeBoundedInt(
      defaults?.autoRediscoveryIntervalHours,
      DEFAULT_AUTO_REDISCOVERY_INTERVAL_HOURS,
      1,
      336,
    ),
    autoRediscoveryConcurrency: normalizeBoundedInt(
      defaults?.autoRediscoveryConcurrency,
      DEFAULT_AUTO_REDISCOVERY_CONCURRENCY,
      1,
      10,
    ),
    snmpBackoffThreshold: normalizeBoundedInt(
      defaults?.snmpBackoffThreshold,
      DEFAULT_SNMP_BACKOFF_THRESHOLD,
      1,
      20,
    ),
    snmpBackoffMinutes: normalizeBoundedInt(
      defaults?.snmpBackoffMinutes,
      DEFAULT_SNMP_BACKOFF_MINUTES,
      0,
      120,
    ),
  };
}

export function getRuntimeTuningSettings(
  db: SqliteDatabase,
  defaults?: Partial<RuntimeTuningSettingsDto>,
): RuntimeTuningSettingsDto {
  const base = resolveRuntimeTuningDefaults(defaults);

  try {
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'")
      .get();
    if (!hasTable) {
      return base;
    }

    const row = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(RUNTIME_TUNING_KEY) as { value: string } | undefined;

    if (!row) {
      return base;
    }

    const parsed = JSON.parse(row.value) as Partial<RuntimeTuningSettingsDto>;
    const rollupChunkSize = normalizeBoundedInt(
      parsed.rollupChunkSize,
      base.rollupChunkSize,
      100,
      10000,
    );
    const rollupChunkPauseMs = normalizeBoundedInt(
      parsed.rollupChunkPauseMs,
      base.rollupChunkPauseMs,
      0,
      2000,
    );
    const metricsFlushIntervalMinutes = normalizeBoundedInt(
      parsed.metricsFlushIntervalMinutes,
      base.metricsFlushIntervalMinutes,
      1,
      15,
    );

    return {
      diskIoProfile: resolveDiskIoProfile(
        rollupChunkSize,
        rollupChunkPauseMs,
        metricsFlushIntervalMinutes,
      ),
      rollupChunkSize,
      rollupChunkPauseMs,
      metricsFlushIntervalMinutes,
      sqliteCacheSizeMb: normalizeBoundedInt(
        parsed.sqliteCacheSizeMb,
        base.sqliteCacheSizeMb,
        16,
        512,
      ),
      autoRediscoveryIntervalHours: normalizeBoundedInt(
        parsed.autoRediscoveryIntervalHours,
        base.autoRediscoveryIntervalHours,
        1,
        336,
      ),
      autoRediscoveryConcurrency: normalizeBoundedInt(
        parsed.autoRediscoveryConcurrency,
        base.autoRediscoveryConcurrency,
        1,
        10,
      ),
      snmpBackoffThreshold: normalizeBoundedInt(
        parsed.snmpBackoffThreshold,
        base.snmpBackoffThreshold,
        1,
        20,
      ),
      snmpBackoffMinutes: normalizeBoundedInt(
        parsed.snmpBackoffMinutes,
        base.snmpBackoffMinutes,
        0,
        120,
      ),
    };
  } catch {
    return base;
  }
}

export function validateAndSaveRuntimeTuningSettings(
  db: SqliteDatabase,
  input: Partial<RuntimeTuningSettingsDto>,
  defaults?: Partial<RuntimeTuningSettingsDto>,
): RuntimeTuningSettingsDto {
  const current = getRuntimeTuningSettings(db, defaults);

  let rawChunkSize = input.rollupChunkSize;
  let rawChunkPauseMs = input.rollupChunkPauseMs;
  let rawMetricsFlushIntervalMinutes = input.metricsFlushIntervalMinutes;

  if (input.diskIoProfile !== undefined) {
    const validProfiles = new Set<DiskIoProfile>([
      'fast_nvme',
      'balanced_sata',
      'low_io',
      'custom',
    ]);
    if (!validProfiles.has(input.diskIoProfile)) {
      throw new Error('Invalid diskIoProfile');
    }
    if (input.diskIoProfile !== 'custom') {
      const preset = DISK_IO_PROFILE_PRESETS[input.diskIoProfile];
      if (rawChunkSize === undefined) {
        rawChunkSize = preset.rollupChunkSize;
      }
      if (rawChunkPauseMs === undefined) {
        rawChunkPauseMs = preset.rollupChunkPauseMs;
      }
      if (rawMetricsFlushIntervalMinutes === undefined) {
        rawMetricsFlushIntervalMinutes = preset.metricsFlushIntervalMinutes;
      }
    }
  }

  const rollupChunkSize = assertBoundedInt(
    rawChunkSize ?? current.rollupChunkSize,
    'rollupChunkSize',
    100,
    10000,
  );
  const rollupChunkPauseMs = assertBoundedInt(
    rawChunkPauseMs ?? current.rollupChunkPauseMs,
    'rollupChunkPauseMs',
    0,
    2000,
  );
  const metricsFlushIntervalMinutes = assertBoundedInt(
    rawMetricsFlushIntervalMinutes ?? current.metricsFlushIntervalMinutes,
    'metricsFlushIntervalMinutes',
    1,
    15,
  );
  const sqliteCacheSizeMb = assertBoundedInt(
    input.sqliteCacheSizeMb ?? current.sqliteCacheSizeMb,
    'sqliteCacheSizeMb',
    16,
    512,
  );
  const autoRediscoveryIntervalHours = assertBoundedInt(
    input.autoRediscoveryIntervalHours ?? current.autoRediscoveryIntervalHours,
    'autoRediscoveryIntervalHours',
    1,
    336,
  );
  const autoRediscoveryConcurrency = assertBoundedInt(
    input.autoRediscoveryConcurrency ?? current.autoRediscoveryConcurrency,
    'autoRediscoveryConcurrency',
    1,
    10,
  );
  const snmpBackoffThreshold = assertBoundedInt(
    input.snmpBackoffThreshold ?? current.snmpBackoffThreshold,
    'snmpBackoffThreshold',
    1,
    20,
  );
  const snmpBackoffMinutes = assertBoundedInt(
    input.snmpBackoffMinutes ?? current.snmpBackoffMinutes,
    'snmpBackoffMinutes',
    0,
    120,
  );

  const saved: RuntimeTuningSettingsDto = {
    diskIoProfile: resolveDiskIoProfile(
      rollupChunkSize,
      rollupChunkPauseMs,
      metricsFlushIntervalMinutes,
    ),
    rollupChunkSize,
    rollupChunkPauseMs,
    metricsFlushIntervalMinutes,
    sqliteCacheSizeMb,
    autoRediscoveryIntervalHours,
    autoRediscoveryConcurrency,
    snmpBackoffThreshold,
    snmpBackoffMinutes,
  };

  const now = Math.floor(Date.now() / 1000);
  const upsertStmt = db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  );

  const tx = db.transaction(() => {
    upsertStmt.run(RUNTIME_TUNING_KEY, JSON.stringify(saved), now);
    upsertStmt.run(AUTO_REDISCOVERY_KEY, `${saved.autoRediscoveryIntervalHours}h`, now);
  });
  tx();

  return saved;
}
