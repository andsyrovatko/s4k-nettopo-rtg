import type {
  BlockedIpDto,
  NotificationSettingsDto,
  NotificationSettingsUpdateDto,
  SecuritySettingsDto,
} from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';
import type { NotificationRuntimeConfig } from '../../security/alerts.js';
import { ipMatchesEntry, isValidIpOrCidr, normalizeIp } from '../../security/ipUtils.js';
import { sanitizeControlChars, sanitizeEnvValue } from '../../security/sanitize.js';

export const SECURITY_SETTINGS_KEY = 'security_fail2ban';
export const NOTIFICATION_SETTINGS_KEY = 'security_notifications';

export const DEFAULT_SECURITY_SETTINGS: SecuritySettingsDto = {
  maxLoginAttempts: 5,
  lockoutDurationMinutes: 60,
  attemptResetMinutes: 15,
  alertAfterAttempt: 3,
  userLockoutEnabled: true,
  ipWhitelist: [],
  ipBlacklist: [],
};

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    return fallback;
  }
  const n = Math.trunc(val);
  if (n < min || n > max) {
    return fallback;
  }
  return n;
}

function requireBoundedInt(val: unknown, field: string, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val)) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  if (val < min || val > max) {
    throw new Error(`${field} must be between ${min} and ${max}`);
  }
  return val;
}

export function getSecuritySettings(db: SqliteDatabase): SecuritySettingsDto {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(SECURITY_SETTINGS_KEY) as { value: string } | undefined;

  if (!row) {
    return { ...DEFAULT_SECURITY_SETTINGS, ipWhitelist: [], ipBlacklist: [] };
  }

  try {
    const parsed = JSON.parse(row.value) as Partial<SecuritySettingsDto>;
    const ipWhitelist = Array.isArray(parsed.ipWhitelist)
      ? parsed.ipWhitelist.filter((entry): entry is string => typeof entry === 'string' && isValidIpOrCidr(entry))
      : [];
    const ipBlacklist = Array.isArray(parsed.ipBlacklist)
      ? parsed.ipBlacklist.filter((entry): entry is string => typeof entry === 'string' && isValidIpOrCidr(entry))
      : [];
    return {
      maxLoginAttempts: clampInt(parsed.maxLoginAttempts, 1, 50, DEFAULT_SECURITY_SETTINGS.maxLoginAttempts),
      lockoutDurationMinutes: clampInt(
        parsed.lockoutDurationMinutes,
        1,
        10080,
        DEFAULT_SECURITY_SETTINGS.lockoutDurationMinutes,
      ),
      attemptResetMinutes: clampInt(
        parsed.attemptResetMinutes,
        1,
        10080,
        DEFAULT_SECURITY_SETTINGS.attemptResetMinutes,
      ),
      alertAfterAttempt: clampInt(
        parsed.alertAfterAttempt,
        1,
        50,
        DEFAULT_SECURITY_SETTINGS.alertAfterAttempt,
      ),
      userLockoutEnabled:
        typeof parsed.userLockoutEnabled === 'boolean' ? parsed.userLockoutEnabled : true,
      ipWhitelist,
      ipBlacklist,
    };
  } catch {
    return { ...DEFAULT_SECURITY_SETTINGS, ipWhitelist: [], ipBlacklist: [] };
  }
}

export function unbanWhitelistedIps(db: SqliteDatabase, whitelist: string[]): number {
  if (whitelist.length === 0) {
    return 0;
  }
  const rows = db.prepare('SELECT ip FROM ip_login_blocks').all() as Array<{ ip: string }>;
  const deleteStmt = db.prepare('DELETE FROM ip_login_blocks WHERE ip = ?');
  let removed = 0;

  const tx = db.transaction(() => {
    for (const row of rows) {
      if (whitelist.some((entry) => ipMatchesEntry(row.ip, entry))) {
        removed += deleteStmt.run(row.ip).changes;
      }
    }
  });
  tx();
  return removed;
}

