export type UserRole = 'superadmin' | 'admin' | 'operator';
export type ThemeMode = 'light' | 'dark' | 'system';
export type LanguageCode = 'en' | 'ru' | 'uk';
export type HostStatus = 'UP' | 'DOWN' | 'UNKNOWN';
export type HostOutageStatus = 'host_down' | 'snmp_down';
export type MetricResolution = '1m' | '5m' | '30m' | '2h' | '1d';

export type GridColumns = 1 | 2 | 3;

export interface UserDto {
  id: number;
  username: string;
  fullName: string;
  role: UserRole;
  theme: ThemeMode;
  language: LanguageCode;
  gridColumns: GridColumns;
  sidebarCollapsed: boolean;
  sidebarWidth: number | null;
  showPeaks: boolean;
  showInterpolatedPoints: boolean;
  syncTooltips: boolean;
  canChangePassword: boolean;
  startChartsLocked: boolean;
  fullNameLocked: boolean;
  lockoutExempt: boolean;
  failedLoginAttempts?: number;
  lockedUntil?: number | null;
  isLocked?: boolean;
  isActive: boolean;
  isProtected?: boolean;
  isRoot?: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
}

export interface LoginLockoutMetaDto {
  blocked: boolean;
  blockType: 'user' | 'ip';
  remainingAttempts: number;
  attemptsUsed: number;
  maxAttempts: number;
  remainingMinutes: number;
}

export interface SecuritySettingsDto {
  maxLoginAttempts: number;
  lockoutDurationMinutes: number;
  attemptResetMinutes: number;
  alertAfterAttempt: number;
  userLockoutEnabled?: boolean;
  ipWhitelist: string[];
  ipBlacklist: string[];
}

export interface BlockedIpDto {
  ip: string;
  failedAttempts: number;
  lastFailedAt: number;
  blockedUntil: number;
  remainingMinutes: number;
  lastUsername: string | null;
}

export interface NotificationSettingsDto {
  telegramEnabled: boolean;
  hasTelegramBotToken: boolean;
  telegramChatId: string;
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  hasSmtpPass: boolean;
  smtpSecure: boolean;
  smtpFrom: string;
  smtpTo: string;
}

export interface NotificationSettingsUpdateDto {
  telegramEnabled: boolean;
  telegramBotToken?: string;
  telegramChatId: string;
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass?: string;
  smtpSecure: boolean;
  smtpFrom: string;
  smtpTo: string;
}

export interface HostDto {
  id: number;
  hostname: string;
  groupName: string;
  ip: string;
  snmpVersion: 1 | 2;
  snmpCounterBits: 32 | 64;
  pollIntervalSec: 30 | 60;
  status: HostStatus;
  statusChangedAt: number | null;
  lastSeenAt: number | null;
  latencyMs: number | null;
  lastPollAt: number | null;
  lastPollError: string | null;
  isArchived: boolean;
  snmpCommunity?: string;
}

export interface EmptyHostDto {
  id: number;
  hostname: string;
  ip: string;
  groupName: string;
  pingMs: number | null;
  lastDiscoveryAt: number | null;
  lastPollError: string | null;
}

export interface InterfaceDto {
  id: number;
  hostId: number;
  ifIndex: number;
  ifDescr: string | null;
  ifName: string | null;
  ifAlias: string | null;
  customAlias: string | null;
  ifType: number | null;
  speedBps: number;
  adminStatus: number | null;
  operStatus: number | null;
  isHidden: boolean;
  isStale: boolean;
  displayOrder: number;
  updatedAt: number;
}

export interface HostDetailDto extends HostDto {
  sysDescr: string | null;
  sysUptimeTicks: number | null;
  sysUptimeUpdatedAt: number | null;
  lastDiscoveryAt: number | null;
  interfaces: InterfaceDto[];
}

export interface PortWithHostDto {
  interface: InterfaceDto;
  host: HostDto;
}

export interface StartChartDto {
  id: number;
  interfaceId: number;
  customTitle: string | null;
  sortOrder: number;
  createdAt: number;
  interface: InterfaceDto;
  host: HostDto;
}

export interface StartChartsTargetUserDto {
  id: number;
  username: string;
  fullName: string;
  role: UserRole;
  startChartsLocked: boolean;
}

export interface StartChartExportItemDto {
  hostname: string;
  if_name: string | null;
  if_index: number;
  display_order: number;
  custom_title?: string | null;
}

export interface StartChartsExportPayloadDto {
  version: string;
  exportedAt: string;
  username: string;
  charts: StartChartExportItemDto[];
}

export type StartChartsImportMode = 'replace' | 'append';

export interface StartChartsImportSkippedItemDto {
  hostname: string;
  if_name: string | null;
  if_index: number;
  reason: string;
}

export interface StartChartsImportSummaryDto {
  mode: StartChartsImportMode;
  imported: number;
  skipped: number;
  total: number;
  skippedItems: StartChartsImportSkippedItemDto[];
  charts: StartChartDto[];
}

export interface MetricStatsDto {
  inMax: number;
  inAvg: number;
  inCurrent: number;
  outMax: number;
  outAvg: number;
  outCurrent: number;
}

export interface HostStatusSpanDto {
  status: HostOutageStatus;
  from: number;
  to: number;
}

export interface MetricSeriesDto {
  ts: number[];
  inAvg: (number | null)[];
  inMax: (number | null)[];
  outAvg: (number | null)[];
  outMax: (number | null)[];
  stats: MetricStatsDto;
  statusSpans?: HostStatusSpanDto[];
}

