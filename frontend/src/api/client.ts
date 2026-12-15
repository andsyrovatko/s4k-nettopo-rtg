import type {
  BackupConfigDto,
  BackupFileDto,
  BackupsListResponseDto,
  BlockedIpDto,
  BrandingDto,
  ChangelogResponseDto,
  EmptyHostDto,
  GridColumns,
  HostDetailDto,
  HostDto,
  InterfaceDto,
  LanguageCode,
  MetricsResponseDto,
  NotificationSettingsDto,
  NotificationSettingsUpdateDto,
  PortWithHostDto,
  RuntimeTuningSettingsDto,
  SearchMatchDto,
  SecuritySettingsDto,
  StartChartDto,
  StartChartExportItemDto,
  StartChartsExportPayloadDto,
  StartChartsImportMode,
  StartChartsImportSummaryDto,
  StartChartsTargetUserDto,
  SystemEventDto,
  SystemHealthDto,
  TaskTriggerResponseDto,
  ThemeMode,
  UserDto,
  UserRole,
} from '@nettopo-rtg/shared';

export class ApiError extends Error {
  public readonly status: number;
  public readonly data?: Record<string, unknown>;

  constructor(status: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    ...init,
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    let data: Record<string, unknown> | undefined;
    try {
      const errBody = (await response.json()) as Record<string, unknown>;
      data = errBody;
      if (typeof errBody?.error === 'string' && errBody.error) {
        message = errBody.error;
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new ApiError(response.status, message, data);
  }

  return (await response.json()) as T;
}

export const authApi = {
  me: () => apiFetch<{ user: UserDto }>('/api/auth/me'),
  login: (username: string, password: string) =>
    apiFetch<{ user: UserDto }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    }),
  logout: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  updatePreferences: (prefs: {
    theme?: ThemeMode;
    language?: LanguageCode;
    gridColumns?: GridColumns;
    sidebarCollapsed?: boolean;
    sidebarWidth?: number | null;
    showPeaks?: boolean;
    showInterpolatedPoints?: boolean;
    syncTooltips?: boolean;
  }) =>
    apiFetch<{ user: UserDto }>('/api/auth/preferences', {
      method: 'PATCH',
      body: JSON.stringify(prefs),
    }),
  changePassword: (currentPassword: string, newPassword: string, confirmPassword?: string) =>
    apiFetch<{ ok: boolean }>('/api/me/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
    }),
  updateProfile: (fullName: string) =>
    apiFetch<{ user: UserDto }>('/api/me/profile', {
      method: 'PATCH',
      body: JSON.stringify({ fullName }),
    }),
};

export const hostsApi = {
  list: () => apiFetch<{ hosts: HostDto[] }>('/api/hosts'),
  empty: () => apiFetch<{ emptyHosts: EmptyHostDto[] }>('/api/hosts/empty'),
  detail: (hostId: number, includeHidden: boolean = false) =>
    apiFetch<{ host: HostDetailDto }>(
      `/api/hosts/${hostId}${includeHidden ? '?includeHidden=true' : ''}`,
    ),
  update: (hostId: number, pollIntervalSec: 30 | 60) =>
    apiFetch<{ host: HostDetailDto }>(`/api/hosts/${hostId}`, {
      method: 'PATCH',
      body: JSON.stringify({ pollIntervalSec }),
    }),
  discover: (hostId: number) =>
    apiFetch<{ result: unknown }>(`/api/hosts/${hostId}/discover`, { method: 'POST' }),
  portsByIds: (portIds: number[], includeHidden: boolean = false) => {
    const params = new URLSearchParams({ ids: portIds.join(',') });
    if (includeHidden) {
      params.set('includeHidden', 'true');
    }
    return apiFetch<{ ports: PortWithHostDto[] }>(`/api/ports?${params.toString()}`);
  },
};

