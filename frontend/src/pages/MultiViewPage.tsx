import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { resolveTimeRange, type HostDto, type InterfaceDto, type MetricsResponseDto, type PortWithHostDto } from '@nettopo-rtg/shared';
import { hostsApi, metricsApi } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { gridColumnsClass, useTimeRange } from '../context/TimeRangeContext';
import { useI18n } from '../i18n/I18nContext';
import { HEAVY_OLT_INTERFACE_THRESHOLD, isVirtualOnuInterface } from '../utils/interfaces';
import { ZabbixTimeBar } from '../components/TimePicker/ZabbixTimeBar';
import { PortGraphCard } from '../components/Charts/PortGraphCard';

function parseIdList(raw: string | null): number[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(',')
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  );
}

const MAX_BATCH_IDS = 150;

function chunkIds(ids: number[], size: number = MAX_BATCH_IDS): number[][] {
  const chunks: number[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

export function MultiViewPage() {
  const [searchParams] = useSearchParams();
  const { user } = useAuth();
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

  const portIdsParam = useMemo(
    () => parseIdList(searchParams.get('ids') ?? searchParams.get('ports')),
    [searchParams],
  );
  const hostIdsParam = useMemo(() => parseIdList(searchParams.get('hosts')), [searchParams]);

  const [items, setItems] = useState<PortWithHostDto[]>([]);
  const [metrics, setMetrics] = useState<MetricsResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const hasMetricsRef = useRef(false);
  hasMetricsRef.current = metrics !== null;

  const loadTargets = useCallback(async () => {
    setLoading(true);
    try {
      const collected: PortWithHostDto[] = [];
      const seenIfIds = new Set<number>();

      if (hostIdsParam.length > 0) {
        const hostDetails = await Promise.all(
          hostIdsParam.map((id) => hostsApi.detail(id, false).catch(() => null)),
        );
        for (const res of hostDetails) {
          if (!res) continue;
          const hostDto: HostDto = res.host;
          for (const iface of res.host.interfaces) {
            if (!seenIfIds.has(iface.id)) {
              seenIfIds.add(iface.id);
              collected.push({ interface: iface, host: hostDto });
            }
          }
        }
      }

      if (portIdsParam.length > 0) {
        const portResponses = await Promise.all(
          chunkIds(portIdsParam).map((chunk) => hostsApi.portsByIds(chunk, canEdit)),
        );
        for (const res of portResponses) {
          for (const item of res.ports) {
            if (!seenIfIds.has(item.interface.id)) {
              seenIfIds.add(item.interface.id);
              collected.push(item);
            }
          }
        }
      }

      setItems(collected);
    } finally {
      setLoading(false);
    }
  }, [hostIdsParam, portIdsParam, canEdit]);

  const loadMetrics = useCallback(async () => {
    const ids = items.map((item) => item.interface.id);
    if (ids.length === 0) {
      setMetrics(null);
      return;
    }
    if (!hasMetricsRef.current) {
      setMetricsLoading(true);
    }
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const fresh = resolveTimeRange(fromExpr, toExpr, nowSec);
      const reqFrom = fresh ? String(fresh.from) : fromExpr;
      const reqTo = fresh ? String(fresh.to) : toExpr;
      const chunks = chunkIds(ids);
      const responses = await Promise.all(
        chunks.map((chunk) => metricsApi.getBatchMetrics(chunk, reqFrom, reqTo)),
      );
      const first = responses[0];
      if (!first) {
        setMetrics(null);
        return;
      }
      const mergedSeries: MetricsResponseDto['series'] = {};
      for (const res of responses) {
        Object.assign(mergedSeries, res.series);
      }
      setMetrics({
        ...first,
        series: mergedSeries,
      });
    } finally {
      setMetricsLoading(false);
    }
  }, [items, fromExpr, toExpr]);

  useEffect(() => {
    void loadTargets();
  }, [loadTargets]);

  useEffect(() => {
    if (items.length > 0) {
      void loadMetrics();
    }
  }, [items, loadMetrics, refreshTick]);

  const isSinglePort = items.length === 1 && hostIdsParam.length === 0;
  const singleItem = isSinglePort ? items[0] : null;
  const groupByHost = hostIdsParam.length > 0;

  const groupedByHost = useMemo(() => {
    const map = new Map<number, { host: HostDto; ports: InterfaceDto[] }>();
    for (const item of items) {
      const existing = map.get(item.host.id);
      if (existing) {
        existing.ports.push(item.interface);
      } else {
        map.set(item.host.id, { host: item.host, ports: [item.interface] });
      }
    }
    return Array.from(map.values());
  }, [items]);

  return (
    <div className="min-h-full flex flex-col">
      <ZabbixTimeBar />

      <div className="p-4 sm:p-6 space-y-4 max-w-7xl w-full mx-auto">
        {loading && items.length === 0 ? (
          <div className="text-sm text-slate-500">{t('common.loading')}</div>
        ) : items.length === 0 ? (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 text-center text-sm text-slate-500">
            {t('multiView.empty')}
          </div>
        ) : (
          <>
            <header className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-wrap items-center justify-between gap-3">
              {singleItem ? (
                <div className="space-y-1">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                      {singleItem.host.hostname}
                    </h1>
                    <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                      {singleItem.host.ip}
                    </span>
                    <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-xs text-slate-600 dark:text-slate-300">
                      {singleItem.host.groupName}
                    </span>
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {t('multiView.portTitle')}
                    {metrics && (
                      <span className="ml-3">
                        {t('host.resolution')}: <strong className="font-mono">{metrics.resolution}</strong>
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3">
                  <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                    {t('multiView.multiTitle', { count: items.length })}
                  </h1>
                  {metrics && (
                    <span className="text-xs text-slate-500 dark:text-slate-400">
                      {t('host.resolution')}: <strong className="font-mono">{metrics.resolution}</strong>
                    </span>
                  )}
                </div>
              )}

              {singleItem && (
                <Link
                  to={`/hosts/${singleItem.host.id}`}
                  className="rounded border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {t('multiView.backToHost')}
                </Link>
              )}
            </header>

            {groupByHost ? (
              <div className="space-y-6">
                {groupedByHost.map(({ host, ports }) => {
                  const isHeavyOlt =
                    ports.length > HEAVY_OLT_INTERFACE_THRESHOLD &&
                    ports.some((p) => !isVirtualOnuInterface(p));
                  return (
                  <section
                    key={host.id}
                    className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white/60 dark:bg-slate-900/50 p-4 mb-6 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200 dark:border-slate-800">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <span
                          className={`h-2.5 w-2.5 rounded-full ${
                            host.status === 'UP'
                              ? 'bg-emerald-500'
                              : host.status === 'DOWN'
                                ? 'bg-red-500'
                                : 'bg-slate-400'
                          }`}
                        />
                        <Link
                          to={`/hosts/${host.id}`}
                          className="text-sm font-semibold text-slate-900 dark:text-slate-100 hover:text-emerald-600 dark:hover:text-emerald-400"
                        >
                          {host.hostname}
                        </Link>
                        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
                          {host.ip}
                        </span>
                        <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] text-slate-600 dark:text-slate-300">
                          {host.groupName}
                        </span>
                      </div>
                      <span className="rounded bg-slate-100 dark:bg-slate-800 px-2 py-0.5 text-[11px] font-mono text-slate-600 dark:text-slate-300">
                        {t('multiView.portsCount', { count: ports.length })}
                      </span>
                    </div>

                    <div className={`grid ${gridColumnsClass(gridColumns)} gap-4`}>
                      {ports.map((iface) => (
                        <PortGraphCard
                          key={iface.id}
                          iface={iface}
                          hostname={host.hostname}
                          series={metrics?.series[String(iface.id)]}
                          resolution={metrics?.resolution ?? '1m'}
                          fromTs={metrics?.from ?? resolvedFrom}
                          toTs={metrics?.to ?? resolvedTo}
                          showPeaks={showPeaks}
                          showInterpolatedPoints={showInterpolatedPoints}
                          syncTooltips={syncTooltips}
                          isFiveMinPoll={isHeavyOlt && isVirtualOnuInterface(iface)}
                          isLoading={metricsLoading}
                          isHighlighted={false}
                          onSelectRange={zoomToTimestamps}
                          onDoubleClick={canZoomBack ? zoomBack : zoomOut}
                        />
                      ))}
                    </div>
                  </section>
                  );
                })}
              </div>
            ) : (
              <div className={`grid ${isSinglePort ? 'grid-cols-1' : gridColumnsClass(gridColumns)} gap-4`}>
                {items.map(({ interface: iface, host }) => (
                  <div key={iface.id} className="space-y-1">
                    {!isSinglePort && (
                      <div className="flex items-center justify-between px-1 text-xs text-slate-500 dark:text-slate-400">
                        <Link
                          to={`/hosts/${host.id}`}
                          className="font-medium text-slate-700 dark:text-slate-200 hover:text-emerald-600 dark:hover:text-emerald-400"
                        >
                          {host.hostname} <span className="font-mono text-[11px]">({host.ip})</span>
                        </Link>
                        <span>{host.groupName}</span>
                      </div>
                    )}
                    <PortGraphCard
                      iface={iface}
                      hostname={host.hostname}
                      series={metrics?.series[String(iface.id)]}
                      resolution={metrics?.resolution ?? '1m'}
                      fromTs={metrics?.from ?? resolvedFrom}
                      toTs={metrics?.to ?? resolvedTo}
                      showPeaks={showPeaks}
                      showInterpolatedPoints={showInterpolatedPoints}
                      syncTooltips={syncTooltips}
                      isLoading={metricsLoading}
                      isHighlighted={false}
                      onSelectRange={zoomToTimestamps}
                      onDoubleClick={canZoomBack ? zoomBack : zoomOut}
                    />
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
