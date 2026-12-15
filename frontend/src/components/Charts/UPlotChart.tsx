import { useEffect, useMemo, useRef } from 'react';
import uPlot from 'uplot';
import type { MetricResolution, MetricSeriesDto } from '@nettopo-rtg/shared';
import { useTheme } from '../../theme/ThemeContext';
import { useI18n } from '../../i18n/I18nContext';
import { formatBps } from '../../utils/format';

interface UPlotChartProps {
  series: MetricSeriesDto;
  resolution: MetricResolution;
  showPeaks: boolean;
  showInterpolatedPoints?: boolean;
  syncTooltips?: boolean;
  spanGaps?: boolean;
  xMin?: number;
  xMax?: number;
  onSelectRange: (fromTs: number, toTs: number) => void;
  onDoubleClick: () => void;
}

interface SharedHoverState {
  activeChartId: number | null;
  activeTs: number | null;
  activeTop: number;
  allTooltips: boolean;
}

interface SyncChartHandle {
  id: number;
  applyHoverState: (state: SharedHoverState) => void;
}

let nextChartId = 1;
const syncRegistry = new Map<number, SyncChartHandle>();
const sharedHoverState: SharedHoverState = {
  activeChartId: null,
  activeTs: null,
  activeTop: 24,
  allTooltips: false,
};

function notifyAllCharts(): void {
  for (const handle of syncRegistry.values()) {
    handle.applyHoverState(sharedHoverState);
  }
}

function setGlobalAllTooltips(enabled: boolean): void {
  if (sharedHoverState.allTooltips === enabled) {
    return;
  }
  sharedHoverState.allTooltips = enabled;
  notifyAllCharts();
}

function updateActiveHover(chartId: number, ts: number, top: number): void {
  sharedHoverState.activeChartId = chartId;
  sharedHoverState.activeTs = ts;
  sharedHoverState.activeTop = top;
  notifyAllCharts();
}

function clearActiveHover(chartId?: number): void {
  if (chartId !== undefined && sharedHoverState.activeChartId !== chartId) {
    return;
  }
  if (sharedHoverState.activeChartId === null && sharedHoverState.activeTs === null) {
    return;
  }
  sharedHoverState.activeChartId = null;
  sharedHoverState.activeTs = null;
  notifyAllCharts();
}

const RESOLUTION_SECONDS: Record<MetricResolution, number> = {
  '1m': 60,
  '5m': 300,
  '30m': 1800,
  '2h': 7200,
  '1d': 86400,
};