export const interfacesApi = {
  update: (
    interfaceId: number,
    patch: { customAlias?: string | null; isHidden?: boolean; displayOrder?: number },
  ) =>
    apiFetch<{ interface: InterfaceDto }>(`/api/interfaces/${interfaceId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
};

export const metricsApi = {
  getHostMetrics: (hostId: number, from: string, to: string, interfaceIds?: number[]) => {
    const params = new URLSearchParams({ from, to });
    if (interfaceIds && interfaceIds.length > 0) {
      params.set('interfaceIds', interfaceIds.join(','));
    }
    return apiFetch<MetricsResponseDto>(`/api/hosts/${hostId}/metrics?${params.toString()}`);
  },
  getBatchMetrics: (interfaceIds: number[], from: string, to: string) => {
    const params = new URLSearchParams({
      interfaceIds: interfaceIds.join(','),
      from,
      to,
    });
    return apiFetch<MetricsResponseDto>(`/api/metrics/batch?${params.toString()}`);
  },
};

export const searchApi = {
  searchPorts: (query: string) =>
    apiFetch<{ matches: SearchMatchDto[] }>(`/api/search?q=${encodeURIComponent(query)}`),
};

function startChartsUserQuery(userId?: number): string {
  return userId !== undefined ? `?userId=${userId}` : '';
}

export const startChartsApi = {
  list: (userId?: number) =>
    apiFetch<{ charts: StartChartDto[]; targetUser?: StartChartsTargetUserDto }>(
      `/api/start-charts${startChartsUserQuery(userId)}`,
    ),
  add: (interfaceId: number, customTitle?: string | null, userId?: number) =>
    apiFetch<{ chart: StartChartDto | null; charts: StartChartDto[]; targetUser?: StartChartsTargetUserDto }>(
      `/api/start-charts${startChartsUserQuery(userId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ interfaceId, customTitle }),
      },
    ),
  update: (
    interfaceId: number,
    patch: { customTitle?: string | null; sortOrder?: number },
    userId?: number,
  ) =>
    apiFetch<{ chart: StartChartDto | null; charts: StartChartDto[]; targetUser?: StartChartsTargetUserDto }>(
      `/api/start-charts/${interfaceId}${startChartsUserQuery(userId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    ),
  remove: (interfaceId: number, userId?: number) =>
    apiFetch<{ ok: boolean; charts: StartChartDto[]; targetUser?: StartChartsTargetUserDto }>(
      `/api/start-charts/${interfaceId}${startChartsUserQuery(userId)}`,
      {
        method: 'DELETE',
      },
    ),
  exportJson: (userId?: number) =>
    apiFetch<StartChartsExportPayloadDto>(`/api/start-charts/export${startChartsUserQuery(userId)}`),
  importJson: (mode: StartChartsImportMode, charts: StartChartExportItemDto[], userId?: number) =>
    apiFetch<StartChartsImportSummaryDto>(
      `/api/start-charts/import${startChartsUserQuery(userId)}`,
      {
        method: 'POST',
        body: JSON.stringify({ mode, charts }),
      },
    ),
};

export const adminApi = {
  listUsers: () => apiFetch<{ users: UserDto[] }>('/api/admin/users'),
  createUser: (payload: { username: string; password: string; role: UserRole; fullName?: string }) =>
    apiFetch<{ user: UserDto }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateUser: (
    userId: number,
    payload: { role?: UserRole; password?: string; isActive?: boolean; fullName?: string },
  ) =>
    apiFetch<{ user: UserDto }>(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteUser: (userId: number) =>
    apiFetch<{ ok: boolean }>(`/api/admin/users/${userId}`, { method: 'DELETE' }),
  setPasswordPolicy: (userId: number, canChangePassword: boolean) =>
    apiFetch<{ user: UserDto }>(`/api/users/${userId}/password-policy`, {
      method: 'PATCH',
      body: JSON.stringify({ canChangePassword }),
    }),
  setStartChartsLock: (userId: number, startChartsLocked: boolean) =>
    apiFetch<{ user: UserDto }>(`/api/users/${userId}/start-charts-lock`, {
      method: 'PATCH',
      body: JSON.stringify({ startChartsLocked }),
    }),
  setFullNameLock: (userId: number, fullNameLocked: boolean) =>
    apiFetch<{ user: UserDto }>(`/api/users/${userId}/full-name-lock`, {
      method: 'PATCH',
      body: JSON.stringify({ fullNameLocked }),
    }),
  setLockoutExempt: (userId: number, lockoutExempt: boolean) =>
    apiFetch<{ user: UserDto }>(`/api/users/${userId}/lockout-exempt`, {
      method: 'PATCH',
      body: JSON.stringify({ lockoutExempt }),
    }),
  unblockUser: (userId: number) =>
    apiFetch<{ user: UserDto }>(`/api/users/${userId}/unblock`, {
      method: 'POST',
    }),
  syncHosts: () => apiFetch<TaskTriggerResponseDto>('/api/system/sync', { method: 'POST' }),
  discoverAll: () => apiFetch<TaskTriggerResponseDto>('/api/system/discover', { method: 'POST' }),
  systemHealth: () => apiFetch<SystemHealthDto>('/api/system/health'),
  systemEvents: (limit: number = 100) =>
    apiFetch<{ events: SystemEventDto[] }>(`/api/system/events?limit=${limit}`),
  clearSystemEvents: () =>
    apiFetch<{ ok: boolean; deleted: number }>('/api/system/events', { method: 'DELETE' }),
};

export const settingsApi = {
  getIgnoredInterfaces: () => apiFetch<{ patterns: string[] }>('/api/settings/ignored-interfaces'),
  saveIgnoredInterfaces: (patterns: string[]) =>
    apiFetch<{ patterns: string[] }>('/api/settings/ignored-interfaces', {
      method: 'PUT',
      body: JSON.stringify({ patterns }),
    }),
  getAutoRediscovery: () =>
    apiFetch<{ interval: string; intervalSec: number }>('/api/settings/auto-rediscovery'),
  saveAutoRediscovery: (interval: string) =>
    apiFetch<{ interval: string; intervalSec: number }>('/api/settings/auto-rediscovery', {
      method: 'PUT',
      body: JSON.stringify({ interval }),
    }),
  getStaleRetention: () => apiFetch<{ days: number }>('/api/settings/stale-retention'),
  saveStaleRetention: (days: number) =>
    apiFetch<{ days: number }>('/api/settings/stale-retention', {
      method: 'PUT',
      body: JSON.stringify({ days }),
    }),
  getRuntimeTuning: () =>
    apiFetch<{ settings: RuntimeTuningSettingsDto }>('/api/settings/runtime-tuning'),
  saveRuntimeTuning: (settings: Partial<RuntimeTuningSettingsDto>) =>
    apiFetch<{ settings: RuntimeTuningSettingsDto }>('/api/settings/runtime-tuning', {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  getSecurity: () =>
    apiFetch<{ settings: SecuritySettingsDto; blockedIps: BlockedIpDto[] }>(
      '/api/settings/security',
    ),
  saveSecurity: (settings: SecuritySettingsDto) =>
    apiFetch<{ settings: SecuritySettingsDto; blockedIps: BlockedIpDto[]; unbannedCount: number }>(
      '/api/settings/security',
      {
        method: 'PUT',
        body: JSON.stringify(settings),
      },
    ),
  unbanIp: (ip: string) =>
    apiFetch<{ ok: boolean; blockedIps: BlockedIpDto[] }>(
      `/api/settings/security/blocked-ips/${encodeURIComponent(ip)}`,
      { method: 'DELETE' },
    ),
  whitelistIp: (entry: string) =>
    apiFetch<{ settings: SecuritySettingsDto; blockedIps: BlockedIpDto[]; unbannedCount: number }>(
      '/api/settings/security/whitelist-ip',
      {
        method: 'POST',
        body: JSON.stringify({ entry }),
      },
    ),
  blacklistIp: (entry: string) =>
    apiFetch<{ settings: SecuritySettingsDto; blockedIps: BlockedIpDto[] }>(
      '/api/settings/security/blacklist-ip',
      {
        method: 'POST',
        body: JSON.stringify({ entry }),
      },
    ),
  getNotifications: () =>
    apiFetch<{ settings: NotificationSettingsDto }>('/api/settings/notifications'),
  saveNotifications: (payload: NotificationSettingsUpdateDto) =>
    apiFetch<{ settings: NotificationSettingsDto }>('/api/settings/notifications', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  testTelegram: (payload?: Partial<NotificationSettingsUpdateDto>) =>
    apiFetch<{ ok: boolean }>('/api/settings/notifications/test-telegram', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),
  testEmail: (payload?: Partial<NotificationSettingsUpdateDto>) =>
    apiFetch<{ ok: boolean }>('/api/settings/notifications/test-email', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    }),
};

export const backupsApi = {
  list: () => apiFetch<BackupsListResponseDto>('/api/admin/backups'),
  saveConfig: (config: BackupConfigDto) =>
    apiFetch<{ config: BackupConfigDto }>('/api/admin/backups/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  backupNow: () =>
    apiFetch<BackupFileDto>('/api/admin/backups/now', {
      method: 'POST',
    }),
  downloadUrl: (filename: string) => `/api/admin/backups/${encodeURIComponent(filename)}`,
  deleteBackup: (filename: string) =>
    apiFetch<{ ok: boolean }>(`/api/admin/backups/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
    }),
  restoreFromBackup: (filename: string) =>
    apiFetch<{ ok: boolean; preRestoreFilename: string }>(
      `/api/admin/backups/restore/${encodeURIComponent(filename)}`,
      { method: 'POST' },
    ),
  restoreFromUpload: (file: File, onProgress?: (percent: number) => void) =>
    new Promise<{ ok: boolean; preRestoreFilename: string }>((resolve, reject) => {
      const form = new FormData();
      form.append('file', file);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/admin/backups/restore/upload');
      xhr.withCredentials = true;
      xhr.timeout = 0;

      if (onProgress) {
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable && event.total > 0) {
            const pct = Math.min(100, Math.max(0, Math.round((event.loaded / event.total) * 100)));
            onProgress(pct);
          }
        };
      }

      xhr.onload = () => {
        let parsed: Record<string, unknown> | undefined;
        try {
          parsed = JSON.parse(xhr.responseText) as Record<string, unknown>;
        } catch {
          parsed = undefined;
        }

        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(parsed as { ok: boolean; preRestoreFilename: string });
          return;
        }

        const message =
          typeof parsed?.error === 'string' && parsed.error
            ? parsed.error
            : `HTTP ${xhr.status}`;
        reject(new ApiError(xhr.status, message, parsed));
      };

      xhr.onerror = () => {
        reject(new Error('Network error while uploading backup file'));
      };

      xhr.onabort = () => {
        reject(new Error('Backup upload aborted'));
      };

      xhr.send(form);
    }),
};

export const systemApi = {
  getBranding: () => apiFetch<BrandingDto>('/api/branding'),
  getChangelog: (lang?: LanguageCode) =>
    apiFetch<ChangelogResponseDto>(
      lang ? `/api/changelog?lang=${encodeURIComponent(lang)}` : '/api/changelog',
    ),
};