function sanitizeIpList(rawList: unknown, fieldName: string): string[] {
  if (!Array.isArray(rawList) || !rawList.every((x) => typeof x === 'string')) {
    throw new Error(`${fieldName} must be an array of IP or CIDR strings`);
  }
  if (rawList.length > 200) {
    throw new Error(`${fieldName} cannot exceed 200 entries`);
  }
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const rawEntry of rawList) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (!isValidIpOrCidr(entry)) {
      throw new Error(`Invalid IP or CIDR entry: "${entry}"`);
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      cleaned.push(entry);
    }
  }
  return cleaned;
}

export function validateAndSaveSecuritySettings(
  db: SqliteDatabase,
  input: Partial<SecuritySettingsDto>,
): { settings: SecuritySettingsDto; unbannedCount: number } {
  const maxLoginAttempts = requireBoundedInt(input.maxLoginAttempts, 'maxLoginAttempts', 1, 50);
  const lockoutDurationMinutes = requireBoundedInt(
    input.lockoutDurationMinutes,
    'lockoutDurationMinutes',
    1,
    10080,
  );
  const attemptResetMinutes = requireBoundedInt(
    input.attemptResetMinutes,
    'attemptResetMinutes',
    1,
    10080,
  );
  const alertAfterAttempt = requireBoundedInt(input.alertAfterAttempt, 'alertAfterAttempt', 1, 50);
  const current = getSecuritySettings(db);
  if (input.userLockoutEnabled !== undefined && typeof input.userLockoutEnabled !== 'boolean') {
    throw new Error('userLockoutEnabled must be a boolean');
  }
  const userLockoutEnabled = input.userLockoutEnabled ?? current.userLockoutEnabled ?? true;

  const cleanedWhitelist = sanitizeIpList(input.ipWhitelist, 'ipWhitelist');
  const cleanedBlacklist =
    input.ipBlacklist === undefined ? [] : sanitizeIpList(input.ipBlacklist, 'ipBlacklist');

  const nextSettings: SecuritySettingsDto = {
    maxLoginAttempts,
    lockoutDurationMinutes,
    attemptResetMinutes,
    alertAfterAttempt,
    userLockoutEnabled,
    ipWhitelist: cleanedWhitelist,
    ipBlacklist: cleanedBlacklist,
  };

  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(SECURITY_SETTINGS_KEY, JSON.stringify(nextSettings), now);

  const unbannedCount = unbanWhitelistedIps(db, cleanedWhitelist);
  return { settings: nextSettings, unbannedCount };
}

export function listActiveBlockedIps(
  db: SqliteDatabase,
  nowSec: number = Math.floor(Date.now() / 1000),
): BlockedIpDto[] {
  const rows = db
    .prepare(
      `SELECT ip, failed_attempts, last_failed_at, blocked_until, last_username
       FROM ip_login_blocks
       WHERE blocked_until IS NOT NULL AND blocked_until > ?
       ORDER BY blocked_until DESC, ip ASC`,
    )
    .all(nowSec) as Array<{
    ip: string;
    failed_attempts: number;
    last_failed_at: number;
    blocked_until: number;
    last_username: string | null;
  }>;

  return rows.map((row) => ({
    ip: row.ip,
    failedAttempts: row.failed_attempts,
    lastFailedAt: row.last_failed_at,
    blockedUntil: row.blocked_until,
    remainingMinutes: Math.max(1, Math.ceil((row.blocked_until - nowSec) / 60)),
    lastUsername: row.last_username,
  }));
}

export function unbanIp(db: SqliteDatabase, rawIp: string): number {
  const normalized = normalizeIp(rawIp);
  if (!normalized) {
    throw new Error('Invalid IP address');
  }
  return db.prepare('DELETE FROM ip_login_blocks WHERE ip = ?').run(normalized).changes;
}

