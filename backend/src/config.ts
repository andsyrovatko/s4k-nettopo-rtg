import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import type { BrandingDto, LanguageCode, RuntimeTuningSettingsDto } from '@nettopo-rtg/shared';
import { resolveDiskIoProfile } from '@nettopo-rtg/shared';

export interface BackupEnvConfig {
  enabled: boolean;
  intervalHours: number;
  retentionCount: number;
  dir: string;
  maxUploadMb: number;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  dbPath: string;
  hostsDir: string;
  envFilePath: string;
  adminUser: string;
  adminPassword: string;
  jwtSecret: string;
  snmpConcurrency: number;
  cookieSecure: boolean;
  demoMode: boolean;
  enabledLanguages: LanguageCode[];
  defaultLanguage: LanguageCode;
  showGithubLink: boolean;
  githubUrl: string;
  backup: BackupEnvConfig;
  branding: BrandingDto;
  runtimeTuning: RuntimeTuningSettingsDto;
}

const ALL_SUPPORTED_LANGUAGES: readonly LanguageCode[] = ['en', 'uk', 'ru'];

export function normalizeLanguageCode(raw: string | undefined | null): LanguageCode | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'en') return 'en';
  if (normalized === 'uk' || normalized === 'ua') return 'uk';
  if (normalized === 'ru') return 'ru';
  return null;
}

export function parseEnabledLanguages(raw: string | undefined): LanguageCode[] {
  if (!raw || !raw.trim()) {
    return [...ALL_SUPPORTED_LANGUAGES];
  }
  const seen = new Set<LanguageCode>();
  const result: LanguageCode[] = [];
  for (const part of raw.split(',')) {
    const code = normalizeLanguageCode(part);
    if (code && !seen.has(code)) {
      seen.add(code);
      result.push(code);
    }
  }
  return result.length > 0 ? result : [...ALL_SUPPORTED_LANGUAGES];
}

export function resolveDefaultLanguage(
  raw: string | undefined,
  enabledLanguages: readonly LanguageCode[],
): LanguageCode {
  const normalized = normalizeLanguageCode(raw);
  if (normalized && enabledLanguages.includes(normalized)) {
    return normalized;
  }
  if (enabledLanguages.includes('en')) {
    return 'en';
  }
  return enabledLanguages[0] ?? 'en';
}

export const DEFAULT_GITHUB_URL = 'https://github.com/andsyrovatko/s4k-nettopo-rtg';

export const DEFAULT_BRANDING: BrandingDto = {
  appName: 'Router Traffic Grapher',
  appShortTag: 'RTG',
  appSubtitle: 'Network Interface Monitoring',
  appAuthor: '',
};

function parseIntEnv(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBoundedIntEnv(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}

function parseNonNegativeIntEnv(value: string | undefined, fallback: number): number {
  if (!value || !value.trim()) {
    return fallback;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const demoMode = (env.DEMO_MODE ?? '').trim().toLowerCase() === 'true';
  const enabledLanguages = parseEnabledLanguages(env.ENABLED_LANGUAGES);
  const defaultLanguage = resolveDefaultLanguage(env.DEFAULT_LANGUAGE, enabledLanguages);
  const showGithubLink = (env.SHOW_GITHUB_LINK ?? 'true').trim().toLowerCase() !== 'false';
  const githubUrl = (env.GITHUB_URL ?? '').trim() || DEFAULT_GITHUB_URL;
  const rawDbPath = (env.DB_PATH ?? '').trim() || '/app/data/db/nettopo-rtg.sqlite';
  const dbPath =
    demoMode && rawDbPath !== ':memory:'
      ? path.join(path.dirname(rawDbPath), 'nettopo-rtg-demo.sqlite')
      : rawDbPath;

  const rollupChunkSize = parseBoundedIntEnv(env.ROLLUP_CHUNK_SIZE, 1500, 100, 10000);
  const rollupChunkPauseMs = parseBoundedIntEnv(env.ROLLUP_CHUNK_PAUSE_MS, 50, 0, 2000);
  const metricsFlushIntervalMinutes = parseBoundedIntEnv(env.METRICS_FLUSH_INTERVAL_MINUTES, 10, 1, 15);

  return {
    port: parseIntEnv(env.PORT, 3000),
    nodeEnv: env.NODE_ENV ?? 'development',
    dbPath,
    hostsDir: env.HOSTS_DIR ?? '/app/data/hosts',
    envFilePath: env.ENV_FILE_PATH ?? path.resolve(process.cwd(), '.env'),
    adminUser: demoMode ? 'superadmin' : (env.ADMIN_USER ?? '').trim() || 'superadmin',
    adminPassword: demoMode ? 'superadmin' : env.ADMIN_PASSWORD || 'superadmin',
    jwtSecret: demoMode ? crypto.randomBytes(32).toString('hex') : (env.JWT_SECRET || ''),
    snmpConcurrency: parseIntEnv(env.SNMP_CONCURRENCY, 20),
    cookieSecure: (env.COOKIE_SECURE ?? '').toLowerCase() === 'true',
    demoMode,
    enabledLanguages,
    defaultLanguage,
    showGithubLink,
    githubUrl,
    backup: {
      enabled: (env.BACKUP_ENABLED ?? 'true').trim().toLowerCase() !== 'false',
      intervalHours: parseBoundedIntEnv(env.BACKUP_INTERVAL_HOURS, 24, 1, 720),
      retentionCount: parseBoundedIntEnv(env.BACKUP_RETENTION_COUNT, 7, 1, 100),
      dir: (env.BACKUP_DIR ?? '').trim() || '/app/data/db-backups',
      maxUploadMb: parseNonNegativeIntEnv(env.BACKUP_MAX_UPLOAD_MB, 4096),
    },
    branding: {
      appName: (env.APP_NAME ?? '').trim() || DEFAULT_BRANDING.appName,
      appShortTag: (env.APP_SHORT_TAG ?? '').trim() || DEFAULT_BRANDING.appShortTag,
      appSubtitle: (env.APP_SUBTITLE ?? '').trim() || DEFAULT_BRANDING.appSubtitle,
      appAuthor: (env.APP_AUTHOR ?? '').trim() || DEFAULT_BRANDING.appAuthor,
    },
    runtimeTuning: {
      diskIoProfile: resolveDiskIoProfile(
        rollupChunkSize,
        rollupChunkPauseMs,
        metricsFlushIntervalMinutes,
      ),
      rollupChunkSize,
      rollupChunkPauseMs,
      metricsFlushIntervalMinutes,
      sqliteCacheSizeMb: parseBoundedIntEnv(env.SQLITE_CACHE_SIZE_MB, 64, 16, 512),
      autoRediscoveryIntervalHours: parseBoundedIntEnv(env.AUTO_REDISCOVERY_INTERVAL_HOURS, 12, 1, 336),
      autoRediscoveryConcurrency: parseBoundedIntEnv(env.AUTO_REDISCOVERY_CONCURRENCY, 2, 1, 10),
      snmpBackoffThreshold: parseBoundedIntEnv(env.SNMP_BACKOFF_THRESHOLD, 3, 1, 20),
      snmpBackoffMinutes: parseBoundedIntEnv(env.SNMP_BACKOFF_MINUTES, 5, 0, 120),
    },
  };
}
