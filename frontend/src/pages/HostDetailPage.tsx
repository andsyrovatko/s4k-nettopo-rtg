import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { resolveTimeRange, type HostDetailDto, type InterfaceDto, type MetricsResponseDto } from '@nettopo-rtg/shared';
import { hostsApi, metricsApi } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { gridColumnsClass, useTimeRange } from '../context/TimeRangeContext';
import { useI18n } from '../i18n/I18nContext';
import { formatDateTimeLocal, formatDurationCompact } from '../utils/format';
import { HEAVY_OLT_INTERFACE_THRESHOLD, isVirtualOnuInterface } from '../utils/interfaces';
import { ZabbixTimeBar } from '../components/TimePicker/ZabbixTimeBar';
import { PortGraphCard } from '../components/Charts/PortGraphCard';

const LARGE_HOST_THRESHOLD = 40;
const PAGE_SIZE_OPTIONS = [24, 48] as const;
const PON_ONU_PREFIX_RE = /^([A-Za-z][A-Za-z0-9_-]*\d+(?:\/\d+)*):\d+$/;
const STACK_PORT_PREFIX_RE = /^([A-Za-z][A-Za-z0-9-]*\d+\/\d+)\/\d+$/;

interface PrefixFilterChip {
  key: string;
  label: string;
  count: number;
}

function getInterfaceFilterGroup(
  iface: InterfaceDto,
  useStackGrouping: boolean,
): string {
  const raw = (iface.ifName || iface.ifDescr || '').trim();
  const ponMatch = PON_ONU_PREFIX_RE.exec(raw);
  if (ponMatch?.[1]) {
    return ponMatch[1];
  }
  if (useStackGrouping) {
    const stackMatch = STACK_PORT_PREFIX_RE.exec(raw);
    if (stackMatch?.[1]) {
      return stackMatch[1];
    }
  }
  return 'uplinks';
}