export function addWhitelistEntryAndUnban(
  db: SqliteDatabase,
  rawEntry: string,
): { settings: SecuritySettingsDto; blockedIps: BlockedIpDto[]; unbannedCount: number } {
  const entry = rawEntry.trim();
  if (!entry || !isValidIpOrCidr(entry)) {
    throw new Error(`Invalid IP or CIDR entry: "${rawEntry}"`);
  }

  const current = getSecuritySettings(db);
  const nextWhitelist = current.ipWhitelist.includes(entry)
    ? current.ipWhitelist
    : [...current.ipWhitelist, entry];
  const nextBlacklist = current.ipBlacklist.filter((b) => b !== entry);

  const { settings, unbannedCount } = validateAndSaveSecuritySettings(db, {
    ...current,
    ipWhitelist: nextWhitelist,
    ipBlacklist: nextBlacklist,
  });
  return {
    settings,
    blockedIps: listActiveBlockedIps(db),
    unbannedCount,
  };
}

export function addBlacklistEntryAndClearBlock(
  db: SqliteDatabase,
  rawEntry: string,
): { settings: SecuritySettingsDto; blockedIps: BlockedIpDto[] } {
  const entry = rawEntry.trim();
  if (!entry || !isValidIpOrCidr(entry)) {
    throw new Error(`Invalid IP or CIDR entry: "${rawEntry}"`);
  }

  const current = getSecuritySettings(db);
  const nextBlacklist = current.ipBlacklist.includes(entry)
    ? current.ipBlacklist
    : [...current.ipBlacklist, entry];
  const nextWhitelist = current.ipWhitelist.filter((w) => w !== entry);

  const { settings } = validateAndSaveSecuritySettings(db, {
    ...current,
    ipWhitelist: nextWhitelist,
    ipBlacklist: nextBlacklist,
  });

  // Clear temporary Fail2Ban block entries matching this IP/CIDR
  const rows = db.prepare('SELECT ip FROM ip_login_blocks').all() as Array<{ ip: string }>;
  const deleteStmt = db.prepare('DELETE FROM ip_login_blocks WHERE ip = ?');
  const tx = db.transaction(() => {
    for (const row of rows) {
      if (ipMatchesEntry(row.ip, entry)) {
        deleteStmt.run(row.ip);
      }
    }
  });
  tx();

  return {
    settings,
    blockedIps: listActiveBlockedIps(db),
  };
}

export interface IpBlockRow {
  ip: string;
  failed_attempts: number;
  last_failed_at: number;
  blocked_until: number | null;
  last_username: string | null;
  updated_at: number;
}

export function getIpBlockRecord(db: SqliteDatabase, ip: string): IpBlockRow | undefined {
  return db
    .prepare(
      `SELECT ip, failed_attempts, last_failed_at, blocked_until, last_username, updated_at
       FROM ip_login_blocks
       WHERE ip = ?`,
    )
    .get(ip) as IpBlockRow | undefined;
}

export function clearIpBlockRecord(db: SqliteDatabase, ip: string): void {
  db.prepare('DELETE FROM ip_login_blocks WHERE ip = ?').run(ip);
}

