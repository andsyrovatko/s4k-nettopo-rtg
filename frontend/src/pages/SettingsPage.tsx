import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Ban,
  Bell,
  Database,
  Download,
  Loader2,
  Plus,
  RotateCcw,
  Send,
  Shield,
  ShieldCheck,
  Trash2,
  Unlock,
  Upload,
} from 'lucide-react';
import {
  DISK_IO_PROFILE_PRESETS,
  resolveDiskIoProfile,
  validatePasswordPolicy,
  type BackupConfigDto,
  type BackupFileDto,
  type BlockedIpDto,
  type DiskIoProfile,
  type LanguageCode,
  type NotificationSettingsDto,
  type RuntimeTuningSettingsDto,
  type SecuritySettingsDto,
  type ThemeMode,
} from '@nettopo-rtg/shared';
import { authApi, backupsApi, settingsApi } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { FULL_LANGUAGE_LABELS, useI18n } from '../i18n/I18nContext';
import { useTheme } from '../theme/ThemeContext';
import { formatBytes, formatDateTimeLocal } from '../utils/format';
import { PasswordInput } from '../components/Common/PasswordInput';
import { PasswordChecklist } from '../components/Common/PasswordChecklist';

function formatElapsedTimer(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = String(Math.floor(safe / 60)).padStart(2, '0');
  const secs = String(safe % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export function SettingsPage() {
  const { user, updatePreferences, updateProfile } = useAuth();
  const { demoMode } = useBranding();
  const isDemoMode = Boolean(demoMode);
  const { language, enabledLanguages, t } = useI18n();
  const { theme } = useTheme();

  const isAdminOrSuper = user?.role === 'admin' || user?.role === 'superadmin';
  const isSuperadmin = user?.role === 'superadmin';

  const [prefMsg, setPrefMsg] = useState<string | null>(null);
  const [fullNameDraft, setFullNameDraft] = useState(user?.fullName ?? '');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileMsg, setProfileMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [pwMsg, setPwMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingPw, setSavingPw] = useState(false);

  const [patterns, setPatterns] = useState<string[]>([]);
  const [newPattern, setNewPattern] = useState('');
  const [regexMsg, setRegexMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingRegex, setSavingRegex] = useState(false);

  const [runtimeTuning, setRuntimeTuning] = useState<RuntimeTuningSettingsDto>({
    diskIoProfile: 'balanced_sata',
    rollupChunkSize: 1500,
    rollupChunkPauseMs: 50,
    metricsFlushIntervalMinutes: 10,
    sqliteCacheSizeMb: 64,
    autoRediscoveryIntervalHours: 12,
    autoRediscoveryConcurrency: 2,
    snmpBackoffThreshold: 3,
    snmpBackoffMinutes: 5,
  });
  const [runtimeTuningMsg, setRuntimeTuningMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingRuntimeTuning, setSavingRuntimeTuning] = useState(false);

  const [staleRetentionDays, setStaleRetentionDays] = useState(30);
  const [staleRetentionMsg, setStaleRetentionMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingStaleRetention, setSavingStaleRetention] = useState(false);

  // Fail2Ban Security state (Superadmin-only)
  const [secSettings, setSecSettings] = useState<SecuritySettingsDto>({
    maxLoginAttempts: 5,
    lockoutDurationMinutes: 60,
    attemptResetMinutes: 15,
    alertAfterAttempt: 3,
    userLockoutEnabled: true,
    ipWhitelist: [],
    ipBlacklist: [],
  });
  const [newWhitelistEntry, setNewWhitelistEntry] = useState('');
  const [newBlacklistEntry, setNewBlacklistEntry] = useState('');
  const [blockedIps, setBlockedIps] = useState<BlockedIpDto[]>([]);
  const [secMsg, setSecMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingSec, setSavingSec] = useState(false);

  // Notification state (Superadmin-only)
  const [notifMeta, setNotifMeta] = useState<NotificationSettingsDto>({
    telegramEnabled: false,
    hasTelegramBotToken: false,
    telegramChatId: '',
    smtpEnabled: false,
    smtpHost: '',
    smtpPort: 587,
    smtpUser: '',
    hasSmtpPass: false,
    smtpSecure: false,
    smtpFrom: '',
    smtpTo: '',
  });
  const [telegramBotToken, setTelegramBotToken] = useState('');
  const [smtpPass, setSmtpPass] = useState('');
  const [notifMsg, setNotifMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingNotif, setSavingNotif] = useState(false);
  const [testingTg, setTestingTg] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);

  // Database Backups & Restore state (Superadmin-only)
  const [backupConfig, setBackupConfig] = useState<BackupConfigDto>({
    enabled: true,
    intervalHours: 24,
    retentionCount: 7,
  });
  const [backupsList, setBackupsList] = useState<BackupFileDto[]>([]);
  const [backupMaxUploadMb, setBackupMaxUploadMb] = useState<number>(4096);
  const [backupMsg, setBackupMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [savingBackupConfig, setSavingBackupConfig] = useState(false);
  const [backupAction, setBackupAction] = useState<'now' | 'download' | null>(null);
  const [backupElapsedSec, setBackupElapsedSec] = useState(0);
  const [restoringDb, setRestoringDb] = useState(false);
  const [restoreMode, setRestoreMode] = useState<'upload' | 'stored' | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [restoreElapsedSec, setRestoreElapsedSec] = useState(0);
  const [restoreFile, setRestoreFile] = useState<File | null>(null);
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  const runningBackup = backupAction !== null;

  const loadSecurity = useCallback(async () => {
    const res = await settingsApi.getSecurity();
    setSecSettings(res.settings);
    setBlockedIps(res.blockedIps);
  }, []);

  const loadBackups = useCallback(async () => {
    const res = await backupsApi.list();
    setBackupConfig(res.config);
    setBackupsList(res.backups);
    if (typeof res.maxUploadMb === 'number' && Number.isFinite(res.maxUploadMb) && res.maxUploadMb >= 0) {
      setBackupMaxUploadMb(res.maxUploadMb);
    }
  }, []);

  useEffect(() => {
    if (!isAdminOrSuper) return;
    void settingsApi.getIgnoredInterfaces().then((res) => {
      setPatterns(res.patterns);
    });
    void settingsApi.getRuntimeTuning().then((res) => {
      setRuntimeTuning(res.settings);
    });
    void settingsApi.getStaleRetention().then((res) => {
      setStaleRetentionDays(res.days);
    });
  }, [isAdminOrSuper]);

  useEffect(() => {
    if (!isSuperadmin) return;
    void loadSecurity();
    void loadBackups();
    void settingsApi.getNotifications().then((res) => {
      setNotifMeta(res.settings);
    });
  }, [isSuperadmin, loadSecurity, loadBackups]);

  useEffect(() => {
    setFullNameDraft(user?.fullName ?? '');
  }, [user?.fullName]);

  useEffect(() => {
    if (!backupAction) {
      setBackupElapsedSec(0);
      return;
    }
    const timer = window.setInterval(() => {
      setBackupElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [backupAction]);

  useEffect(() => {
    if (!restoringDb) {
      setRestoreElapsedSec(0);
      return;
    }
    const timer = window.setInterval(() => {
      setRestoreElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [restoringDb]);

  const isRootUser = Boolean(user?.isRoot);
  const canSelfChangePassword = !isDemoMode && user?.canChangePassword !== false;
  const isFullNameLocked = isDemoMode || Boolean(user?.fullNameLocked);
  const policy = validatePasswordPolicy(newPassword);
  const canSubmitPassword =
    canSelfChangePassword &&
    currentPassword.length > 0 &&
    (isRootUser ? newPassword.length > 0 : policy.valid) &&
    newPassword === confirmPassword;

  const handlePrefChange = async (prefs: { theme?: ThemeMode; language?: LanguageCode }) => {
    await updatePreferences(prefs);
    setPrefMsg(t('settings.preferencesSaved'));
    window.setTimeout(() => setPrefMsg(null), 2500);
  };

  const handleProfileSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isFullNameLocked) return;
    setProfileMsg(null);
    setSavingProfile(true);
    try {
      await updateProfile(fullNameDraft.trim());
      setProfileMsg({ ok: true, text: t('profile.saved') });
      window.setTimeout(() => setProfileMsg(null), 2500);
    } catch (err) {
      setProfileMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setSavingProfile(false);
    }
  };

  const handlePasswordSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSubmitPassword) {
      return;
    }
    setPwMsg(null);
    setSavingPw(true);
    try {
      await authApi.changePassword(currentPassword, newPassword, confirmPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPwMsg({ ok: true, text: t('settings.passwordUpdated') });
    } catch (err) {
      setPwMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setSavingPw(false);
    }
  };

  const handleAddPattern = () => {
    const trimmed = newPattern.trim();
    if (!trimmed) return;
    try {
      new RegExp(trimmed);
    } catch (err) {
      setRegexMsg({
        ok: false,
        text: err instanceof Error ? err.message : t('settings.ignoredInterfaces.invalidRegex'),
      });
      return;
    }
    setRegexMsg(null);
    if (!patterns.includes(trimmed)) {
      setPatterns((prev) => [...prev, trimmed]);
    }
    setNewPattern('');
  };

  const handleRemovePattern = (pattern: string) => {
    setPatterns((prev) => prev.filter((p) => p !== pattern));
  };

  const handleSavePatterns = async () => {
    setRegexMsg(null);
    setSavingRegex(true);
    try {
      const res = await settingsApi.saveIgnoredInterfaces(patterns);
      setPatterns(res.patterns);
      setRegexMsg({ ok: true, text: t('settings.ignoredInterfaces.saved') });
    } catch (err) {
      setRegexMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setSavingRegex(false);
    }
  };

  const handleDiskIoProfileChange = (profile: DiskIoProfile) => {
    if (profile === 'custom') {
      setRuntimeTuning((prev) => ({ ...prev, diskIoProfile: 'custom' }));
      return;
    }
    const preset = DISK_IO_PROFILE_PRESETS[profile];
    setRuntimeTuning((prev) => ({
      ...prev,
      diskIoProfile: profile,
      rollupChunkSize: preset.rollupChunkSize,
      rollupChunkPauseMs: preset.rollupChunkPauseMs,
      metricsFlushIntervalMinutes: preset.metricsFlushIntervalMinutes,
    }));
  };

  const handleRollupTuningFieldChange = (
    field: 'rollupChunkSize' | 'rollupChunkPauseMs' | 'metricsFlushIntervalMinutes',
    value: number,
  ) => {
    setRuntimeTuning((prev) => {
      const nextChunkSize = field === 'rollupChunkSize' ? value : prev.rollupChunkSize;
      const nextChunkPause = field === 'rollupChunkPauseMs' ? value : prev.rollupChunkPauseMs;
      const nextFlushMinutes =
        field === 'metricsFlushIntervalMinutes' ? value : prev.metricsFlushIntervalMinutes;
      return {
        ...prev,
        [field]: value,
        diskIoProfile: resolveDiskIoProfile(nextChunkSize, nextChunkPause, nextFlushMinutes),
      };
    });
  };

  const handleSaveRuntimeTuning = async (e: FormEvent) => {
    e.preventDefault();
    if (isDemoMode) return;
    setRuntimeTuningMsg(null);
    setSavingRuntimeTuning(true);
    try {
      const res = await settingsApi.saveRuntimeTuning(runtimeTuning);
      setRuntimeTuning(res.settings);
      setRuntimeTuningMsg({ ok: true, text: t('settings.runtimeTuning.saved') });
    } catch (err) {
      setRuntimeTuningMsg({
        ok: false,
        text: err instanceof Error ? err.message : t('common.error'),
      });
    } finally {
      setSavingRuntimeTuning(false);
    }
  };

  const handleAddWhitelist = () => {
    const trimmed = newWhitelistEntry.trim();
    if (!trimmed) return;
    if (!secSettings.ipWhitelist.includes(trimmed)) {
      setSecSettings((prev) => ({
        ...prev,
        ipWhitelist: [...prev.ipWhitelist, trimmed],
      }));
    }
    setNewWhitelistEntry('');
    setSecMsg(null);
  };

  const handleRemoveWhitelist = (entry: string) => {
    setSecSettings((prev) => ({
      ...prev,
      ipWhitelist: prev.ipWhitelist.filter((item) => item !== entry),
    }));
  };

  const handleAddBlacklist = () => {
    const trimmed = newBlacklistEntry.trim();
    if (!trimmed) return;
    if (!secSettings.ipBlacklist.includes(trimmed)) {
      setSecSettings((prev) => ({
        ...prev,
        ipBlacklist: [...prev.ipBlacklist, trimmed],
      }));
    }
    setNewBlacklistEntry('');
    setSecMsg(null);
  };

  const handleRemoveBlacklist = (entry: string) => {
    setSecSettings((prev) => ({
      ...prev,
      ipBlacklist: prev.ipBlacklist.filter((item) => item !== entry),
    }));
  };

  const handleSaveStaleRetention = async (e: FormEvent) => {
    e.preventDefault();
    setStaleRetentionMsg(null);
    setSavingStaleRetention(true);
    try {
      const res = await settingsApi.saveStaleRetention(staleRetentionDays);
      setStaleRetentionDays(res.days);
      setStaleRetentionMsg({ ok: true, text: t('settings.staleRetention.saved') });
    } catch (err) {
      setStaleRetentionMsg({
        ok: false,
        text: err instanceof Error ? err.message : t('common.error'),
      });
    } finally {
      setSavingStaleRetention(false);
    }
  };

  const handleSaveSecurity = async (e: FormEvent) => {
    e.preventDefault();
    if (isDemoMode) return;
    setSecMsg(null);
    setSavingSec(true);
    try {
      const res = await settingsApi.saveSecurity(secSettings);
      setSecSettings(res.settings);
      setBlockedIps(res.blockedIps);
      setSecMsg({ ok: true, text: t('settings.security.saved') });
    } catch (err) {
      setSecMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setSavingSec(false);
    }
  };

  const handleUnbanIp = async (ip: string) => {
    if (isDemoMode) return;
    setSecMsg(null);
    try {
      const res = await settingsApi.unbanIp(ip);
      setBlockedIps(res.blockedIps);
    } catch (err) {
      setSecMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    }
  };

  const handleWhitelistBlockedIp = async (ip: string) => {
    if (isDemoMode) return;
    setSecMsg(null);
    try {
      const res = await settingsApi.whitelistIp(ip);
      setSecSettings(res.settings);
      setBlockedIps(res.blockedIps);
      setSecMsg({ ok: true, text: t('settings.security.whitelistedAndUnbanned', { ip }) });
    } catch (err) {
      setSecMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    }
  };

  const handleBlacklistBlockedIp = async (ip: string) => {
    if (isDemoMode) return;
    setSecMsg(null);
    try {
      const res = await settingsApi.blacklistIp(ip);
      setSecSettings(res.settings);
      setBlockedIps(res.blockedIps);
      setSecMsg({ ok: true, text: t('settings.security.movedToBlacklistSuccess', { ip }) });
    } catch (err) {
      setSecMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    }
  };

  const buildNotificationPayload = () => ({
    telegramEnabled: notifMeta.telegramEnabled,
    telegramBotToken: telegramBotToken.trim() || undefined,
    telegramChatId: notifMeta.telegramChatId.trim(),
    smtpEnabled: notifMeta.smtpEnabled,
    smtpHost: notifMeta.smtpHost.trim(),
    smtpPort: notifMeta.smtpPort,
    smtpUser: notifMeta.smtpUser.trim(),
    smtpPass: smtpPass || undefined,
    smtpSecure: notifMeta.smtpSecure,
    smtpFrom: notifMeta.smtpFrom.trim(),
    smtpTo: notifMeta.smtpTo.trim(),
  });

  const handleSaveNotifications = async (e: FormEvent) => {
    e.preventDefault();
    if (isDemoMode) return;
    setNotifMsg(null);
    setSavingNotif(true);
    try {
      const res = await settingsApi.saveNotifications(buildNotificationPayload());
      setNotifMeta(res.settings);
      setTelegramBotToken('');
      setSmtpPass('');
      setNotifMsg({
        ok: true,
        text: t('settings.notifications.saved'),
      });
    } catch (err) {
      setNotifMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setSavingNotif(false);
    }
  };

  const handleTestTelegram = async () => {
    if (isDemoMode) return;
    setNotifMsg(null);
    setTestingTg(true);
    try {
      await settingsApi.testTelegram(buildNotificationPayload());
      setNotifMsg({ ok: true, text: t('settings.notifications.testTelegramSuccess') });
    } catch (err) {
      setNotifMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setTestingTg(false);
    }
  };

  const handleTestEmail = async () => {
    if (isDemoMode) return;
    setNotifMsg(null);
    setTestingEmail(true);
    try {
      await settingsApi.testEmail(buildNotificationPayload());
      setNotifMsg({ ok: true, text: t('settings.notifications.testEmailSuccess') });
    } catch (err) {
      setNotifMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setTestingEmail(false);
    }
  };

  const handleSaveBackupConfig = async (e: FormEvent) => {
    e.preventDefault();
    if (isDemoMode) return;
    setBackupMsg(null);
    setSavingBackupConfig(true);
    try {
      const res = await backupsApi.saveConfig(backupConfig);
      setBackupConfig(res.config);
      setBackupMsg({ ok: true, text: t('settings.backups.configSaved') });
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setSavingBackupConfig(false);
    }
  };

  const triggerBackupDownload = (filename: string) => {
    const link = document.createElement('a');
    link.href = backupsApi.downloadUrl(filename);
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const handleCreateBackup = async (downloadAfter: boolean) => {
    if (isDemoMode || backupAction !== null) return;
    setBackupMsg(null);
    setBackupElapsedSec(0);
    setBackupAction(downloadAfter ? 'download' : 'now');
    try {
      const created = await backupsApi.backupNow();
      await loadBackups();
      setBackupMsg({
        ok: true,
        text: downloadAfter
          ? t('settings.backups.backupCreatedDownloadStarting', { filename: created.filename })
          : t('settings.backups.backupCreated', { filename: created.filename }),
      });
      if (downloadAfter) {
        triggerBackupDownload(created.filename);
      }
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    } finally {
      setBackupAction(null);
    }
  };

  const handleDeleteBackup = async (filename: string) => {
    if (isDemoMode) return;
    if (!window.confirm(t('settings.backups.confirmDelete', { filename }))) {
      return;
    }
    setBackupMsg(null);
    try {
      await backupsApi.deleteBackup(filename);
      await loadBackups();
      setBackupMsg({
        ok: true,
        text: t('settings.backups.deletedSuccess', { filename }),
      });
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
    }
  };

  const handleRestoreFromBackup = async (filename: string) => {
    if (isDemoMode || restoringDb) return;
    if (!window.confirm(t('settings.backups.confirmRestore', { name: filename }))) {
      return;
    }
    setBackupMsg(null);
    setRestoreMode('stored');
    setUploadPercent(null);
    setRestoreElapsedSec(0);
    setRestoringDb(true);
    try {
      const res = await backupsApi.restoreFromBackup(filename);
      setBackupMsg({
        ok: true,
        text: t('settings.backups.restoredSuccess', { preRestore: res.preRestoreFilename }),
      });
      window.setTimeout(() => window.location.reload(), 800);
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
      setRestoringDb(false);
      setRestoreMode(null);
    }
  };

  const handleRestoreFromUpload = async () => {
    if (isDemoMode || !restoreFile || restoringDb) return;
    if (backupMaxUploadMb > 0 && restoreFile.size > backupMaxUploadMb * 1024 * 1024) {
      setBackupMsg({
        ok: false,
        text: t('settings.backups.fileTooLarge', { maxMb: backupMaxUploadMb }),
      });
      return;
    }
    if (!window.confirm(t('settings.backups.confirmRestore', { name: restoreFile.name }))) {
      return;
    }
    setBackupMsg(null);
    setRestoreMode('upload');
    setUploadPercent(0);
    setRestoreElapsedSec(0);
    setRestoringDb(true);
    try {
      const res = await backupsApi.restoreFromUpload(restoreFile, (pct) => {
        setUploadPercent(pct);
      });
      setRestoreFile(null);
      if (restoreInputRef.current) {
        restoreInputRef.current.value = '';
      }
      setBackupMsg({
        ok: true,
        text: t('settings.backups.restoredSuccess', { preRestore: res.preRestoreFilename }),
      });
      window.setTimeout(() => window.location.reload(), 800);
    } catch (err) {
      setBackupMsg({ ok: false, text: err instanceof Error ? err.message : t('common.error') });
      setRestoringDb(false);
      setRestoreMode(null);
      setUploadPercent(null);
    }
  };

  return (
    <div className="p-6 max-w-3xl mx-auto space-y-6">
      <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
        {t('settings.title')}
      </h1>

      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
          {t('settings.preferencesTitle')}
        </h2>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
              {t('settings.themeLabel')}
            </label>
            <select
              value={theme}
              onChange={(e) => void handlePrefChange({ theme: e.target.value as ThemeMode })}
              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm"
            >
              <option value="system">{t('nav.theme.system')}</option>
              <option value="light">{t('nav.theme.light')}</option>
              <option value="dark">{t('nav.theme.dark')}</option>
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
              {t('settings.languageLabel')}
            </label>
            <select
              value={language}
              disabled={enabledLanguages.length <= 1}
              onChange={(e) => void handlePrefChange({ language: e.target.value as LanguageCode })}
              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm disabled:opacity-70"
            >
              {enabledLanguages.map((code) => (
                <option key={code} value={code}>
                  {FULL_LANGUAGE_LABELS[code]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {prefMsg && <p className="text-xs text-emerald-600 dark:text-emerald-400">{prefMsg}</p>}
      </section>

      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
          {t('profile.title')}
        </h2>

        {isFullNameLocked && (
          <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-md px-3 py-2">
            {isDemoMode ? t('demo.profileDisabledNotice') : t('profile.lockedNotice')}
          </p>
        )}

        <form onSubmit={(e) => void handleProfileSubmit(e)} className="space-y-3 max-w-sm">
          <div>
            <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
              {t('adminUsers.fullName')}
            </label>
            <input
              type="text"
              maxLength={120}
              disabled={isFullNameLocked}
              value={fullNameDraft}
              onChange={(e) => setFullNameDraft(e.target.value)}
              placeholder={t('adminUsers.fullNamePlaceholder')}
              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500 disabled:opacity-60"
            />
          </div>

          {profileMsg && (
            <p
              className={`text-xs ${
                profileMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
              }`}
            >
              {profileMsg.text}
            </p>
          )}

          <button
            type="submit"
            disabled={isFullNameLocked || savingProfile}
            title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
            className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {t('host.save')}
          </button>
        </form>
      </section>

      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
        <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
          {t('settings.passwordTitle')}
        </h2>

        {!canSelfChangePassword ? (
          <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-md px-3 py-2">
            {isDemoMode ? t('demo.passwordDisabledNotice') : t('settings.passwordChangeLocked')}
          </p>
        ) : (
          <form onSubmit={(e) => void handlePasswordSubmit(e)} className="space-y-3 max-w-sm">
            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                {t('settings.currentPassword')}
              </label>
              <PasswordInput
                required
                value={currentPassword}
                onChange={setCurrentPassword}
                autoComplete="current-password"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                {t('settings.newPassword')}
              </label>
              <PasswordInput
                required
                value={newPassword}
                onChange={setNewPassword}
                autoComplete="new-password"
              />
            </div>

            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                {t('settings.confirmPassword')}
              </label>
              <PasswordInput
                required
                value={confirmPassword}
                onChange={setConfirmPassword}
                autoComplete="new-password"
              />
            </div>

            {!isRootUser && (newPassword.length > 0 || confirmPassword.length > 0) && (
              <PasswordChecklist password={newPassword} confirmPassword={confirmPassword} />
            )}

            {pwMsg && (
              <p
                className={`text-xs ${
                  pwMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                }`}
              >
                {pwMsg.text}
              </p>
            )}

            <button
              type="submit"
              disabled={savingPw || !canSubmitPassword}
              className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {t('settings.updatePassword')}
            </button>
          </form>
        )}
      </section>

      {isAdminOrSuper && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              {t('settings.ignoredInterfaces.title')}
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t('settings.ignoredInterfaces.description')}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={newPattern}
              onChange={(e) => setNewPattern(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  handleAddPattern();
                }
              }}
              placeholder={t('settings.ignoredInterfaces.placeholder')}
              className="flex-1 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
            />
            <button
              type="button"
              onClick={handleAddPattern}
              className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t('settings.ignoredInterfaces.add')}</span>
            </button>
          </div>

          <ul className="space-y-1.5">
            {patterns.map((pattern) => (
              <li
                key={pattern}
                className="flex items-center justify-between gap-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
              >
                <code className="text-xs font-mono text-slate-800 dark:text-slate-200">
                  {pattern}
                </code>
                <button
                  type="button"
                  onClick={() => handleRemovePattern(pattern)}
                  className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </li>
            ))}
          </ul>

          <div className="rounded-md bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-3 text-[11px] text-slate-600 dark:text-slate-400 space-y-1">
            <div className="font-semibold text-slate-700 dark:text-slate-300">
              {t('settings.ignoredInterfaces.helperTitle')}
            </div>
            <div className="font-mono">
              ^System · ^802\.1 · ^Null0$ · ^Loopback · ^StackPort · ^lo$
            </div>
          </div>

          {regexMsg && (
            <p
              className={`text-xs ${
                regexMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
              }`}
            >
              {regexMsg.text}
            </p>
          )}

          <button
            type="button"
            disabled={savingRegex}
            onClick={() => void handleSavePatterns()}
            className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            {t('host.save')}
          </button>
        </section>
      )}

      {isAdminOrSuper && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              {t('settings.runtimeTuning.title')}
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t('settings.runtimeTuning.description')}
            </p>
          </div>

          {isDemoMode && (
            <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-md px-3 py-2">
              {t('demo.runtimeTuningDisabledNotice')}
            </p>
          )}

          <form onSubmit={(e) => void handleSaveRuntimeTuning(e)} className="space-y-4">
            <fieldset
              disabled={isDemoMode}
              title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
              className="space-y-4 disabled:opacity-65"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.diskIoProfile')}
                  </label>
                  <select
                    value={runtimeTuning.diskIoProfile}
                    onChange={(e) => handleDiskIoProfileChange(e.target.value as DiskIoProfile)}
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs"
                  >
                    <option value="balanced_sata">
                      {t('settings.runtimeTuning.profileBalancedSata')}
                    </option>
                    <option value="fast_nvme">
                      {t('settings.runtimeTuning.profileFastNvme')}
                    </option>
                    <option value="low_io">
                      {t('settings.runtimeTuning.profileLowIo')}
                    </option>
                    <option value="custom">
                      {t('settings.runtimeTuning.profileCustom')}
                    </option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.sqliteCacheSizeMb')}
                  </label>
                  <input
                    type="number"
                    min={16}
                    max={512}
                    required
                    value={runtimeTuning.sqliteCacheSizeMb}
                    onChange={(e) =>
                      setRuntimeTuning((prev) => ({
                        ...prev,
                        sqliteCacheSizeMb: Number.parseInt(e.target.value, 10) || 16,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.rollupChunkSize')}
                  </label>
                  <input
                    type="number"
                    min={100}
                    max={10000}
                    required
                    value={runtimeTuning.rollupChunkSize}
                    onChange={(e) =>
                      handleRollupTuningFieldChange(
                        'rollupChunkSize',
                        Number.parseInt(e.target.value, 10) || 100,
                      )
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.rollupChunkPauseMs')}
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={2000}
                    required
                    value={runtimeTuning.rollupChunkPauseMs}
                    onChange={(e) =>
                      handleRollupTuningFieldChange(
                        'rollupChunkPauseMs',
                        Number.parseInt(e.target.value, 10) || 0,
                      )
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.metricsFlushIntervalMinutes')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={15}
                    required
                    value={runtimeTuning.metricsFlushIntervalMinutes}
                    onChange={(e) =>
                      handleRollupTuningFieldChange(
                        'metricsFlushIntervalMinutes',
                        Number.parseInt(e.target.value, 10) || 10,
                      )
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.autoRediscoveryIntervalHours')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={336}
                    required
                    value={runtimeTuning.autoRediscoveryIntervalHours}
                    onChange={(e) =>
                      setRuntimeTuning((prev) => ({
                        ...prev,
                        autoRediscoveryIntervalHours: Number.parseInt(e.target.value, 10) || 1,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.autoRediscoveryConcurrency')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    required
                    value={runtimeTuning.autoRediscoveryConcurrency}
                    onChange={(e) =>
                      setRuntimeTuning((prev) => ({
                        ...prev,
                        autoRediscoveryConcurrency: Number.parseInt(e.target.value, 10) || 1,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.snmpBackoffThreshold')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    required
                    value={runtimeTuning.snmpBackoffThreshold}
                    onChange={(e) =>
                      setRuntimeTuning((prev) => ({
                        ...prev,
                        snmpBackoffThreshold: Number.parseInt(e.target.value, 10) || 1,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.runtimeTuning.snmpBackoffMinutes')}
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={120}
                    required
                    value={runtimeTuning.snmpBackoffMinutes}
                    onChange={(e) =>
                      setRuntimeTuning((prev) => ({
                        ...prev,
                        snmpBackoffMinutes: Number.parseInt(e.target.value, 10) || 0,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
              </div>

              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {t('settings.runtimeTuning.hint')}
              </p>

              {runtimeTuningMsg && (
                <p
                  className={`text-xs ${
                    runtimeTuningMsg.ok
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-red-600 dark:text-red-400'
                  }`}
                >
                  {runtimeTuningMsg.text}
                </p>
              )}

              <button
                type="submit"
                disabled={isDemoMode || savingRuntimeTuning}
                title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {t('host.save')}
              </button>
            </fieldset>
          </form>
        </section>
      )}

      {isAdminOrSuper && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              {t('settings.staleRetention.title')}
            </h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {t('settings.staleRetention.description')}
            </p>
          </div>

          <form onSubmit={(e) => void handleSaveStaleRetention(e)} className="space-y-3 max-w-sm">
            <div>
              <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                {t('settings.staleRetention.label')}
              </label>
              <input
                type="number"
                min={1}
                max={3650}
                required
                value={staleRetentionDays}
                onChange={(e) =>
                  setStaleRetentionDays(Number.parseInt(e.target.value, 10) || 1)
                }
                className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
              />
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                {t('settings.staleRetention.hint')}
              </p>
            </div>

            {staleRetentionMsg && (
              <p
                className={`text-xs ${
                  staleRetentionMsg.ok
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {staleRetentionMsg.text}
              </p>
            )}

            <button
              type="submit"
              disabled={savingStaleRetention}
              className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {t('host.save')}
            </button>
          </form>
        </section>
      )}

      {isSuperadmin && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
          <div className="flex items-start gap-2.5">
            <Shield className="w-4 h-4 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                {t('settings.security.title')}
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t('settings.security.description')}
              </p>
            </div>
          </div>

          {isDemoMode && (
            <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-md px-3 py-2">
              {t('demo.securityDisabledNotice')}
            </p>
          )}

          <form onSubmit={(e) => void handleSaveSecurity(e)} className="space-y-4">
            <fieldset disabled={isDemoMode} title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined} className="space-y-4 disabled:opacity-65">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  {t('settings.security.maxLoginAttempts')}
                </label>
                <input
                  type="number"
                  min={1}
                  max={50}
                  required
                  value={secSettings.maxLoginAttempts}
                  onChange={(e) =>
                    setSecSettings((prev) => ({
                      ...prev,
                      maxLoginAttempts: Number.parseInt(e.target.value, 10) || 1,
                    }))
                  }
                  className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  {t('settings.security.lockoutDurationMinutes')}
                </label>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  required
                  value={secSettings.lockoutDurationMinutes}
                  onChange={(e) =>
                    setSecSettings((prev) => ({
                      ...prev,
                      lockoutDurationMinutes: Number.parseInt(e.target.value, 10) || 1,
                    }))
                  }
                  className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  {t('settings.security.attemptResetMinutes')}
                </label>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  required
                  value={secSettings.attemptResetMinutes}
                  onChange={(e) =>
                    setSecSettings((prev) => ({
                      ...prev,
                      attemptResetMinutes: Number.parseInt(e.target.value, 10) || 1,
                    }))
                  }
                  className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                  {t('settings.security.alertAfterAttempt')}
                </label>
                <input
                  type="number"
                  min={1}
                  max={50}
                  required
                  value={secSettings.alertAfterAttempt}
                  onChange={(e) =>
                    setSecSettings((prev) => ({
                      ...prev,
                      alertAfterAttempt: Number.parseInt(e.target.value, 10) || 1,
                    }))
                  }
                  className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                />
              </div>
            </div>

            <label className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={secSettings.userLockoutEnabled !== false}
                onChange={(e) =>
                  setSecSettings((prev) => ({
                    ...prev,
                    userLockoutEnabled: e.target.checked,
                  }))
                }
                className="mt-0.5 rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500"
              />
              <span>
                <span className="font-medium block">{t('settings.security.userLockoutEnabled')}</span>
                <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                  {t('settings.security.userLockoutEnabledHint')}
                </span>
              </span>
            </label>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                {t('settings.security.ipWhitelistTitle')}
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {t('settings.security.ipWhitelistHint')}
              </p>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newWhitelistEntry}
                  onChange={(e) => setNewWhitelistEntry(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddWhitelist();
                    }
                  }}
                  placeholder="192.0.2.0/24 or 10.0.0.10"
                  className="flex-1 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={handleAddWhitelist}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('settings.ignoredInterfaces.add')}</span>
                </button>
              </div>

              {secSettings.ipWhitelist.length > 0 && (
                <ul className="space-y-1.5">
                  {secSettings.ipWhitelist.map((entry) => (
                    <li
                      key={entry}
                      className="flex items-center justify-between gap-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-1.5"
                    >
                      <code className="text-xs font-mono text-slate-800 dark:text-slate-200">
                        {entry}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleRemoveWhitelist(entry)}
                        className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                {t('settings.security.ipBlacklistTitle')}
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {t('settings.security.ipBlacklistHint')}
              </p>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={newBlacklistEntry}
                  onChange={(e) => setNewBlacklistEntry(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddBlacklist();
                    }
                  }}
                  placeholder="203.0.113.5 or 198.51.100.0/24"
                  className="flex-1 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                />
                <button
                  type="button"
                  onClick={handleAddBlacklist}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('settings.ignoredInterfaces.add')}</span>
                </button>
              </div>

              {secSettings.ipBlacklist.length > 0 && (
                <ul className="space-y-1.5">
                  {secSettings.ipBlacklist.map((entry) => (
                    <li
                      key={entry}
                      className="flex items-center justify-between gap-2 rounded border border-rose-200/80 dark:border-rose-900/50 bg-rose-50/40 dark:bg-rose-950/20 px-3 py-1.5"
                    >
                      <code className="text-xs font-mono text-slate-800 dark:text-slate-200">
                        {entry}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleRemoveBlacklist(entry)}
                        className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {secMsg && (
              <p
                className={`text-xs ${
                  secMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'
                }`}
              >
                {secMsg.text}
              </p>
            )}

            <button
              type="submit"
              disabled={isDemoMode || savingSec}
              title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
              className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('host.save')}
            </button>
            </fieldset>
          </form>

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
            <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              {t('settings.security.blockedIpsTitle')} ({blockedIps.length})
            </h3>

            {blockedIps.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('settings.security.noBlockedIps')}
              </p>
            ) : (
              <div className="overflow-x-auto rounded border border-slate-200 dark:border-slate-800">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400">
                    <tr className="text-left">
                      <th className="py-2 px-3">{t('settings.security.colIp')}</th>
                      <th className="py-2 px-3">{t('settings.security.colUsername')}</th>
                      <th className="py-2 px-3">{t('settings.security.colAttempts')}</th>
                      <th className="py-2 px-3">{t('settings.security.colRemaining')}</th>
                      <th className="py-2 px-3 text-right">{t('adminUsers.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {blockedIps.map((b) => (
                      <tr key={b.ip}>
                        <td className="py-2 px-3 font-mono text-slate-800 dark:text-slate-200">
                          {b.ip}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-600 dark:text-slate-400">
                          {b.lastUsername ?? '—'}
                        </td>
                        <td className="py-2 px-3">{b.failedAttempts}</td>
                        <td className="py-2 px-3">
                          {b.remainingMinutes} {t('units.m')}
                        </td>
                        <td className="py-2 px-3 text-right space-x-2 whitespace-nowrap">
                          <button
                            type="button"
                            disabled={isDemoMode}
                            title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                            onClick={() => void handleUnbanIp(b.ip)}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <Unlock className="w-3 h-3" />
                            <span>{t('settings.security.unbanIp')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isDemoMode}
                            title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                            onClick={() => void handleWhitelistBlockedIp(b.ip)}
                            className="inline-flex items-center gap-1 rounded border border-emerald-300 dark:border-emerald-800 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <ShieldCheck className="w-3 h-3" />
                            <span>{t('settings.security.addToWhitelist')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isDemoMode}
                            title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                            onClick={() => void handleBlacklistBlockedIp(b.ip)}
                            className="inline-flex items-center gap-1 rounded border border-rose-300 dark:border-rose-800 px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <Ban className="w-3 h-3" />
                            <span>{t('settings.security.moveToBlacklist')}</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {isSuperadmin && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
          <div className="flex items-start gap-2.5">
            <Bell className="w-4 h-4 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                {t('settings.notifications.title')}
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t('settings.notifications.description')}
              </p>
            </div>
          </div>

          {isDemoMode && (
            <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-md px-3 py-2">
              {t('demo.notificationsDisabledNotice')}
            </p>
          )}

          <form onSubmit={(e) => void handleSaveNotifications(e)} className="space-y-5">
            <fieldset disabled={isDemoMode} title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined} className="space-y-5 disabled:opacity-65">
            {/* Telegram */}
            <div className="rounded-md border border-slate-200 dark:border-slate-800 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={notifMeta.telegramEnabled}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({ ...prev, telegramEnabled: e.target.checked }))
                    }
                    className="rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>{t('settings.notifications.telegramEnabled')}</span>
                </label>

                <button
                  type="button"
                  disabled={testingTg}
                  onClick={() => void handleTestTelegram()}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  <Send className="w-3 h-3" />
                  <span>{t('settings.notifications.sendTestTelegram')}</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.telegramBotToken')}
                  </label>
                  <PasswordInput
                    value={telegramBotToken}
                    onChange={setTelegramBotToken}
                    disabled={isDemoMode}
                    placeholder={
                      notifMeta.hasTelegramBotToken
                        ? t('settings.notifications.secretConfiguredPlaceholder')
                        : '123456789:ABC...'
                    }
                    className="text-xs py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.telegramChatId')}
                  </label>
                  <input
                    type="text"
                    value={notifMeta.telegramChatId}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({ ...prev, telegramChatId: e.target.value }))
                    }
                    placeholder="-1001234567890"
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
              </div>
            </div>

            {/* SMTP */}
            <div className="rounded-md border border-slate-200 dark:border-slate-800 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={notifMeta.smtpEnabled}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({ ...prev, smtpEnabled: e.target.checked }))
                    }
                    className="rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>{t('settings.notifications.smtpEnabled')}</span>
                </label>

                <button
                  type="button"
                  disabled={testingEmail}
                  onClick={() => void handleTestEmail()}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                >
                  <Send className="w-3 h-3" />
                  <span>{t('settings.notifications.sendTestEmail')}</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.smtpHost')}
                  </label>
                  <input
                    type="text"
                    value={notifMeta.smtpHost}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({ ...prev, smtpHost: e.target.value }))
                    }
                    placeholder="smtp.example.com"
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.smtpPort')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={notifMeta.smtpPort}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({
                        ...prev,
                        smtpPort: Number.parseInt(e.target.value, 10) || 587,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.smtpUser')}
                  </label>
                  <input
                    type="text"
                    value={notifMeta.smtpUser}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({ ...prev, smtpUser: e.target.value }))
                    }
                    placeholder="alerts@example.com"
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.smtpPass')}
                  </label>
                  <PasswordInput
                    value={smtpPass}
                    onChange={setSmtpPass}
                    disabled={isDemoMode}
                    placeholder={
                      notifMeta.hasSmtpPass
                        ? t('settings.notifications.secretConfiguredPlaceholder')
                        : '••••••••'
                    }
                    autoComplete="new-password"
                    className="text-xs py-1.5"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.smtpFrom')}
                  </label>
                  <input
                    type="text"
                    value={notifMeta.smtpFrom}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({ ...prev, smtpFrom: e.target.value }))
                    }
                    placeholder="RTG <alerts@example.com>"
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.notifications.smtpTo')}
                  </label>
                  <input
                    type="text"
                    value={notifMeta.smtpTo}
                    onChange={(e) =>
                      setNotifMeta((prev) => ({ ...prev, smtpTo: e.target.value }))
                    }
                    placeholder="soc@example.com, netops@example.com"
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={notifMeta.smtpSecure}
                  onChange={(e) =>
                    setNotifMeta((prev) => ({ ...prev, smtpSecure: e.target.checked }))
                  }
                  className="rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500"
                />
                <span>{t('settings.notifications.smtpSecure')}</span>
              </label>
            </div>

            {notifMsg && (
              <p
                className={`text-xs ${
                  notifMsg.ok
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-red-600 dark:text-red-400'
                }`}
              >
                {notifMsg.text}
              </p>
            )}

            <button
              type="submit"
              disabled={isDemoMode || savingNotif}
              title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
              className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {t('host.save')}
            </button>
            </fieldset>
          </form>
        </section>
      )}

      {isSuperadmin && (
        <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-5">
          <div className="flex items-start gap-2.5">
            <Database className="w-4 h-4 mt-0.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                {t('settings.backups.title')}
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t('settings.backups.description')}
              </p>
            </div>
          </div>

          {isDemoMode && (
            <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-md px-3 py-2">
              {t('demo.backupsDisabledNotice')}
            </p>
          )}

          <form onSubmit={(e) => void handleSaveBackupConfig(e)} className="space-y-4">
            <fieldset
              disabled={isDemoMode || restoringDb}
              title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
              className="space-y-4 disabled:opacity-65"
            >
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={backupConfig.enabled}
                  onChange={(e) =>
                    setBackupConfig((prev) => ({ ...prev, enabled: e.target.checked }))
                  }
                  className="rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500"
                />
                <span>{t('settings.backups.enabled')}</span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.backups.intervalHours')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={720}
                    required
                    value={backupConfig.intervalHours}
                    onChange={(e) =>
                      setBackupConfig((prev) => ({
                        ...prev,
                        intervalHours: Number.parseInt(e.target.value, 10) || 1,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-500 dark:text-slate-400 mb-1">
                    {t('settings.backups.retentionCount')}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={100}
                    required
                    value={backupConfig.retentionCount}
                    onChange={(e) =>
                      setBackupConfig((prev) => ({
                        ...prev,
                        retentionCount: Number.parseInt(e.target.value, 10) || 1,
                      }))
                    }
                    className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  disabled={isDemoMode || savingBackupConfig || restoringDb}
                  title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                  className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {t('host.save')}
                </button>
                <button
                  type="button"
                  disabled={isDemoMode || runningBackup || restoringDb}
                  title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                  onClick={() => void handleCreateBackup(false)}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {backupAction === 'now' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
                      <span>{t('settings.backups.creatingButton')}</span>
                    </>
                  ) : (
                    <>
                      <Database className="w-3.5 h-3.5" />
                      <span>{t('settings.backups.backupNow')}</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  disabled={isDemoMode || runningBackup || restoringDb}
                  title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                  onClick={() => void handleCreateBackup(true)}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {backupAction === 'download' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
                      <span>{t('settings.backups.creatingButton')}</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-3.5 h-3.5" />
                      <span>{t('settings.backups.backupAndDownload')}</span>
                    </>
                  )}
                </button>
              </div>
            </fieldset>
          </form>

          {backupAction && (
            <div
              role="status"
              className="rounded-md border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50/70 dark:bg-emerald-950/30 p-3.5 space-y-2.5"
            >
              <div className="flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2 font-medium text-emerald-900 dark:text-emerald-200">
                  <Loader2 className="w-4 h-4 animate-spin text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>{t('settings.backups.creatingBanner')}</span>
                </div>
                <span className="font-mono text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 shrink-0">
                  {formatElapsedTimer(backupElapsedSec)}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-emerald-200/70 dark:bg-emerald-900/50">
                <div className="h-full rounded-full bg-emerald-600 dark:bg-emerald-400 animate-indeterminate-bar" />
              </div>
            </div>
          )}

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
            <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              {t('settings.backups.restoreFromFileTitle')}
            </h3>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {t('settings.backups.restoreFromFileHint')}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={restoreInputRef}
                type="file"
                accept=".sqlite,.db"
                disabled={isDemoMode || restoringDb}
                title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                onChange={(e) => setRestoreFile(e.target.files?.[0] ?? null)}
                className="block text-xs text-slate-600 dark:text-slate-300 file:mr-2.5 file:rounded file:border file:border-slate-300 dark:file:border-slate-700 file:bg-slate-50 dark:file:bg-slate-800 file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-slate-700 dark:file:text-slate-200 disabled:opacity-50"
              />
              <button
                type="button"
                disabled={isDemoMode || !restoreFile || restoringDb}
                title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                onClick={() => void handleRestoreFromUpload()}
                className="inline-flex items-center gap-1.5 rounded border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-3 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/70 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>{t('settings.backups.restoreFromFileButton')}</span>
              </button>
            </div>
          </div>

          {backupMsg && (
            <p
              className={`text-xs ${
                backupMsg.ok
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-red-600 dark:text-red-400'
              }`}
            >
              {backupMsg.text}
            </p>
          )}

          <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
            <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              {t('settings.backups.existingBackupsTitle')} ({backupsList.length})
            </h3>

            {backupsList.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {t('settings.backups.noBackups')}
              </p>
            ) : (
              <div className="overflow-x-auto rounded border border-slate-200 dark:border-slate-800">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400">
                    <tr className="text-left">
                      <th className="py-2 px-3">{t('settings.backups.colFilename')}</th>
                      <th className="py-2 px-3">{t('settings.backups.colCreated')}</th>
                      <th className="py-2 px-3">{t('settings.backups.colSize')}</th>
                      <th className="py-2 px-3 text-right">{t('adminUsers.actions')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {backupsList.map((b) => (
                      <tr key={b.filename}>
                        <td className="py-2 px-3 font-mono text-slate-800 dark:text-slate-200">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span>{b.filename}</span>
                            {b.isPreRestore && (
                              <span className="rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 px-1.5 py-0.5 text-[10px] font-sans font-medium">
                                {t('settings.backups.preRestoreBadge')}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-500 whitespace-nowrap">
                          {formatDateTimeLocal(b.createdAt)}
                        </td>
                        <td className="py-2 px-3 font-mono text-slate-600 dark:text-slate-400 whitespace-nowrap">
                          {formatBytes(b.sizeBytes)}
                        </td>
                        <td className="py-2 px-3 text-right space-x-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            disabled={isDemoMode || restoringDb}
                            title={
                              isDemoMode
                                ? t('demo.actionDisabledTooltip')
                                : t('settings.backups.download')
                            }
                            onClick={() => triggerBackupDownload(b.filename)}
                            className="inline-flex items-center gap-1 rounded border border-slate-300 dark:border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <Download className="w-3 h-3" />
                            <span>{t('settings.backups.download')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isDemoMode || restoringDb}
                            title={
                              isDemoMode
                                ? t('demo.actionDisabledTooltip')
                                : t('settings.backups.restore')
                            }
                            onClick={() => void handleRestoreFromBackup(b.filename)}
                            className="inline-flex items-center gap-1 rounded border border-amber-300 dark:border-amber-800 px-2 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>{t('settings.backups.restore')}</span>
                          </button>
                          <button
                            type="button"
                            disabled={isDemoMode || restoringDb}
                            title={
                              isDemoMode
                                ? t('demo.actionDisabledTooltip')
                                : t('settings.backups.delete')
                            }
                            onClick={() => void handleDeleteBackup(b.filename)}
                            className="inline-flex items-center gap-1 rounded border border-rose-300 dark:border-rose-800 px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>{t('settings.backups.delete')}</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}
      {restoringDb &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            className="fixed inset-0 z-[9999] bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl space-y-4">
              <div className="flex items-center gap-3">
                <Loader2 className="w-6 h-6 animate-spin text-amber-600 dark:text-amber-400 shrink-0" />
                <div className="min-w-0 flex-1">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    {restoreMode === 'upload' && uploadPercent !== null && uploadPercent < 100
                      ? t('settings.backups.uploadingProgress', { percent: uploadPercent })
                      : t('settings.backups.validatingAndRestoring')}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-mono mt-0.5">
                    {t('settings.backups.elapsedLabel')}: {formatElapsedTimer(restoreElapsedSec)}
                  </p>
                </div>
              </div>

              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                {restoreMode === 'upload' && uploadPercent !== null && uploadPercent < 100 ? (
                  <div
                    className="h-full rounded-full bg-amber-500 transition-all duration-150"
                    style={{ width: `${uploadPercent}%` }}
                  />
                ) : (
                  <div className="h-full rounded-full bg-amber-500 animate-indeterminate-bar" />
                )}
              </div>

              <p className="rounded-md border border-amber-200 dark:border-amber-900/70 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-300">
                {t('settings.backups.restoreWarning')}
              </p>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