export function HostDetailPage() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const hostId = Number.parseInt(id ?? '', 10);

  const { user } = useAuth();
  const { demoMode } = useBranding();
  const isDemoMode = Boolean(demoMode);
  const { t } = useI18n();
  const {
    fromExpr,
    toExpr,
    resolvedFrom,
    resolvedTo,
    showPeaks,
    showInterpolatedPoints,
    syncTooltips,
    gridColumns,
    refreshTick,
    zoomToTimestamps,
    zoomBack,
    zoomOut,
    canZoomBack,
  } = useTimeRange();

  const canEdit = user?.role === 'admin' || user?.role === 'superadmin';
  const [includeHidden, setIncludeHidden] = useState(false);
  const [host, setHost] = useState<HostDetailDto | null>(null);
  const [metrics, setMetrics] = useState<MetricsResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [selectedPrefixFilter, setSelectedPrefixFilter] = useState<string>('all');
  const [pageSize, setPageSize] = useState<24 | 48>(24);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const hasMetricsRef = useRef(false);
  hasMetricsRef.current = metrics !== null;

  useEffect(() => {
    setSelectedPrefixFilter('all');
    setCurrentPage(1);
    setMetrics(null);
  }, [hostId]);

  const units = useMemo(
    () => ({ d: t('units.d'), h: t('units.h'), m: t('units.m'), s: t('units.s') }),
    [t],
  );

  const loadHost = useCallback(async () => {
    if (!Number.isFinite(hostId) || hostId <= 0) {
      return;
    }
    setLoading(true);
    try {
      const res = await hostsApi.detail(hostId, canEdit && includeHidden);
      setHost(res.host);
    } finally {
      setLoading(false);
    }
  }, [hostId, canEdit, includeHidden]);

  const isLargeHost = (host?.interfaces.length ?? 0) > LARGE_HOST_THRESHOLD;
  const isHeavyOlt = useMemo(() => {
    if (!host) return false;
    const visible = host.interfaces.filter((iface) => !iface.isHidden && !iface.isStale);
    return (
      visible.length > HEAVY_OLT_INTERFACE_THRESHOLD &&
      visible.some((iface) => !isVirtualOnuInterface(iface))
    );
  }, [host]);

  const { filterChips, useStackGrouping } = useMemo<{
    filterChips: PrefixFilterChip[];
    useStackGrouping: boolean;
  }>(() => {
    if (!host || host.interfaces.length <= LARGE_HOST_THRESHOLD) {
      return { filterChips: [], useStackGrouping: false };
    }

    const ponGroups = new Map<string, number>();
    const stackGroups = new Map<string, number>();

    for (const iface of host.interfaces) {
      const raw = (iface.ifName || iface.ifDescr || '').trim();
      const ponMatch = PON_ONU_PREFIX_RE.exec(raw);
      if (ponMatch?.[1]) {
        ponGroups.set(ponMatch[1], (ponGroups.get(ponMatch[1]) ?? 0) + 1);
        continue;
      }
      const stackMatch = STACK_PORT_PREFIX_RE.exec(raw);
      if (stackMatch?.[1]) {
        stackGroups.set(stackMatch[1], (stackGroups.get(stackMatch[1]) ?? 0) + 1);
      }
    }

    const hasPon = ponGroups.size > 0;
    const stackGrouping = !hasPon && stackGroups.size >= 2;
    const activeGroups = hasPon ? ponGroups : stackGrouping ? stackGroups : new Map<string, number>();

    if (activeGroups.size === 0) {
      return { filterChips: [], useStackGrouping: false };
    }

    const groupedTotal = Array.from(activeGroups.values()).reduce((sum, n) => sum + n, 0);
    const uplinksCount = host.interfaces.length - groupedTotal;

    const chips: PrefixFilterChip[] = [
      { key: 'all', label: t('host.filterAll'), count: host.interfaces.length },
    ];
    if (uplinksCount > 0) {
      chips.push({ key: 'uplinks', label: t('host.filterUplinks'), count: uplinksCount });
    }
    const sortedPrefixes = Array.from(activeGroups.entries()).sort((a, b) =>
      a[0].localeCompare(b[0], undefined, { numeric: true, sensitivity: 'base' }),
    );
    for (const [prefix, count] of sortedPrefixes) {
      chips.push({ key: prefix, label: prefix, count });
    }

    return { filterChips: chips, useStackGrouping: stackGrouping };
  }, [host, t]);

  const filteredInterfaces = useMemo(() => {
    if (!host) {
      return [];
    }
    if (!isLargeHost || selectedPrefixFilter === 'all' || filterChips.length === 0) {
      return host.interfaces;
    }
    return host.interfaces.filter(
      (iface) => getInterfaceFilterGroup(iface, useStackGrouping) === selectedPrefixFilter,
    );
  }, [host, isLargeHost, selectedPrefixFilter, filterChips.length, useStackGrouping]);

  const totalPages = isLargeHost ? Math.max(1, Math.ceil(filteredInterfaces.length / pageSize)) : 1;
  const safePage = Math.min(currentPage, totalPages);

  useEffect(() => {
    if (currentPage !== safePage) {
      setCurrentPage(safePage);
    }
  }, [currentPage, safePage]);

  const pageStartIndex = isLargeHost ? (safePage - 1) * pageSize : 0;
  const visibleInterfaces = useMemo(() => {
    if (!isLargeHost) {
      return filteredInterfaces;
    }
    return filteredInterfaces.slice(pageStartIndex, pageStartIndex + pageSize);
  }, [isLargeHost, filteredInterfaces, pageStartIndex, pageSize]);

  const visibleIdsKey = useMemo(
    () => visibleInterfaces.map((i) => i.id).join(','),
    [visibleInterfaces],
  );

  const highlightedIfId = location.hash.startsWith('#if-')
    ? Number.parseInt(location.hash.slice(4), 10)
    : null;

  useEffect(() => {
    if (!host || !isLargeHost || highlightedIfId === null || !Number.isFinite(highlightedIfId)) {
      return;
    }
    const inFilteredIdx = filteredInterfaces.findIndex((i) => i.id === highlightedIfId);
    if (inFilteredIdx >= 0) {
      const targetPage = Math.floor(inFilteredIdx / pageSize) + 1;
      if (targetPage !== currentPage) {
        setCurrentPage(targetPage);
      }
      return;
    }
    const inAllIdx = host.interfaces.findIndex((i) => i.id === highlightedIfId);
    if (inAllIdx >= 0 && selectedPrefixFilter !== 'all') {
      setSelectedPrefixFilter('all');
      setCurrentPage(Math.floor(inAllIdx / pageSize) + 1);
    }
  }, [
    host,
    isLargeHost,
    highlightedIfId,
    filteredInterfaces,
    pageSize,
    currentPage,
    selectedPrefixFilter,
  ]);

  const loadMetrics = useCallback(
    async (targetHostId: number, idsCsv: string) => {
      if (!idsCsv) {
        setMetrics(null);
        return;
      }
      const ids = idsCsv.split(',').map((s) => Number.parseInt(s, 10));
      if (!hasMetricsRef.current) {
        setMetricsLoading(true);
      }
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        const fresh = resolveTimeRange(fromExpr, toExpr, nowSec);
        const reqFrom = fresh ? String(fresh.from) : fromExpr;
        const reqTo = fresh ? String(fresh.to) : toExpr;
        const res = await metricsApi.getHostMetrics(targetHostId, reqFrom, reqTo, ids);
        setMetrics(res);
      } finally {
        setMetricsLoading(false);
      }
    },
    [fromExpr, toExpr],
  );

  useEffect(() => {
    void loadHost();
  }, [loadHost]);

  useEffect(() => {
    if (host && visibleIdsKey) {
      void loadMetrics(host.id, visibleIdsKey);
    } else if (host && host.interfaces.length === 0) {
      setMetrics(null);
    }
  }, [host, visibleIdsKey, loadMetrics, refreshTick]);

  const handleRediscover = async () => {
    if (!host) return;
    setDiscovering(true);
    try {
      await hostsApi.discover(host.id);
      await loadHost();
    } finally {
      setDiscovering(false);
    }
  };

  const handleIntervalChange = async (interval: 30 | 60) => {
    if (!host) return;
    const res = await hostsApi.update(host.id, interval);
    setHost(res.host);
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const uptimeSec =
    host?.sysUptimeTicks !== null && host?.sysUptimeTicks !== undefined
      ? Math.floor(host.sysUptimeTicks / 100)
      : null;

  const showingFrom = filteredInterfaces.length === 0 ? 0 : pageStartIndex + 1;
  const showingTo = Math.min(filteredInterfaces.length, pageStartIndex + visibleInterfaces.length);

  const renderPaginationBar = () => (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs">
      <span className="text-slate-600 dark:text-slate-300 font-medium">
        {t('host.showingPorts', {
          from: showingFrom,
          to: showingTo,
          total: filteredInterfaces.length,
        })}
      </span>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1.5">
          <span className="text-slate-500 dark:text-slate-400">{t('host.portsPerPage')}:</span>
          <div className="inline-flex rounded border border-slate-200 dark:border-slate-700 overflow-hidden">
            {PAGE_SIZE_OPTIONS.map((size) => (
              <button
                key={size}
                type="button"
                onClick={() => {
                  setPageSize(size);
                  setCurrentPage(1);
                }}
                className={`px-2 py-0.5 font-mono transition-colors ${
                  pageSize === size
                    ? 'bg-emerald-600 text-white font-semibold'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {size}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
            className="inline-flex items-center gap-1 rounded border border-slate-200 dark:border-slate-700 px-2 py-1 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:pointer-events-none"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            <span>{t('host.prevPage')}</span>
          </button>
          <span className="font-mono text-slate-600 dark:text-slate-300 px-1">
            {t('host.pageOf', { page: safePage, total: totalPages })}
          </span>
          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
            className="inline-flex items-center gap-1 rounded border border-slate-200 dark:border-slate-700 px-2 py-1 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:pointer-events-none"
          >
            <span>{t('host.nextPage')}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-full flex flex-col">
      <ZabbixTimeBar />

      <div className="p-4 sm:p-6 space-y-4 max-w-7xl w-full mx-auto">
        {loading && !host ? (
          <div className="text-sm text-slate-500">{t('common.loading')}</div>
        ) : !host ? (
          <div className="text-sm text-red-600">{t('common.error')}</div>
        ) : (
          <>
            {/* Host Header */}
            <header className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-wrap items-center justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                    {host.hostname}
                  </h1>
                  <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                    {host.ip}
                  </span>
                  <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-xs text-slate-600 dark:text-slate-300">
                    {host.groupName}
                  </span>
                  <span
                    className={`rounded px-2 py-0.5 text-xs font-semibold ${
                      host.status === 'UP'
                        ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300'
                        : host.status === 'DOWN'
                          ? 'bg-red-100 dark:bg-red-950/70 text-red-700 dark:text-red-300'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                    }`}
                  >
                    {host.status}
                    {host.status === 'UP' && host.latencyMs !== null && ` · ${host.latencyMs.toFixed(1)}ms`}
                    {host.status === 'DOWN' &&
                      host.statusChangedAt &&
                      ` · ${formatDurationCompact(nowSec - host.statusChangedAt, units)}`}
                  </span>
                </div>

                <div className="flex items-center gap-4 flex-wrap text-xs text-slate-500 dark:text-slate-400">
                  {uptimeSec !== null && (
                    <span>
                      {t('host.uptime')}: <strong className="font-mono">{formatDurationCompact(uptimeSec, units)}</strong>
                    </span>
                  )}
                  {metrics && (
                    <span>
                      {t('host.resolution')}: <strong className="font-mono">{metrics.resolution}</strong>
                      {metrics.clampedFrom !== undefined && (
                        <span className="ml-2 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 px-1.5 py-0.5 text-[10px]">
                          {t('timePicker.dataStartsAt', { date: formatDateTimeLocal(metrics.clampedFrom) })}
                        </span>
                      )}
                    </span>
                  )}
                  {host.sysDescr && <span className="truncate max-w-full sm:max-w-xl">{host.sysDescr}</span>}
                </div>
              </div>

              {canEdit && (
                <div className="flex items-center gap-2 flex-wrap">
                  <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={includeHidden}
                      onChange={(e) => setIncludeHidden(e.target.checked)}
                      className="rounded border-slate-300 dark:border-slate-700"
                    />
                    <span>{t('host.showHidden')}</span>
                  </label>

                  <select
                    aria-label={t('host.pollInterval')}
                    value={host.pollIntervalSec}
                    onChange={(e) => void handleIntervalChange(Number(e.target.value) as 30 | 60)}
                    className="rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
                  >
                    <option value={60}>60s</option>
                    <option value={30}>30s</option>
                  </select>

                  <button
                    type="button"
                    disabled={isDemoMode || discovering}
                    title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                    onClick={() => void handleRediscover()}
                    className="flex items-center gap-1.5 rounded bg-slate-800 dark:bg-slate-700 hover:bg-slate-700 dark:hover:bg-slate-600 text-white px-2.5 py-1 text-xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${discovering ? 'animate-spin' : ''}`} />
                    <span>{discovering ? t('host.rediscovering') : t('host.rediscover')}</span>
                  </button>
                </div>
              )}
            </header>

            {/* Port Graphs */}
            {host.interfaces.length === 0 ? (
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 text-center text-sm text-slate-500">
                {t('host.noInterfaces')}
              </div>
            ) : (
              <>
                {isLargeHost && (
                  <div className="space-y-2.5">
                    {filterChips.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-2">
                        {filterChips.map((chip) => {
                          const active = selectedPrefixFilter === chip.key;
                          return (
                            <button
                              key={chip.key}
                              type="button"
                              onClick={() => {
                                setSelectedPrefixFilter(chip.key);
                                setCurrentPage(1);
                              }}
                              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
                                active
                                  ? 'bg-emerald-600 text-white'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                              }`}
                            >
                              <span className={chip.key !== 'all' && chip.key !== 'uplinks' ? 'font-mono' : ''}>
                                {chip.label}
                              </span>
                              <span
                                className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] ${
                                  active
                                    ? 'bg-emerald-700/80 text-white'
                                    : 'bg-white dark:bg-slate-900 text-slate-500 dark:text-slate-400'
                                }`}
                              >
                                {chip.count}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {renderPaginationBar()}
                  </div>
                )}

                <div className={`grid ${gridColumnsClass(gridColumns)} gap-4`}>
                  {visibleInterfaces.map((iface) => (
                    <PortGraphCard
                      key={iface.id}
                      iface={iface}
                      hostname={host.hostname}
                      sysDescr={host.sysDescr}
                      series={metrics?.series[String(iface.id)]}
                      resolution={metrics?.resolution ?? '1m'}
                      fromTs={metrics?.from ?? resolvedFrom}
                      toTs={metrics?.to ?? resolvedTo}
                      showPeaks={showPeaks}
                      showInterpolatedPoints={showInterpolatedPoints}
                      syncTooltips={syncTooltips}
                      isFiveMinPoll={isHeavyOlt && isVirtualOnuInterface(iface)}
                      isLoading={metricsLoading}
                      isHighlighted={highlightedIfId === iface.id}
                      onSelectRange={zoomToTimestamps}
                      onDoubleClick={canZoomBack ? zoomBack : zoomOut}
                    />
                  ))}
                </div>

                {isLargeHost && totalPages > 1 && renderPaginationBar()}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
