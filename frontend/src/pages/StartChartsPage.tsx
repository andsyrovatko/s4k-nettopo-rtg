import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  Check,
  Download,
  Lock,
  Pencil,
  SlidersHorizontal,
  Trash2,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import {
  canToggleStartChartsLock,
  compareUsersByHierarchy,
  resolveTimeRange,
  type MetricsResponseDto,
  type StartChartDto,
  type StartChartExportItemDto,
  type StartChartsImportMode,
  type StartChartsImportSkippedItemDto,
  type UserDto,
} from '@nettopo-rtg/shared';
import { adminApi, metricsApi, startChartsApi } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useStartCharts } from '../context/StartChartsContext';
import { gridColumnsClass, useTimeRange } from '../context/TimeRangeContext';
import { useI18n } from '../i18n/I18nContext';
import { ZabbixTimeBar } from '../components/TimePicker/ZabbixTimeBar';
import { PortGraphCard } from '../components/Charts/PortGraphCard';

export function StartChartsPage() {
  const { t } = useI18n();
  const { user } = useAuth();
  const {
    charts,
    loading: chartsLoading,
    editMode,
    setEditMode,
    targetUserId,
    setTargetUserId,
    targetUser,
    isTargetSelf,
    isLockedForEditing,
    toggleStartPort,
    updateChartTitle,
    importStartCharts,
  } = useStartCharts();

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

  const [metrics, setMetrics] = useState<MetricsResponseDto | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(false);
  const [editingTitleId, setEditingTitleId] = useState<number | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const [manageableUsers, setManageableUsers] = useState<UserDto[]>([]);

  const [exporting, setExporting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<StartChartsImportMode>('append');
  const [importItems, setImportItems] = useState<StartChartExportItemDto[] | null>(null);
  const [importParseError, setImportParseError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [bannerMsg, setBannerMsg] = useState<{
    ok: boolean;
    text: string;
    skippedItems?: StartChartsImportSkippedItemDto[];
  } | null>(null);

  const hasMetricsRef = useRef(false);
  hasMetricsRef.current = metrics !== null;

  useEffect(() => {
    return () => {
      setEditMode(false);
      setTargetUserId(null);
    };
  }, [setEditMode, setTargetUserId]);

  const canManageOthers = user?.role === 'admin' || user?.role === 'superadmin';

  useEffect(() => {
    if (!canManageOthers || !user) {
      setManageableUsers([]);
      return;
    }
    let cancelled = false;
    void adminApi
      .listUsers()
      .then((res) => {
        if (cancelled) return;
        const lower = res.users
          .filter((candidate) => canToggleStartChartsLock(user, candidate))
          .sort(compareUsersByHierarchy);
        setManageableUsers(lower);
      })
      .catch(() => {
        if (!cancelled) {
          setManageableUsers([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canManageOthers, user]);

  useEffect(() => {
    if (!importOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setImportOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [importOpen]);

  const loadMetrics = useCallback(async () => {
    const ids = charts.map((c) => c.interfaceId);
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
      const res = await metricsApi.getBatchMetrics(ids, reqFrom, reqTo);
      setMetrics(res);
    } finally {
      setMetricsLoading(false);
    }
  }, [charts, fromExpr, toExpr]);

  useEffect(() => {
    if (charts.length > 0) {
      void loadMetrics();
    } else {
      setMetrics(null);
    }
  }, [charts, loadMetrics, refreshTick]);

  const selectedManageableUser = useMemo(
    () => manageableUsers.find((u) => u.id === targetUserId) ?? null,
    [manageableUsers, targetUserId],
  );

  const effectiveTargetUsername =
    targetUser?.username ?? selectedManageableUser?.username ?? user?.username ?? 'user';
  const effectiveTargetFullName =
    targetUser?.fullName ?? selectedManageableUser?.fullName ?? '';
  const effectiveTargetLocked =
    targetUser?.startChartsLocked ?? selectedManageableUser?.startChartsLocked ?? false;

  const startEditingTitle = (chart: StartChartDto) => {
    if (isLockedForEditing) return;
    setEditingTitleId(chart.interfaceId);
    setTitleDraft(chart.customTitle ?? '');
  };

  const saveTitle = async (interfaceId: number) => {
    if (isLockedForEditing) return;
    await updateChartTitle(interfaceId, titleDraft.trim() || null);
    setEditingTitleId(null);
  };

  const handleTargetUserChange = (rawVal: string) => {
    setEditingTitleId(null);
    setBannerMsg(null);
    if (!rawVal) {
      setTargetUserId(null);
      return;
    }
    const parsed = Number.parseInt(rawVal, 10);
    setTargetUserId(Number.isFinite(parsed) && parsed > 0 ? parsed : null);
  };

  const handleExport = async () => {
    setBannerMsg(null);
    setExporting(true);
    try {
      const payload = await startChartsApi.exportJson(
        !isTargetSelf && targetUserId !== null ? targetUserId : undefined,
      );
      const safeUsername = payload.username.replace(/[^a-zA-Z0-9._-]/g, '_');
      const dateStr = new Date().toISOString().slice(0, 10);
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `start-charts-${safeUsername}-${dateStr}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
    } catch (err) {
      setBannerMsg({
        ok: false,
        text: err instanceof Error ? err.message : t('common.error'),
      });
    } finally {
      setExporting(false);
    }
  };

  const openImportModal = () => {
    setImportItems(null);
    setImportParseError(null);
    setImportMode('append');
    setImportOpen(true);
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setImportItems(null);
    setImportParseError(null);
    if (!file) {
      return;
    }
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { charts?: unknown }).charts)
          ? (parsed as { charts: unknown[] }).charts
          : null;

      if (!rawList) {
        setImportParseError(t('startCharts.importInvalidJson'));
        return;
      }

      const normalized: StartChartExportItemDto[] = rawList
        .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
        .map((entry, idx) => ({
          hostname: typeof entry.hostname === 'string' ? entry.hostname : '',
          if_name:
            typeof entry.if_name === 'string'
              ? entry.if_name
              : typeof entry.ifName === 'string'
                ? entry.ifName
                : null,
          if_index:
            typeof entry.if_index === 'number'
              ? entry.if_index
              : typeof entry.ifIndex === 'number'
                ? entry.ifIndex
                : 0,
          display_order:
            typeof entry.display_order === 'number'
              ? entry.display_order
              : typeof entry.displayOrder === 'number'
                ? entry.displayOrder
                : idx,
          ...(typeof entry.custom_title === 'string'
            ? { custom_title: entry.custom_title }
            : typeof entry.customTitle === 'string'
              ? { custom_title: entry.customTitle }
              : {}),
        }));

      setImportItems(normalized);
    } catch {
      setImportParseError(t('startCharts.importInvalidJson'));
    }
  };

  const handleImportSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!importItems) return;
    setImporting(true);
    setImportParseError(null);
    try {
      const summary = await importStartCharts(importMode, importItems);
      setImportOpen(false);
      setBannerMsg({
        ok: true,
        text: t('startCharts.importSummary', {
          imported: summary.imported,
          skipped: summary.skipped,
        }),
        skippedItems: summary.skippedItems,
      });
    } catch (err) {
      setImportParseError(err instanceof Error ? err.message : t('common.error'));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="min-h-full flex flex-col">
      <ZabbixTimeBar />

      <div className="p-4 sm:p-6 space-y-4 max-w-7xl w-full mx-auto">
        <header className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              {t('startCharts.title')}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {isLockedForEditing
                ? t('startCharts.lockedNotice')
                : editMode
                  ? t('startCharts.editModeHint')
                  : t('startCharts.subtitle')}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {manageableUsers.length > 0 && (
              <div className="flex items-center gap-1.5">
                <label className="text-xs text-slate-500 dark:text-slate-400">
                  {t('startCharts.targetUserLabel')}:
                </label>
                <select
                  value={targetUserId ?? ''}
                  onChange={(e) => handleTargetUserChange(e.target.value)}
                  className="rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-100 max-w-full sm:max-w-[260px]"
                >
                  <option value="">{t('startCharts.myStartCharts')}</option>
                  {manageableUsers.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.username}
                      {candidate.fullName ? ` (${candidate.fullName})` : ''} · {t(`roles.${candidate.role}`)}
                      {candidate.startChartsLocked ? ' 🔒' : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExport()}
              className="flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t('startCharts.exportJson')}</span>
            </button>

            {!isLockedForEditing && (
              <>
                <button
                  type="button"
                  onClick={openImportModal}
                  className="flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{t('startCharts.importJson')}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setEditMode(!editMode)}
                  className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                    editMode
                      ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                      : 'border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" />
                  <span>{editMode ? t('startCharts.doneEditing') : t('startCharts.editButton')}</span>
                </button>
              </>
            )}
          </div>
        </header>

        {!isTargetSelf && (
          <div className="rounded-lg border border-blue-200 dark:border-blue-900/70 bg-blue-50/70 dark:bg-blue-950/30 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-blue-900 dark:text-blue-200">
            <div className="flex items-center gap-2 flex-wrap">
              <UserCheck className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
              <span className="font-medium">
                {t('startCharts.editingForBanner', {
                  user: effectiveTargetFullName
                    ? `${effectiveTargetUsername} (${effectiveTargetFullName})`
                    : effectiveTargetUsername,
                })}
              </span>
              {effectiveTargetLocked && (
                <span className="inline-flex items-center gap-1 rounded bg-indigo-100 dark:bg-indigo-950/70 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                  <Lock className="w-3 h-3" />
                  {t('startCharts.userLockedTag')}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => handleTargetUserChange('')}
              className="rounded border border-blue-300 dark:border-blue-800 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-950"
            >
              {t('startCharts.backToMine')}
            </button>
          </div>
        )}

        {isLockedForEditing && (
          <div className="rounded-lg border border-amber-200 dark:border-amber-900/70 bg-amber-50/70 dark:bg-amber-950/30 px-4 py-2.5 flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200">
            <Lock className="w-4 h-4 shrink-0" />
            <span>{t('startCharts.lockedNotice')}</span>
          </div>
        )}

        {bannerMsg && (
          <div
            className={`rounded-lg border px-4 py-2.5 flex items-start justify-between gap-3 text-xs ${
              bannerMsg.ok
                ? 'border-emerald-200 dark:border-emerald-900/70 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-200'
                : 'border-red-200 dark:border-red-900/70 bg-red-50/70 dark:bg-red-950/30 text-red-700 dark:text-red-300'
            }`}
          >
            <div className="space-y-1">
              <p className="font-medium">{bannerMsg.text}</p>
              {bannerMsg.skippedItems && bannerMsg.skippedItems.length > 0 && (
                <ul className="list-disc list-inside text-[11px] opacity-90 font-mono">
                  {bannerMsg.skippedItems.slice(0, 8).map((s, idx) => (
                    <li key={`${s.hostname}-${s.if_index}-${idx}`}>
                      {s.hostname || '?'} · {s.if_name ?? `#${s.if_index}`} ({s.reason})
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <button
              type="button"
              onClick={() => setBannerMsg(null)}
              className="p-0.5 rounded opacity-70 hover:opacity-100"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {chartsLoading ? (
          <div className="text-sm text-slate-500">{t('common.loading')}</div>
        ) : charts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-8 text-center space-y-3">
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {isLockedForEditing ? t('startCharts.emptyReadOnly') : t('startCharts.empty')}
            </p>
            {!editMode && !isLockedForEditing && (
              <button
                type="button"
                onClick={() => setEditMode(true)}
                className="rounded-md bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-medium"
              >
                {t('startCharts.editButton')}
              </button>
            )}
          </div>
        ) : (
          <div className={`grid ${gridColumnsClass(gridColumns)} gap-4`}>
            {charts.map((chart) => {
              const portLabel =
                chart.interface.ifName ||
                chart.interface.ifDescr ||
                `#${chart.interface.ifIndex}`;
              const desc = chart.interface.customAlias ?? chart.interface.ifAlias;
              const fallbackTitle = `${chart.host.hostname} • ${portLabel}${desc ? ` — ${desc}` : ''}`;
              const isEditing = !isLockedForEditing && editingTitleId === chart.interfaceId;

              return (
                <div key={chart.interfaceId} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 px-1">
                    {isEditing ? (
                      <div className="flex items-center gap-1.5 flex-1">
                        <input
                          type="text"
                          value={titleDraft}
                          onChange={(e) => setTitleDraft(e.target.value)}
                          placeholder={fallbackTitle}
                          className="flex-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => void saveTitle(chart.interfaceId)}
                          className="p-1 rounded bg-emerald-600 text-white hover:bg-emerald-700"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingTitleId(null)}
                          className="p-1 rounded border border-slate-300 dark:border-slate-700 text-slate-500"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="min-w-0 flex-1 flex items-center gap-2">
                          <Link
                            to={`/hosts/${chart.host.id}`}
                            className="text-xs font-semibold text-slate-800 dark:text-slate-100 hover:text-emerald-600 dark:hover:text-emerald-400 truncate"
                          >
                            {chart.customTitle || fallbackTitle}
                          </Link>
                        </div>
                        {!isLockedForEditing && (
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => startEditingTitle(chart)}
                              title={t('startCharts.editCustomTitle')}
                              className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            {editMode && (
                              <button
                                type="button"
                                onClick={() => void toggleStartPort(chart.interfaceId)}
                                title={t('startCharts.remove')}
                                className="p-1 rounded text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <PortGraphCard
                    iface={chart.interface}
                    hostname={chart.host.hostname}
                    series={metrics?.series[String(chart.interfaceId)]}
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
              );
            })}
          </div>
        )}
      </div>

      {importOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setImportOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                {t('startCharts.importModalTitle')}
              </h2>
              <button
                type="button"
                onClick={() => setImportOpen(false)}
                className="p-1 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleImportSubmit(e)} className="space-y-4">
              <div>
                <label className="block text-xs text-slate-600 dark:text-slate-300 mb-1.5">
                  {t('startCharts.importFileLabel')}
                </label>
                <input
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => void handleFileChange(e)}
                  className="block w-full text-xs text-slate-600 dark:text-slate-300 file:mr-3 file:rounded-md file:border file:border-slate-300 dark:file:border-slate-700 file:bg-slate-50 dark:file:bg-slate-800 file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-slate-700 dark:file:text-slate-200 hover:file:bg-slate-100 dark:hover:file:bg-slate-700"
                />
              </div>

              <div className="space-y-2">
                <div className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  {t('startCharts.importModeLabel')}
                </div>
                <label className="flex items-start gap-2 rounded-md border border-slate-200 dark:border-slate-800 p-2.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <input
                    type="radio"
                    name="importMode"
                    value="append"
                    checked={importMode === 'append'}
                    onChange={() => setImportMode('append')}
                    className="mt-0.5 text-emerald-600 focus:ring-emerald-500"
                  />
                  <div className="text-xs">
                    <div className="font-medium text-slate-800 dark:text-slate-100">
                      {t('startCharts.importModeAppend')}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t('startCharts.importModeAppendHint')}
                    </div>
                  </div>
                </label>
                <label className="flex items-start gap-2 rounded-md border border-slate-200 dark:border-slate-800 p-2.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40">
                  <input
                    type="radio"
                    name="importMode"
                    value="replace"
                    checked={importMode === 'replace'}
                    onChange={() => setImportMode('replace')}
                    className="mt-0.5 text-emerald-600 focus:ring-emerald-500"
                  />
                  <div className="text-xs">
                    <div className="font-medium text-slate-800 dark:text-slate-100">
                      {t('startCharts.importModeReplace')}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {t('startCharts.importModeReplaceHint')}
                    </div>
                  </div>
                </label>
              </div>

              {importItems && (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">
                  {t('startCharts.importPreviewCount', { count: importItems.length })}
                </p>
              )}

              {importParseError && (
                <p className="text-xs text-red-600 dark:text-red-400">{importParseError}</p>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="rounded border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  {t('host.cancel')}
                </button>
                <button
                  type="submit"
                  disabled={!importItems || importing}
                  className="rounded bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white px-4 py-1.5 text-xs font-medium"
                >
                  {t('startCharts.importConfirm')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