function formatTooltipTimestamp(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function findClosestIndex(tsArr: number[], targetTs: number): number | null {
  const len = tsArr.length;
  if (len === 0) {
    return null;
  }
  if (len === 1 || targetTs <= tsArr[0]!) {
    return 0;
  }
  if (targetTs >= tsArr[len - 1]!) {
    return len - 1;
  }

  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const midVal = tsArr[mid]!;
    if (midVal === targetTs) {
      return mid;
    }
    if (midVal < targetTs) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const prevIdx = Math.max(0, hi);
  const nextIdx = Math.min(len - 1, lo);
  return Math.abs(targetTs - tsArr[prevIdx]!) <= Math.abs(tsArr[nextIdx]! - targetTs)
    ? prevIdx
    : nextIdx;
}

interface PreparedSeriesData {
  ts: number[];
  inAvg: (number | null)[];
  outAvg: (number | null)[];
  inMax: (number | null)[];
  outMax: (number | null)[];
  interpolated: boolean[];
}

function prepareSeriesData(series: MetricSeriesDto, resolution: MetricResolution): PreparedSeriesData {
  if (resolution !== '1m' || series.ts.length === 0) {
    return {
      ts: series.ts,
      inAvg: series.inAvg,
      outAvg: series.outAvg,
      inMax: series.inMax,
      outMax: series.outMax,
      interpolated: new Array<boolean>(series.ts.length).fill(false),
    };
  }

  const ts: number[] = [];
  const inAvg: (number | null)[] = [];
  const outAvg: (number | null)[] = [];
  const inMax: (number | null)[] = [];
  const outMax: (number | null)[] = [];
  const interpolated: boolean[] = [];

  for (let i = 0; i < series.ts.length; i += 1) {
    const currTs = series.ts[i]!;
    const currIn = series.inAvg[i] ?? null;
    const currOut = series.outAvg[i] ?? null;
    const currInMax = series.inMax[i] ?? null;
    const currOutMax = series.outMax[i] ?? null;

    // Case A: explicit null flanked by valid samples at i-1 and i+1
    if (
      currIn === null &&
      currOut === null &&
      i > 0 &&
      i < series.ts.length - 1
    ) {
      const prevIn = series.inAvg[i - 1] ?? null;
      const nextIn = series.inAvg[i + 1] ?? null;
      const prevOut = series.outAvg[i - 1] ?? null;
      const nextOut = series.outAvg[i + 1] ?? null;
      const prevTs = series.ts[i - 1]!;
      const nextTs = series.ts[i + 1]!;

      if (
        prevIn !== null &&
        nextIn !== null &&
        prevOut !== null &&
        nextOut !== null &&
        nextTs - prevTs <= 180
      ) {
        const interpIn = Math.round((prevIn + nextIn) / 2);
        const interpOut = Math.round((prevOut + nextOut) / 2);
        ts.push(currTs);
        inAvg.push(interpIn);
        outAvg.push(interpOut);
        inMax.push(interpIn);
        outMax.push(interpOut);
        interpolated.push(true);
        continue;
      }
    }

    // Case B: two valid points separated by 120s (single missed 60s sample)
    if (i > 0 && currIn !== null && currOut !== null) {
      const prevTs = ts[ts.length - 1];
      const prevIn = inAvg[inAvg.length - 1] ?? null;
      const prevOut = outAvg[outAvg.length - 1] ?? null;
      if (
        prevTs !== undefined &&
        currTs - prevTs === 120 &&
        prevIn !== null &&
        prevOut !== null
      ) {
        const interpIn = Math.round((prevIn + currIn) / 2);
        const interpOut = Math.round((prevOut + currOut) / 2);
        ts.push(prevTs + 60);
        inAvg.push(interpIn);
        outAvg.push(interpOut);
        inMax.push(interpIn);
        outMax.push(interpOut);
        interpolated.push(true);
      }
    }

    ts.push(currTs);
    inAvg.push(currIn);
    outAvg.push(currOut);
    inMax.push(currInMax);
    outMax.push(currOutMax);
    interpolated.push(false);
  }

  return { ts, inAvg, outAvg, inMax, outMax, interpolated };
}

function escapeTooltipHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createIsolatedPointsConfig(spanGaps: boolean): uPlot.Series.Points {
  return {
    show: false,
    size: 6,
    filter: (u, seriesIdx) => {
      const vals = u.data[seriesIdx];
      if (!vals || vals.length === 0) {
        return null;
      }
      if (spanGaps) {
        let singleIdx: number | null = null;
        for (let idx = 0; idx < vals.length; idx += 1) {
          if (vals[idx] != null) {
            if (singleIdx !== null) {
              return null;
            }
            singleIdx = idx;
          }
        }
        return singleIdx !== null ? [singleIdx] : null;
      }

      const isolated: number[] = [];
      for (let idx = 0; idx < vals.length; idx += 1) {
        if (vals[idx] == null) {
          continue;
        }
        const prevIsNull = idx === 0 || vals[idx - 1] == null;
        const nextIsNull = idx === vals.length - 1 || vals[idx + 1] == null;
        if (prevIsNull && nextIsNull) {
          isolated.push(idx);
        }
      }
      return isolated.length > 0 ? isolated : null;
    },
  };
}

export function UPlotChart({
  series,
  resolution,
  showPeaks,
  showInterpolatedPoints = true,
  syncTooltips = false,
  spanGaps = false,
  xMin,
  xMax,
  onSelectRange,
  onDoubleClick,
}: UPlotChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const syncTooltipsRef = useRef(syncTooltips);
  syncTooltipsRef.current = syncTooltips;
  const onSelectRef = useRef(onSelectRange);
  const onDblClickRef = useRef(onDoubleClick);
  onSelectRef.current = onSelectRange;
  onDblClickRef.current = onDoubleClick;

  const { chartTokens } = useTheme();
  const { t } = useI18n();

  const includePeaks = showPeaks && resolution !== '1m';
  const prepared = useMemo(() => prepareSeriesData(series, resolution), [series, resolution]);
  const statusSpans = series.statusSpans ?? [];
  const hasRenderableData = prepared.ts.length > 0 || statusSpans.length > 0;

  useEffect(() => {
    setGlobalAllTooltips(syncTooltips);
  }, [syncTooltips]);

  useEffect(() => {
    const el = containerRef.current;
    const tooltipEl = tooltipRef.current;
    if (!el || !hasRenderableData) {
      return;
    }

    const chartId = nextChartId++;
    sharedHoverState.allTooltips = syncTooltipsRef.current;

    const width = Math.max(300, el.clientWidth);
    const height = 190;

    const plotTs =
      prepared.ts.length > 0
        ? prepared.ts
        : [statusSpans[0]!.from, statusSpans[statusSpans.length - 1]!.to];
    const plotInAvg =
      prepared.ts.length > 0 ? prepared.inAvg : ([null, null] as (number | null)[]);
    const plotOutAvg =
      prepared.ts.length > 0 ? prepared.outAvg : ([null, null] as (number | null)[]);
    const plotInMax =
      prepared.ts.length > 0 ? prepared.inMax : ([null, null] as (number | null)[]);
    const plotOutMax =
      prepared.ts.length > 0 ? prepared.outMax : ([null, null] as (number | null)[]);

    const pointsCfg = createIsolatedPointsConfig(spanGaps);

    const uPlotSeries: uPlot.Series[] = [
      {},
      {
        label: t('chart.inbound'),
        stroke: chartTokens.inStroke,
        fill: chartTokens.inFill,
        width: 1.5,
        spanGaps,
        points: pointsCfg,
      },
      {
        label: t('chart.outbound'),
        stroke: chartTokens.outStroke,
        width: 1.5,
        spanGaps,
        points: pointsCfg,
      },
    ];

    const data: uPlot.AlignedData = [plotTs, plotInAvg, plotOutAvg];

    if (includePeaks) {
      uPlotSeries.push(
        {
          label: t('chart.inPeak'),
          stroke: chartTokens.inPeakStroke,
          width: 1,
          dash: [4, 3],
          spanGaps,
          points: pointsCfg,
        },
        {
          label: t('chart.outPeak'),
          stroke: chartTokens.outPeakStroke,
          width: 1,
          dash: [4, 3],
          spanGaps,
          points: pointsCfg,
        },
      );
      data.push(plotInMax, plotOutMax);
    }

    const hideTooltip = () => {
      if (tooltipEl) {
        tooltipEl.style.display = 'none';
      }
    };

    const inLabel = t('chart.inbound');
    const outLabel = t('chart.outbound');
    const inPeakLabel = t('chart.inPeak');
    const outPeakLabel = t('chart.outPeak');
    const interpolatedLabel = t('chart.interpolated');
    const hostDownLabel = t('chart.hostDownBadge');
    const snmpDownLabel = t('chart.snmpDownBadge');

    const renderTooltip = (u: uPlot, idx: number, left: number, top: number): void => {
      if (!tooltipEl) return;
      const tsVal = u.data[0]?.[idx];
      if (typeof tsVal !== 'number') {
        hideTooltip();
        return;
      }

      const inVal = u.data[1]?.[idx] ?? null;
      const outVal = u.data[2]?.[idx] ?? null;
      const inPeakVal = includePeaks ? (u.data[3]?.[idx] ?? null) : null;
      const outPeakVal = includePeaks ? (u.data[4]?.[idx] ?? null) : null;
      const isInterp = prepared.ts.length > 0 && Boolean(prepared.interpolated[idx]);
      const resolutionSec = RESOLUTION_SECONDS[resolution];
      const bucketStart = tsVal;
      const bucketEnd = tsVal + resolutionSec;
      const overlapsBucket = (s: { from: number; to: number }) =>
        s.from < bucketEnd && (s.to > bucketStart || (s.from === s.to && s.from >= bucketStart));
      const hasHostDown = statusSpans.some((s) => s.status === 'host_down' && overlapsBucket(s));
      const hasSnmpDown =
        !hasHostDown && statusSpans.some((s) => s.status === 'snmp_down' && overlapsBucket(s));

      const rows = [
        `<div class="font-mono text-[10px] text-slate-400 mb-1">${escapeTooltipHtml(formatTooltipTimestamp(tsVal))}</div>`,
        `<div class="flex items-center justify-between gap-3"><span class="flex items-center gap-1"><span class="inline-block w-2 h-2 rounded-full bg-emerald-500"></span>${escapeTooltipHtml(inLabel)}</span><span class="font-mono font-semibold">${escapeTooltipHtml(formatBps(inVal))}</span></div>`,
        `<div class="flex items-center justify-between gap-3"><span class="flex items-center gap-1"><span class="inline-block w-2 h-2 rounded-full bg-blue-500"></span>${escapeTooltipHtml(outLabel)}</span><span class="font-mono font-semibold">${escapeTooltipHtml(formatBps(outVal))}</span></div>`,
      ];
      if (includePeaks) {
        rows.push(
          `<div class="flex items-center justify-between gap-3 text-slate-400"><span>${escapeTooltipHtml(inPeakLabel)}</span><span class="font-mono">${escapeTooltipHtml(formatBps(inPeakVal))}</span></div>`,
          `<div class="flex items-center justify-between gap-3 text-slate-400"><span>${escapeTooltipHtml(outPeakLabel)}</span><span class="font-mono">${escapeTooltipHtml(formatBps(outPeakVal))}</span></div>`,
        );
      }
      if (hasHostDown) {
        rows.push(
          `<div class="mt-1 rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-medium text-red-600 dark:text-red-400">${escapeTooltipHtml(hostDownLabel)}</div>`,
        );
      } else if (hasSnmpDown) {
        rows.push(
          `<div class="mt-1 rounded bg-orange-500/15 px-1.5 py-0.5 text-[10px] font-medium text-orange-600 dark:text-orange-400">${escapeTooltipHtml(snmpDownLabel)}</div>`,
        );
      } else if (isInterp) {
        rows.push(
          `<div class="mt-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-300">${escapeTooltipHtml(interpolatedLabel)}</div>`,
        );
      }
      tooltipEl.innerHTML = rows.join('');
      tooltipEl.style.display = 'block';

      const dpr = window.devicePixelRatio || 1;
      const plotCssWidth = u.over.clientWidth || u.bbox.width / dpr;
      const offsetLeft = u.over.offsetLeft + left;
      const placeLeft = left > plotCssWidth * 0.65;
      tooltipEl.style.left = placeLeft
        ? `${Math.max(4, offsetLeft - tooltipEl.offsetWidth - 12)}px`
        : `${offsetLeft + 12}px`;
      tooltipEl.style.top = `${Math.max(8, Math.min(top, height - 80))}px`;
    };

    const opts: uPlot.Options = {
      width,
      height,
      padding: [10, 12, 0, 12],
      tzDate: (ts) => new Date(ts * 1000),
      cursor: {
        drag: { x: true, y: false, setScale: false },
        points: {
          size: 8,
        },
      },
      select: {
        show: true,
        left: 0,
        top: 0,
        width: 0,
        height: 0,
      },
      scales: {
        x: {
          time: true,
          range: (_u, min, max) => {
            const lo = xMin !== undefined && Number.isFinite(xMin) ? xMin : min;
            const hi = xMax !== undefined && Number.isFinite(xMax) ? xMax : max;
            return lo === hi ? [lo - 30, hi + 30] : [lo, hi];
          },
        },
        y: {
          auto: true,
          range: (_u, min, max) => [Math.min(0, min), Math.max(1000, max * 1.08)],
        },
      },
      axes: [
        {
          stroke: chartTokens.axisStroke,
          grid: { stroke: chartTokens.gridStroke, width: 1 },
          ticks: { stroke: chartTokens.gridStroke, width: 1 },
          font: '11px ui-sans-serif, system-ui, sans-serif',
          incrs: [
            60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 172800, 604800,
            2592000, 31536000,
          ],
          values: (_u, splits) => {
            const span =
              splits.length >= 2 ? (splits[splits.length - 1] ?? 0) - (splits[0] ?? 0) : 0;
            const pad = (n: number) => String(n).padStart(2, '0');
            return splits.map((ts) => {
              const d = new Date(ts * 1000);
              const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
              if (span >= 180 * 86400) {
                return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
              }
              if (span >= 2 * 86400) {
                return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
              }
              return hhmm;
            });
          },
        },
        {
          stroke: chartTokens.axisStroke,
          grid: { stroke: chartTokens.gridStroke, width: 1 },
          ticks: { stroke: chartTokens.gridStroke, width: 1 },
          size: 80,
          gap: 6,
          font: '11px ui-monospace, SFMono-Regular, monospace',
          values: (_u, vals) => vals.map((v) => formatBps(v)),
        },
      ],
      series: uPlotSeries,
      hooks: {
        draw: [
          (u) => {
            const ctx = u.ctx;
            const dpr = window.devicePixelRatio || 1;

            if (statusSpans.length > 0) {
              const yZero = Math.round(u.valToPos(0, 'y', true)) + 0.5;
              const plotLeft = u.bbox.left;
              const plotRight = u.bbox.left + u.bbox.width;

              for (const span of statusSpans) {
                const x1 = Math.max(plotLeft, u.valToPos(span.from, 'x', true));
                const x2 = Math.min(plotRight, u.valToPos(span.to, 'x', true));
                if (x2 <= x1) continue;

                const isHostDown = span.status === 'host_down';
                ctx.save();
                ctx.beginPath();
                ctx.moveTo(x1, yZero);
                ctx.lineTo(x2, yZero);
                ctx.lineWidth = 1.5 * dpr;
                ctx.strokeStyle = isHostDown ? '#ef4444' : '#f97316';
                ctx.stroke();
                ctx.restore();
              }
            }

            if (!showInterpolatedPoints) {
              return;
            }
            for (let idx = 0; idx < prepared.interpolated.length; idx += 1) {
              if (!prepared.interpolated[idx]) continue;
              const xVal = prepared.ts[idx];
              const yIn = prepared.inAvg[idx];
              const yOut = prepared.outAvg[idx];
              if (xVal === undefined || yIn === null || yOut === null) continue;

              const cx = u.valToPos(xVal, 'x', true);
              for (const yVal of [yIn, yOut]) {
                if (yVal === undefined) continue;
                const cy = u.valToPos(yVal, 'y', true);
                ctx.save();
                ctx.beginPath();
                ctx.arc(cx, cy, 3.5 * dpr, 0, Math.PI * 2);
                ctx.fillStyle = '#f59e0b';
                ctx.fill();
                ctx.lineWidth = 1.5 * dpr;
                ctx.strokeStyle = '#78350f';
                ctx.stroke();
                ctx.restore();
              }
            }
          },
        ],
        setSelect: [
          (u) => {
            if (u.select.width < 8) {
              return;
            }
            const fromTs = u.posToVal(u.select.left, 'x');
            const toTs = u.posToVal(u.select.left + u.select.width, 'x');
            u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
            if (Number.isFinite(fromTs) && Number.isFinite(toTs) && toTs > fromTs) {
              onSelectRef.current(fromTs, toTs);
            }
          },
        ],
        setCursor: [
          (u) => {
            const idx = u.cursor.idx;
            const left = u.cursor.left;
            const top = u.cursor.top;
            if (
              idx === null ||
              idx === undefined ||
              left === undefined ||
              left < 0 ||
              top === undefined ||
              top < 0
            ) {
              clearActiveHover(chartId);
              return;
            }

            const tsVal = u.data[0]?.[idx];
            if (typeof tsVal !== 'number') {
              clearActiveHover(chartId);
              return;
            }

            updateActiveHover(chartId, tsVal, top);
          },
        ],
      },
    };

    const instance = new uPlot(opts, data, el);
    plotRef.current = instance;
    instance.syncRect(true);

    const overEl = instance.over;
    const cursorYEl = overEl.querySelector('.u-cursor-y') as HTMLElement | null;

    const applyHoverState = (state: SharedHoverState): void => {
      if (state.activeChartId === null || state.activeTs === null) {
        hideTooltip();
        if (cursorYEl) {
          cursorYEl.style.visibility = '';
        }
        instance.setCursor({ left: -10, top: -10 }, false);
        return;
      }

      if (state.activeChartId === chartId) {
        if (cursorYEl) {
          cursorYEl.style.visibility = '';
        }
        const idx = instance.cursor.idx;
        const left = instance.cursor.left;
        const top = instance.cursor.top;
        if (
          idx !== null &&
          idx !== undefined &&
          left !== undefined &&
          left >= 0 &&
          top !== undefined &&
          top >= 0
        ) {
          renderTooltip(instance, idx, left, top);
        } else {
          hideTooltip();
        }
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const plotCssWidth = overEl.clientWidth || instance.bbox.width / dpr;
      const plotCssHeight = overEl.clientHeight || height;
      const xPos = instance.valToPos(state.activeTs, 'x');
      if (!Number.isFinite(xPos) || plotCssWidth <= 0 || xPos < 0 || xPos > plotCssWidth) {
        hideTooltip();
        instance.setCursor({ left: -10, top: -10 }, false);
        return;
      }

      if (cursorYEl) {
        cursorYEl.style.visibility = 'hidden';
      }
      const cursorTop = Math.max(1, Math.min(state.activeTop, Math.max(1, plotCssHeight - 1)));
      instance.setCursor({ left: xPos, top: cursorTop }, false);

      if (state.allTooltips) {
        const syncedIdx = findClosestIndex(plotTs, state.activeTs);
        if (syncedIdx !== null) {
          renderTooltip(instance, syncedIdx, xPos, state.activeTop);
        } else {
          hideTooltip();
        }
      } else {
        hideTooltip();
      }
    };

    syncRegistry.set(chartId, { id: chartId, applyHoverState });
    if (sharedHoverState.activeTs !== null) {
      applyHoverState(sharedHoverState);
    }

    const handleLeave = () => {
      clearActiveHover(chartId);
    };

    const syncBounds = () => {
      plotRef.current?.syncRect(true);
    };

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !plotRef.current) {
        return;
      }
      const nextWidth = Math.floor(entry.contentRect.width);
      if (nextWidth > 100) {
        plotRef.current.setSize({ width: nextWidth, height });
        plotRef.current.syncRect(true);
      }
    });
    ro.observe(el);

    overEl.addEventListener('mouseleave', handleLeave);
    el.addEventListener('mouseenter', syncBounds);
    el.addEventListener('mouseleave', handleLeave);
    window.addEventListener('scroll', syncBounds, { passive: true, capture: true });

    return () => {
      overEl.removeEventListener('mouseleave', handleLeave);
      el.removeEventListener('mouseenter', syncBounds);
      el.removeEventListener('mouseleave', handleLeave);
      window.removeEventListener('scroll', syncBounds, true);
      ro.disconnect();
      syncRegistry.delete(chartId);
      clearActiveHover(chartId);
      instance.destroy();
      plotRef.current = null;
    };
  }, [prepared, resolution, includePeaks, showInterpolatedPoints, spanGaps, statusSpans, hasRenderableData, xMin, xMax, chartTokens, t]);

  if (!hasRenderableData) {
    return (
      <div className="h-[190px] flex items-center justify-center text-xs text-slate-400 dark:text-slate-500">
        {t('chart.noData')}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      onDoubleClick={() => onDblClickRef.current()}
      className="relative w-full select-none"
    >
      <div
        ref={tooltipRef}
        style={{ display: 'none' }}
        className="pointer-events-none absolute z-20 rounded-md border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 px-2.5 py-1.5 text-[11px] text-slate-800 dark:text-slate-100 shadow-lg backdrop-blur-sm min-w-[175px]"
      />
    </div>
  );
}
