import { parseDurationIntervalSec } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';
import { validateSafeRegex } from '../../security/sanitize.js';

export const IGNORED_INTERFACES_KEY = 'ignored_interface_patterns';
export const AUTO_REDISCOVERY_KEY = 'auto_rediscovery_interval';
export const STALE_INTERFACE_RETENTION_DAYS_KEY = 'stale_interface_retention_days';
export const DEFAULT_AUTO_REDISCOVERY_INTERVAL = '1h';
export const DEFAULT_AUTO_REDISCOVERY_SEC = 3600;
export const DEFAULT_STALE_INTERFACE_RETENTION_DAYS = 30;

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
