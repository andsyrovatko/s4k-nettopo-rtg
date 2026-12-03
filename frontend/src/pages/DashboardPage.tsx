import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Server,
} from 'lucide-react';
import type { EmptyHostDto, HostDto } from '@nettopo-rtg/shared';
import { hostsApi } from '../api/client';
import { useI18n } from '../i18n/I18nContext';
import { formatDurationCompact } from '../utils/format';

export function DashboardPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [hosts, setHosts] = useState<HostDto[]>([]);
  const [emptyHosts, setEmptyHosts] = useState<EmptyHostDto[]>([]);
  const [emptyExpanded, setEmptyExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const downSectionRef = useRef<HTMLElement | null>(null);
  const emptySectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const [hostsRes, emptyRes] = await Promise.all([hostsApi.list(), hostsApi.empty()]);
        if (!cancelled) {
          setHosts(hostsRes.hosts);
          setEmptyHosts(emptyRes.emptyHosts);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load();
      }
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  const units = useMemo(
    () => ({ d: t('units.d'), h: t('units.h'), m: t('units.m'), s: t('units.s') }),
    [t],
  );

  const upHosts = hosts.filter((h) => h.status === 'UP');
  const downHosts = hosts.filter((h) => h.status === 'DOWN');
  const nowSec = Math.floor(Date.now() / 1000);

  const handleRowNavigate = (hostId: number) => {
    const selection = window.getSelection()?.toString();
    if (selection && selection.length > 0) {
      return;
    }
    navigate(`/hosts/${hostId}`);
  };

  const scrollToDownSection = () => {
    downSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const scrollToEmptySection = () => {
    setEmptyExpanded(true);
    window.setTimeout(() => {
      emptySectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
  };

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
          {t('dashboard.title')}
        </h1>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
          {t('dashboard.selectHostHint')}
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex items-center gap-3">
          <Server className="w-8 h-8 text-slate-400 shrink-0" />
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {t('dashboard.totalHosts')}
            </div>
            <div className="text-2xl font-semibold font-mono">{loading ? '—' : hosts.length}</div>
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex items-center gap-3">
          <CheckCircle2 className="w-8 h-8 text-emerald-500 shrink-0" />
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {t('dashboard.upHosts')}
            </div>
            <div className="text-2xl font-semibold font-mono text-emerald-600 dark:text-emerald-400">
              {loading ? '—' : upHosts.length}
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={scrollToDownSection}
          className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex items-center gap-3 text-left hover:border-red-400/60 dark:hover:border-red-500/50 transition-colors"
        >
          <AlertTriangle className="w-8 h-8 text-red-500 shrink-0" />
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {t('dashboard.downHosts')}
            </div>
            <div className="text-2xl font-semibold font-mono text-red-600 dark:text-red-400">
              {loading ? '—' : downHosts.length}
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={scrollToEmptySection}
          className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex items-center gap-3 text-left hover:border-amber-400/60 dark:hover:border-amber-500/50 transition-colors"
        >
          <AlertCircle className="w-8 h-8 text-amber-500 shrink-0" />
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              {t('dashboard.emptyHostsCard')}
            </div>
            <div className="text-2xl font-semibold font-mono text-amber-600 dark:text-amber-400">
              {loading ? '—' : emptyHosts.length}
            </div>
          </div>
        </button>
      </div>

      <section
        ref={downSectionRef}
        className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4"
      >
        <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200 mb-3">
          {t('dashboard.downSectionTitle')}
        </h2>

        {loading ? (
          <p className="text-xs text-slate-500">{t('common.loading')}</p>
        ) : downHosts.length === 0 ? (
          <p className="text-xs text-emerald-600 dark:text-emerald-400">
            {t('dashboard.allHostsUp')}
          </p>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {downHosts.map((host) => {
              const downSec = host.statusChangedAt ? Math.max(0, nowSec - host.statusChangedAt) : 0;
              return (
                <div
                  key={host.id}
                  role="link"
                  tabIndex={0}
                  draggable={false}
                  onClick={() => handleRowNavigate(host.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      navigate(`/hosts/${host.id}`);
                    }
                  }}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 px-2 rounded select-text cursor-pointer"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="h-2.5 w-2.5 rounded-full bg-red-500 shrink-0" />
                    <span className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                      {host.hostname}
                    </span>
                    <span className="font-mono text-xs text-slate-500">{host.ip}</span>
                    <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                      {host.groupName}
                    </span>
                  </div>
                  <span className="text-xs font-mono text-red-600 dark:text-red-400 shrink-0">
                    {t('dashboard.downtime')}: {formatDurationCompact(downSec, units)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section
        ref={emptySectionRef}
        className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4"
      >
        <button
          type="button"
          onClick={() => setEmptyExpanded((prev) => !prev)}
          className="w-full flex items-center justify-between gap-2 text-left"
        >
          <span className="flex items-center gap-2 text-sm font-semibold text-slate-800 dark:text-slate-200">
            {emptyExpanded ? (
              <ChevronDown className="w-4 h-4 text-slate-400" />
            ) : (
              <ChevronRight className="w-4 h-4 text-slate-400" />
            )}
            <span>
              {t('dashboard.emptySectionTitle', { count: loading ? '—' : emptyHosts.length })}
            </span>
          </span>
          <span className="rounded-full bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-xs font-mono text-slate-600 dark:text-slate-300">
            {loading ? '—' : emptyHosts.length}
          </span>
        </button>

        {emptyExpanded && (
          <div className="mt-3">
            {loading ? (
              <p className="text-xs text-slate-500">{t('common.loading')}</p>
            ) : emptyHosts.length === 0 ? (
              <p className="text-xs text-emerald-600 dark:text-emerald-400">
                {t('dashboard.noEmptyHosts')}
              </p>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {emptyHosts.map((host) => {
                  const statusLabel =
                    host.lastDiscoveryAt === null
                      ? t('dashboard.pendingDiscovery')
                      : t('dashboard.noSnmpInterfaces');
                  return (
                    <div
                      key={host.id}
                      role="link"
                      tabIndex={0}
                      draggable={false}
                      onClick={() => handleRowNavigate(host.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          navigate(`/hosts/${host.id}`);
                        }
                      }}
                      className="py-2.5 flex flex-wrap items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-slate-800/50 px-2 rounded select-text cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="h-2.5 w-2.5 rounded-full bg-amber-500 shrink-0" />
                        <span className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                          {host.hostname}
                        </span>
                        <span className="font-mono text-xs text-slate-500">{host.ip}</span>
                        <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-600 dark:text-slate-300">
                          {host.groupName}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-xs shrink-0">
                        <span className="font-mono text-slate-500 dark:text-slate-400">
                          {t('dashboard.ping')}:{' '}
                          {host.pingMs !== null ? `${host.pingMs.toFixed(1)} ms` : '—'}
                        </span>
                        {host.lastPollError && (
                          <span
                            className="max-w-xs truncate font-mono text-[11px] text-amber-600 dark:text-amber-400"
                            title={host.lastPollError}
                          >
                            {host.lastPollError}
                          </span>
                        )}
                        <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                          {statusLabel}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