export interface MetricsResponseDto {
  resolution: MetricResolution;
  stepSec: number;
  from: number;
  to: number;
  clampedFrom?: number;
  series: Record<string, MetricSeriesDto>;
}

export type SystemEventSeverity = 'info' | 'warn' | 'error';

export interface SystemEventDto {
  id: number;
  eventType: string;
  severity: SystemEventSeverity;
  message: string;
  details: Record<string, unknown> | null;
  createdAt: number;
}

export interface SearchMatchDto {
  hostId: number;
  hostname: string;
  groupName: string;
  ip: string;
  hostStatus: HostStatus;
  interfaceId: number;
  ifIndex: number;
  ifName: string | null;
  ifDescr: string | null;
  ifAlias: string | null;
  customAlias: string | null;
  speedBps: number;
}

export interface TaskStateDto {
  running: boolean;
  startedAt: number | null;
  finishedAt: number | null;
  summary: string | null;
  error: string | null;
}

export interface TaskTriggerResponseDto {
  status: 'started' | 'already_running';
  task: TaskStateDto;
}

export interface SystemHealthDto {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  dbSizeBytes: number;
  walSizeBytes: number;
  activeHosts: number;
  upHosts: number;
  downHosts: number;
  archivedHosts: number;
  activeInterfaces: number;
  lastPingDurationMs: number | null;
  lastSnmpDurationMs: number | null;
  snmpSuccessRate1h: number | null;
  snmpFailedPolls1h: number;
  uptimeSec: number;
  tasks: {
    sync: TaskStateDto;
    discover: TaskStateDto;
  };
}

export interface DemoCredentialPairDto {
  username: string;
  password: string;
}

export interface DemoCredentialsDto {
  superadmin: DemoCredentialPairDto;
  viewer: DemoCredentialPairDto;
}

export interface BrandingDto {
  appName: string;
  appShortTag: string;
  appSubtitle: string;
  appAuthor: string;
  enabledLanguages?: LanguageCode[];
  defaultLanguage?: LanguageCode;
  showGithubLink?: boolean;
  githubUrl?: string;
  demoMode?: boolean;
  demoCredentials?: DemoCredentialsDto;
}

export interface HealthCheckDto {
  status: 'ok' | 'degraded';
  db: 'connected' | 'error';
  uptimeSec: number;
  timestamp: number;
  branding?: BrandingDto;
}

export type ChangelogTag = 'NEW' | 'FIX' | 'SECURITY' | 'IMPROVEMENT';

export interface ChangelogItemDto {
  tag: ChangelogTag;
  text: string;
}

export interface ChangelogSectionDto {
  heading: string;
  items: ChangelogItemDto[];
}

export interface ChangelogReleaseDto {
  version: string;
  date: string;
  sections: ChangelogSectionDto[];
}

export interface ChangelogResponseDto {
  currentVersion: string;
  releases: ChangelogReleaseDto[];
}

export interface BackupConfigDto {
  enabled: boolean;
  intervalHours: number;
  retentionCount: number;
}

export interface BackupFileDto {
  filename: string;
  sizeBytes: number;
  createdAt: number;
  isPreRestore: boolean;
}

export interface BackupsListResponseDto {
  config: BackupConfigDto;
  backups: BackupFileDto[];
  demoMode: boolean;
  maxUploadMb?: number;
}

export type DiskIoProfile = 'fast_nvme' | 'balanced_sata' | 'low_io' | 'custom';

export interface RuntimeTuningSettingsDto {
  diskIoProfile: DiskIoProfile;
  rollupChunkSize: number;
  rollupChunkPauseMs: number;
  metricsFlushIntervalMinutes: number;
  sqliteCacheSizeMb: number;
  autoRediscoveryIntervalHours: number;
  autoRediscoveryConcurrency: number;
  snmpBackoffThreshold: number;
  snmpBackoffMinutes: number;
}

export const DISK_IO_PROFILE_PRESETS: Record<
  Exclude<DiskIoProfile, 'custom'>,
  { rollupChunkSize: number; rollupChunkPauseMs: number; metricsFlushIntervalMinutes: number }
> = {
  fast_nvme: { rollupChunkSize: 4000, rollupChunkPauseMs: 10, metricsFlushIntervalMinutes: 1 },
  balanced_sata: { rollupChunkSize: 1500, rollupChunkPauseMs: 50, metricsFlushIntervalMinutes: 10 },
  low_io: { rollupChunkSize: 500, rollupChunkPauseMs: 150, metricsFlushIntervalMinutes: 15 },
};

export function resolveDiskIoProfile(
  rollupChunkSize: number,
  rollupChunkPauseMs: number,
  metricsFlushIntervalMinutes: number = 10,
): DiskIoProfile {
  for (const [profile, preset] of Object.entries(DISK_IO_PROFILE_PRESETS) as Array<
    [
      Exclude<DiskIoProfile, 'custom'>,
      { rollupChunkSize: number; rollupChunkPauseMs: number; metricsFlushIntervalMinutes: number },
    ]
  >) {
    if (
      preset.rollupChunkSize === rollupChunkSize &&
      preset.rollupChunkPauseMs === rollupChunkPauseMs &&
      preset.metricsFlushIntervalMinutes === metricsFlushIntervalMinutes
    ) {
      return profile;
    }
  }
  return 'custom';
}