export function recordIpFailedAttempt(
  db: SqliteDatabase,
  ip: string,
  username: string,
  settings: SecuritySettingsDto,
  nowSec: number,
): { attempts: number; blockedUntil: number | null; newlyBlocked: boolean } {
  const existing = getIpBlockRecord(db, ip);
  const resetCutoff = settings.attemptResetMinutes * 60;

  let prevAttempts = 0;
  if (existing) {
    const expiredBlock = existing.blocked_until !== null && existing.blocked_until <= nowSec;
    const staleCounter = nowSec - existing.last_failed_at >= resetCutoff;
    if (!expiredBlock && !staleCounter) {
      prevAttempts = existing.failed_attempts;
    }
  }

  const nextAttempts = prevAttempts + 1;
  const newlyBlocked = nextAttempts >= settings.maxLoginAttempts;
  const blockedUntil = newlyBlocked ? nowSec + settings.lockoutDurationMinutes * 60 : null;
  const safeUsername = sanitizeControlChars(username).slice(0, 64);

  db.prepare(
    `INSERT INTO ip_login_blocks (ip, failed_attempts, last_failed_at, blocked_until, last_username, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(ip) DO UPDATE SET
       failed_attempts = excluded.failed_attempts,
       last_failed_at = excluded.last_failed_at,
       blocked_until = excluded.blocked_until,
       last_username = excluded.last_username,
       updated_at = excluded.updated_at`,
  ).run(ip, nextAttempts, nowSec, blockedUntil, safeUsername, nowSec);

  return { attempts: nextAttempts, blockedUntil, newlyBlocked };
}

function buildDefaultNotificationConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): NotificationRuntimeConfig {
  const telegramBotToken = sanitizeEnvValue(env.TELEGRAM_BOT_TOKEN ?? '');
  const telegramChatId = sanitizeEnvValue(env.TELEGRAM_CHAT_ID ?? '');
  const smtpHost = sanitizeEnvValue(env.SMTP_HOST ?? '');
  const parsedPort = Number.parseInt(env.SMTP_PORT ?? '587', 10);
  const smtpPort = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 587;
  const smtpUser = sanitizeEnvValue(env.SMTP_USER ?? '');
  const smtpPass = sanitizeEnvValue(env.SMTP_PASS ?? '');
  const smtpSecure = (env.SMTP_SECURE ?? '').trim().toLowerCase() === 'true';
  const smtpFrom = sanitizeEnvValue(env.SMTP_FROM ?? '');
  const smtpTo = sanitizeEnvValue(env.SMTP_TO ?? '');

  return {
    telegramEnabled: Boolean(telegramBotToken && telegramChatId),
    telegramBotToken,
    telegramChatId,
    smtpEnabled: Boolean(smtpHost && smtpFrom && smtpTo),
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPass,
    smtpSecure,
    smtpFrom,
    smtpTo,
  };
}

