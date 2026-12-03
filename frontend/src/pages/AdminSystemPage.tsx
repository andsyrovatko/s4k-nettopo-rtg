import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Trash2, X } from 'lucide-react';
import type { SystemEventDto, SystemHealthDto, TaskStateDto } from '@nettopo-rtg/shared';
import { adminApi } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { useI18n } from '../i18n/I18nContext';
import { formatBytes, formatDateTimeLocal, formatDurationCompact } from '../utils/format';

const SS_SEEN_SYNC_FINISHED = 'nettopo_rtg_seen_sync_finished';
const SS_SEEN_DISCOVER_FINISHED = 'nettopo_rtg_seen_discover_finished';

function readSeenTs(key: string): number | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function writeSeenTs(key: string, ts: number): void {
  try {
    sessionStorage.setItem(key, String(ts));
  } catch {
    // ignore
  }
}

export function AdminSystemPage() {
  const { user } = useAuth();
  const { demoMode } = useBranding();
  const isDemoMode = Boolean(demoMode);
  const { t } = useI18n();
  const [health, setHealth] = useState<SystemHealthDto | null>(null);
  const [events, setEvents] = useState<SystemEventDto[]>([]);
  const [optimisticSync, setOptimisticSync] = useState(false);
  const [optimisticDiscover, setOptimisticDiscover] = useState(false);
  const [clearingEvents, setClearingEvents] = useState(false);
  const [banner, setBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const bannerTimerRef = useRef<number | null>(null);

  const units = useMemo(
    () => ({ d: t('units.d'), h: t('units.h'), m: t('units.m'), s: t('units.s') }),
    [t],
  );

  const showBanner = useCallback((ok: boolean, text: string) => {
    setBanner({ ok, text });
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
    }
    bannerTimerRef.current = window.setTimeout(() => {
      setBanner(null);
      bannerTimerRef.current = null;
    }, 10_000);
  }, []);

  const dismissBanner = useCallback(() => {
    setBanner(null);
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (bannerTimerRef.current !== null) {
        window.clearTimeout(bannerTimerRef.current);
      }
    };
  }, []);

  const checkTaskCompletion = useCallback(
    (task: TaskStateDto, storageKey: string) => {
      if (task.running || task.finishedAt === null) {
        return;
      }
      const now = Date.now();
      const seenTs = readSeenTs(storageKey);
      if (task.finishedAt !== seenTs && now - task.finishedAt <= 15_000) {
        writeSeenTs(storageKey, task.finishedAt);
        if (task.error) {
          showBanner(false, task.error);
        } else {
          showBanner(true, task.summary || t('adminSystem.actionSuccess'));
        }
      }
    },
    [showBanner, t],
  );

  const loadData = useCallback(async () => {
    const [healthRes, eventsRes] = await Promise.all([
      adminApi.systemHealth(),
      adminApi.systemEvents(100),
    ]);
    setHealth(healthRes);
    setEvents(eventsRes.events);

    if (healthRes.tasks) {
      if (!healthRes.tasks.sync.running) {
        setOptimisticSync(false);
        checkTaskCompletion(healthRes.tasks.sync, SS_SEEN_SYNC_FINISHED);
      }
      if (!healthRes.tasks.discover.running) {
        setOptimisticDiscover(false);
        checkTaskCompletion(healthRes.tasks.discover, SS_SEEN_DISCOVER_FINISHED);
      }
    }
  }, [checkTaskCompletion]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const isSyncRunning = optimisticSync || Boolean(health?.tasks?.sync.running);
  const isDiscoverRunning = optimisticDiscover || Boolean(health?.tasks?.discover.running);
  const anyTaskRunning = isSyncRunning || isDiscoverRunning;

  useEffect(() => {
    const pollMs = anyTaskRunning ? 2_000 : 15_000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadData();
      }
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [anyTaskRunning, loadData]);

  const handleTriggerSync = async () => {
    setOptimisticSync(true);
    try {
      const res = await adminApi.syncHosts();
      if (!res.task.running) {
        setOptimisticSync(false);
      }
      await loadData();
    } catch (err) {
      setOptimisticSync(false);
      showBanner(false, err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleTriggerDiscover = async () => {
    setOptimisticDiscover(true);
    try {
      const res = await adminApi.discoverAll();
      if (!res.task.running) {
        setOptimisticDiscover(false);
      }
      await loadData();
    } catch (err) {
      setOptimisticDiscover(false);
      showBanner(false, err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleClearEvents = async () => {
    if (!window.confirm(t('adminSystem.confirmClearEvents'))) return;
    setClearingEvents(true);
    try {
      await adminApi.clearSystemEvents();
      await loadData();
      showBanner(true, t('adminSystem.actionSuccess'));
    } catch (err) {
      showBanner(false, err instanceof Error ? err.message : t('common.error'));
    } finally {
      setClearingEvents(false);
    }
  };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
          {t('adminSystem.title')}
        </h1>

        <div className="flex items-center gap-2">
          <div className="relative group">
            <button
              type="button"
              disabled={isDemoMode || isSyncRunning}
              title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
              onClick={() => void handleTriggerSync()}
              className="flex items-center gap-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSyncRunning ? 'animate-spin' : ''}`} />
              <span>{t('adminSystem.syncHosts')}</span>
            </button>
            <div
              role="tooltip"
              className="pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute right-0 top-full mt-2 z-40 w-72 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-[11px] leading-relaxed text-slate-700 dark:text-slate-200 shadow-xl"
            >
              {isDemoMode ? t('demo.actionDisabledTooltip') : t('adminSystem.syncHostsTooltip')}
            </div>
          </div>

          <div className="relative group">
            <button
              type="button"
              disabled={isDemoMode || isDiscoverRunning}
              title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
              onClick={() => void handleTriggerDiscover()}
              className="flex items-center gap-1.5 rounded bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 dark:bg-amber-500/15 dark:hover:bg-amber-500/25 dark:text-amber-300 dark:border-amber-500/40 px-3 py-1.5 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isDiscoverRunning ? 'animate-spin' : ''}`} />
              <span>{t('adminSystem.discoverAll')}</span>
            </button>
            <div
              role="tooltip"
              className="pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute right-0 top-full mt-2 z-40 w-72 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 text-[11px] leading-relaxed text-slate-700 dark:text-slate-200 shadow-xl"
            >
              {isDemoMode ? t('demo.actionDisabledTooltip') : t('adminSystem.discoverAllTooltip')}
            </div>
          </div>
        </div>
      </div>

      {isDemoMode && (
        <div className="rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          {t('demo.systemActionsDisabledNotice')}
        </div>
      )}

      {banner && (
        <div
          className={`rounded-md border px-3 py-2 text-xs flex items-center justify-between gap-3 ${
            banner.ok
              ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-300'
              : 'bg-red-50 dark:bg-red-950/60 border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
          }`}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={dismissBanner}
            className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {!health ? (
        <div className="text-sm text-slate-500">{t('common.loading')}</div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[
            { label: t('adminSystem.rssMemory'), value: formatBytes(health.rssBytes) },
            { label: t('adminSystem.heapMemory'), value: formatBytes(health.heapUsedBytes) },
            { label: t('adminSystem.dbSize'), value: formatBytes(health.dbSizeBytes) },
            { label: t('adminSystem.walSize'), value: formatBytes(health.walSizeBytes) },
            { label: t('adminSystem.activeHosts'), value: String(health.activeHosts) },
            {
              label: t('adminSystem.upDown'),
              value: `${health.upHosts} / ${health.downHosts}`,
            },
            { label: t('adminSystem.archivedHosts'), value: String(health.archivedHosts) },
            { label: t('adminSystem.activeInterfaces'), value: String(health.activeInterfaces) },
            {
              label: t('adminSystem.lastPing'),
              value: health.lastPingDurationMs !== null ? `${health.lastPingDurationMs} ms` : '—',
            },
            {
              label: t('adminSystem.lastSnmp'),
              value: health.lastSnmpDurationMs !== null ? `${health.lastSnmpDurationMs} ms` : '—',
            },
            {
              label: t('adminSystem.uptime'),
              value: formatDurationCompact(health.uptimeSec, units),
            },
            {
              label: t('adminSystem.snmpSuccess1h'),
              value:
                health.snmpSuccessRate1h !== null ? `${health.snmpSuccessRate1h.toFixed(1)}%` : '—',
              valueClass:
                health.snmpSuccessRate1h === null
                  ? 'text-slate-900 dark:text-slate-100'
                  : health.snmpSuccessRate1h >= 99
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : health.snmpSuccessRate1h >= 95
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-rose-600 dark:text-rose-400',
              subtext:
                health.snmpFailedPolls1h > 0
                  ? t('adminSystem.snmpFailedPolls', { count: health.snmpFailedPolls1h })
                  : undefined,
            },
          ].map((card: { label: string; value: string; valueClass?: string; subtext?: string }) => (
            <div
              key={card.label}
              className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4"
            >
              <div className="text-xs text-slate-500 dark:text-slate-400">{card.label}</div>
              <div
                className={`mt-1 text-lg font-semibold font-mono ${card.valueClass ?? 'text-slate-900 dark:text-slate-100'}`}
              >
                {card.value}
              </div>
              {card.subtext && (
                <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  {card.subtext}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
            {t('adminSystem.eventsTitle')}
          </h2>
          <div className="flex items-center gap-2">
            {user?.role === 'superadmin' && (
              <button
                type="button"
                disabled={isDemoMode || clearingEvents || events.length === 0}
                title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                onClick={() => void handleClearEvents()}
                className="inline-flex items-center gap-1 rounded border border-red-200 dark:border-red-900/70 bg-red-50/70 dark:bg-red-950/30 hover:bg-red-100 dark:hover:bg-red-950/60 px-2 py-1 text-[11px] font-medium text-red-700 dark:text-red-300 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Trash2 className="w-3 h-3" />
                <span>{t('adminSystem.clearEvents')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadData()}
              className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              title={t('timePicker.refresh')}
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {events.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
            {t('adminSystem.noEvents')}
          </div>
        ) : (
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400 sticky top-0">
                <tr className="text-left">
                  <th className="py-2 px-4">{t('adminSystem.eventTime')}</th>
                  <th className="py-2 px-4">{t('adminSystem.eventType')}</th>
                  <th className="py-2 px-4">{t('adminSystem.eventMessage')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {events.map((ev) => (
                  <tr key={ev.id}>
                    <td className="py-2 px-4 font-mono text-slate-500 whitespace-nowrap">
                      {formatDateTimeLocal(ev.createdAt)}
                    </td>
                    <td className="py-2 px-4 whitespace-nowrap">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          ev.severity === 'error'
                            ? 'bg-red-100 dark:bg-red-950/70 text-red-700 dark:text-red-300'
                            : ev.severity === 'warn'
                              ? 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300'
                              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {ev.eventType}
                      </span>
                    </td>
                    <td className="py-2 px-4 text-slate-700 dark:text-slate-300">{ev.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
