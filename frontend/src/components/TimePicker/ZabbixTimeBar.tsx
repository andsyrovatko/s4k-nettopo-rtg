import { useEffect, useRef, useState } from 'react';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  ZoomOut,
} from 'lucide-react';
import { useTimeRange, type RefreshIntervalSec } from '../../context/TimeRangeContext';
import { useI18n } from '../../i18n/I18nContext';
import { formatDateTimeLocal } from '../../utils/format';
import { RelativeDatePopover } from './RelativeDatePopover';

const PRESETS: Array<{ from: string; key: string }> = [
  { from: 'now-1h', key: '1h' },
  { from: 'now-6h', key: '6h' },
  { from: 'now-24h', key: '24h' },
  { from: 'now-7d', key: '7d' },
  { from: 'now-30d', key: '30d' },
  { from: 'now-1y', key: '1y' },
];

export function ZabbixTimeBar() {
  const { t } = useI18n();
  const {
    fromExpr,
    toExpr,
    resolvedFrom,
    resolvedTo,
    isLive,
    refreshIntervalSec,
    showPeaks,
    showInterpolatedPoints,
    syncTooltips,
    gridColumns,
    setRange,
    zoomOut,
    step,
    snapToNow,
    setRefreshIntervalSec,
    toggleShowPeaks,
    toggleShowInterpolatedPoints,
    toggleSyncTooltips,
    setGridColumns,
    triggerRefresh,
  } = useTimeRange();

  const [popoverOpen, setPopoverOpen] = useState(false);
  const popoverContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!popoverOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (
        popoverContainerRef.current &&
        !popoverContainerRef.current.contains(e.target as Node)
      ) {
        setPopoverOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPopoverOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [popoverOpen]);

  const rangeLabel = isLive
    ? `${fromExpr} → ${toExpr}`
    : `${formatDateTimeLocal(resolvedFrom)} — ${formatDateTimeLocal(resolvedTo)}`;

  return (
    <div
      ref={popoverContainerRef}
      className="sticky top-0 z-30 relative border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur"
    >
      <div className="px-3 md:px-4 py-2 flex items-center md:flex-wrap justify-between gap-2 overflow-x-auto md:overflow-visible">
        {/* Quick Presets */}
        <div className="flex items-center gap-1 shrink-0">
          {PRESETS.map((preset) => {
            const active = fromExpr === preset.from && toExpr === 'now';
            return (
              <button
                key={preset.key}
                type="button"
                onClick={() => setRange(preset.from, 'now')}
                className={`rounded px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                {t(`timePicker.presets.${preset.key}`)}
              </button>
            );
          })}
        </div>

        {/* Step / Zoom / Popover / Peaks / Columns / Refresh */}
        <div className="flex items-center md:flex-wrap gap-1.5 shrink-0">
          <div className="flex items-center rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0">
            <button
              type="button"
              onClick={() => step(-1)}
              title={t('timePicker.stepBack')}
              className="p-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setPopoverOpen((v) => !v)}
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono whitespace-nowrap text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 border-x border-slate-200 dark:border-slate-700"
            >
              <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              <span>{rangeLabel}</span>
            </button>

            <button
              type="button"
              onClick={() => step(1)}
              disabled={isLive}
              title={t('timePicker.stepForward')}
              className="p-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-40"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={zoomOut}
            title={t('timePicker.zoomOut')}
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 shrink-0"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>

          {!isLive && (
            <button
              type="button"
              onClick={snapToNow}
              className="rounded-md bg-blue-600 hover:bg-blue-700 text-white px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0"
            >
              {t('timePicker.now')}
            </button>
          )}

          <button
            type="button"
            onClick={toggleShowPeaks}
            title={t('timePicker.peaksTooltip')}
            className={`rounded-md border px-2 py-1 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              showPeaks
                ? 'border-emerald-500/50 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                : 'border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {showPeaks ? t('timePicker.peaksOn') : t('timePicker.peaksOff')}
          </button>

          <button
            type="button"
            onClick={toggleShowInterpolatedPoints}
            title={t('timePicker.interpolatedPointsTooltip')}
            className={`rounded-md border px-2 py-1 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              showInterpolatedPoints
                ? 'border-amber-500/50 bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300'
                : 'border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {showInterpolatedPoints
              ? t('timePicker.interpolatedPointsOn')
              : t('timePicker.interpolatedPointsOff')}
          </button>

          <button
            type="button"
            onClick={toggleSyncTooltips}
            aria-pressed={syncTooltips}
            title={t('timePicker.syncTooltipsTooltip')}
            className={`rounded-md border px-2 py-1 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              syncTooltips
                ? 'border-blue-500/50 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                : 'border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            {syncTooltips ? t('timePicker.syncTooltipsOn') : t('timePicker.syncTooltipsOff')}
          </button>

          {/* Grid Columns (1 | 2 | 3) — desktop only */}
          <div
            className="hidden md:flex items-center rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0"
            title={t('timePicker.columnsTitle')}
          >
            {([1, 2, 3] as const).map((cols) => (
              <button
                key={cols}
                type="button"
                onClick={() => setGridColumns(cols)}
                className={`px-2 py-1 text-xs font-mono transition-colors ${
                  gridColumns === cols
                    ? 'bg-emerald-600 text-white font-semibold'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {cols}
              </button>
            ))}
          </div>

          <div className="flex items-center rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden shrink-0">
            <select
              value={refreshIntervalSec}
              onChange={(e) => setRefreshIntervalSec(Number(e.target.value) as RefreshIntervalSec)}
              className="bg-transparent px-2 py-1 text-xs text-slate-700 dark:text-slate-200 focus:outline-none"
            >
              <option value={0}>{t('timePicker.refreshOff')}</option>
              <option value={15}>15s</option>
              <option value={30}>30s</option>
              <option value={60}>60s</option>
              <option value={300}>5m</option>
            </select>
            <button
              type="button"
              onClick={triggerRefresh}
              title={t('timePicker.refresh')}
              className="p-1.5 border-l border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {popoverOpen && (
        <RelativeDatePopover
          fromExpr={fromExpr}
          toExpr={toExpr}
          resolvedFrom={resolvedFrom}
          resolvedTo={resolvedTo}
          onApply={(f, to) => setRange(f, to)}
          onClose={() => setPopoverOpen(false)}
        />
      )}
    </div>
  );
}