export function bootstrapNotificationSettingsFromEnv(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const existing = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(NOTIFICATION_SETTINGS_KEY) as { value: string } | undefined;

  if (existing) {
    return;
  }

  const initial = buildDefaultNotificationConfigFromEnv(env);
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)`,
  ).run(NOTIFICATION_SETTINGS_KEY, JSON.stringify(initial), now);
}

export function getNotificationConfig(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv = process.env,
): NotificationRuntimeConfig {
  const row = db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(NOTIFICATION_SETTINGS_KEY) as { value: string } | undefined;

  if (!row) {
    return buildDefaultNotificationConfigFromEnv(env);
  }

  try {
    const parsed = JSON.parse(row.value) as Partial<NotificationRuntimeConfig>;
    const fallback = buildDefaultNotificationConfigFromEnv(env);
    return {
      telegramEnabled:
        typeof parsed.telegramEnabled === 'boolean' ? parsed.telegramEnabled : fallback.telegramEnabled,
      telegramBotToken:
        typeof parsed.telegramBotToken === 'string' ? parsed.telegramBotToken : fallback.telegramBotToken,
      telegramChatId:
        typeof parsed.telegramChatId === 'string' ? parsed.telegramChatId : fallback.telegramChatId,
      smtpEnabled: typeof parsed.smtpEnabled === 'boolean' ? parsed.smtpEnabled : fallback.smtpEnabled,
      smtpHost: typeof parsed.smtpHost === 'string' ? parsed.smtpHost : fallback.smtpHost,
      smtpPort: clampInt(parsed.smtpPort, 1, 65535, fallback.smtpPort),
      smtpUser: typeof parsed.smtpUser === 'string' ? parsed.smtpUser : fallback.smtpUser,
      smtpPass: typeof parsed.smtpPass === 'string' ? parsed.smtpPass : fallback.smtpPass,
      smtpSecure: typeof parsed.smtpSecure === 'boolean' ? parsed.smtpSecure : fallback.smtpSecure,
      smtpFrom: typeof parsed.smtpFrom === 'string' ? parsed.smtpFrom : fallback.smtpFrom,
      smtpTo: typeof parsed.smtpTo === 'string' ? parsed.smtpTo : fallback.smtpTo,
    };
  } catch {
    return buildDefaultNotificationConfigFromEnv(env);
  }
}

export function maskNotificationConfig(cfg: NotificationRuntimeConfig): NotificationSettingsDto {
  return {
    telegramEnabled: cfg.telegramEnabled,
    hasTelegramBotToken: cfg.telegramBotToken.length > 0,
    telegramChatId: cfg.telegramChatId,
    smtpEnabled: cfg.smtpEnabled,
    smtpHost: cfg.smtpHost,
    smtpPort: cfg.smtpPort,
    smtpUser: cfg.smtpUser,
    hasSmtpPass: cfg.smtpPass.length > 0,
    smtpSecure: cfg.smtpSecure,
    smtpFrom: cfg.smtpFrom,
    smtpTo: cfg.smtpTo,
  };
}

export function validateAndSaveNotificationSettings(
  db: SqliteDatabase,
  input: Partial<NotificationSettingsUpdateDto>,
): { settings: NotificationSettingsDto } {
  const existing = getNotificationConfig(db);

  if (typeof input.telegramEnabled !== 'boolean' || typeof input.smtpEnabled !== 'boolean') {
    throw new Error('telegramEnabled and smtpEnabled must be booleans');
  }
  if (typeof input.smtpSecure !== 'boolean') {
    throw new Error('smtpSecure must be a boolean');
  }

  const smtpPort = requireBoundedInt(input.smtpPort, 'smtpPort', 1, 65535);
  const telegramChatId = sanitizeEnvValue(String(input.telegramChatId ?? '')).slice(0, 128);
  const smtpHost = sanitizeEnvValue(String(input.smtpHost ?? '')).slice(0, 255);
  const smtpUser = sanitizeEnvValue(String(input.smtpUser ?? '')).slice(0, 255);
  const smtpFrom = sanitizeEnvValue(String(input.smtpFrom ?? '')).slice(0, 255);
  const smtpTo = sanitizeEnvValue(String(input.smtpTo ?? '')).slice(0, 512);

  // Preserve stored secret if input is omitted or blank
  const incomingToken =
    typeof input.telegramBotToken === 'string' ? sanitizeEnvValue(input.telegramBotToken) : '';
  const telegramBotToken = incomingToken ? incomingToken.slice(0, 256) : existing.telegramBotToken;

  const incomingPass = typeof input.smtpPass === 'string' ? sanitizeEnvValue(input.smtpPass) : '';
  const smtpPass = incomingPass ? incomingPass.slice(0, 256) : existing.smtpPass;

  if (input.telegramEnabled && (!telegramBotToken || !telegramChatId)) {
    throw new Error('Telegram Bot Token and Chat ID are required when Telegram alerts are enabled');
  }
  if (input.smtpEnabled && (!smtpHost || !smtpFrom || !smtpTo)) {
    throw new Error('SMTP Host, From Address, and To Address(es) are required when Email alerts are enabled');
  }

  const nextConfig: NotificationRuntimeConfig = {
    telegramEnabled: input.telegramEnabled,
    telegramBotToken,
    telegramChatId,
    smtpEnabled: input.smtpEnabled,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPass,
    smtpSecure: input.smtpSecure,
    smtpFrom,
    smtpTo,
  };

  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(NOTIFICATION_SETTINGS_KEY, JSON.stringify(nextConfig), now);

  return {
    settings: maskNotificationConfig(nextConfig),
  };
}
