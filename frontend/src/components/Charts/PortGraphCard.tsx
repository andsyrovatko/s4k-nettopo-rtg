import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { InterfaceDto, MetricResolution, MetricSeriesDto } from '@nettopo-rtg/shared';
import { useI18n } from '../../i18n/I18nContext';
import { formatSpeed } from '../../utils/format';
import { isVirtualOnuInterface } from '../../utils/interfaces';
import { UPlotChart } from './UPlotChart';
import { MrtgLegend } from './MrtgLegend';

interface PortGraphCardProps {
  iface: InterfaceDto;
  hostname?: string;
  sysDescr?: string | null;
  series?: MetricSeriesDto;
  resolution: MetricResolution;
  fromTs?: number;
  toTs?: number;
  showPeaks: boolean;
  showInterpolatedPoints?: boolean;
  syncTooltips?: boolean;
  isFiveMinPoll?: boolean;
  isLoading?: boolean;
  isHighlighted: boolean;
  onSelectRange: (fromTs: number, toTs: number) => void;
  onDoubleClick: () => void;
}

const DLINK_RE = /(?:d-?link|des-?\d|dgs-?\d|dxs-?\d)/i;

function getPortPrefix(hostname?: string, sysDescr?: string | null): 'port' | 'int' {
  if ((hostname && DLINK_RE.test(hostname)) || (sysDescr && DLINK_RE.test(sysDescr))) {
    return 'port';
  }
  return 'int';
}

export function PortGraphCard({
  iface,
  hostname,
  sysDescr,
  series,
  resolution,
  fromTs,
  toTs,
  showPeaks,
  showInterpolatedPoints = true,
  syncTooltips = false,
  isFiveMinPoll = false,
  isLoading = false,
  isHighlighted,
  onSelectRange,
  onDoubleClick,
}: PortGraphCardProps) {
  const { t } = useI18n();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '250px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (isHighlighted && cardRef.current) {
      setIsVisible(true);
      cardRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [isHighlighted]);

  const portTitle = iface.ifName || iface.ifDescr || `ifIndex ${iface.ifIndex}`;
  const rawDescr = (iface.customAlias ?? iface.ifAlias ?? '').trim();
  const hasDistinctDescr = Boolean(
    rawDescr && rawDescr !== portTitle && rawDescr !== (iface.ifName ?? '').trim(),
  );
  const headerTitle = hasDistinctDescr ? rawDescr : portTitle;
  const linkUp = iface.operStatus === 1;
  const isOnuSubInterface = isVirtualOnuInterface(iface);
  const prefix = getPortPrefix(hostname, sysDescr);
  const copyLabel = hostname ? `${hostname} ${prefix} ${portTitle}` : `${prefix} ${portTitle}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(copyLabel);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard fallback ignored if insecure context
    }
  };

  return (
    <section
      id={`if-${iface.id}`}
      ref={cardRef}
      className={`rounded-lg border bg-white dark:bg-slate-900 p-3.5 shadow-sm transition-all ${
        isHighlighted
          ? 'border-emerald-500 ring-2 ring-emerald-500/30'
          : 'border-slate-200 dark:border-slate-800'
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span
              title={headerTitle}
              className={`text-xs font-semibold text-slate-900 dark:text-slate-100 truncate max-w-full ${
                hasDistinctDescr ? '' : 'font-mono'
              }`}
            >
              {headerTitle}
            </span>

            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-700 dark:text-slate-300 select-text cursor-text">
              <span>{copyLabel}</span>
              <button
                type="button"
                onClick={() => void handleCopy()}
                title={copied ? t('chart.copied') : t('chart.copy')}
                className="p-0.5 rounded text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400"
              >
                {copied ? (
                  <Check className="w-3 h-3 text-emerald-500" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
              </button>
            </span>

            {copied && (
              <span className="shrink-0 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                {t('chart.copied')}
              </span>
            )}

            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                linkUp
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
              }`}
            >
              {linkUp ? t('host.linkUp') : t('host.linkDown')}
            </span>

            {iface.speedBps > 0 && (
              <span className="shrink-0 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                {formatSpeed(iface.speedBps)}
              </span>
            )}

            {isFiveMinPoll && (
              <span
                title={t('host.fiveMinPollTooltip')}
                className="shrink-0 rounded border border-slate-200 dark:border-slate-700 bg-slate-100/80 dark:bg-slate-800/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600 dark:text-slate-300 cursor-help"
              >
                {t('host.fiveMinPollBadge')}
              </span>
            )}
          </div>
        </div>
      </div>

      {!isVisible || isLoading ? (
        <div className="h-[245px] flex items-center justify-center text-xs text-slate-400 dark:text-slate-500">
          {t('chart.loading')}
        </div>
      ) : !series || (series.ts.length === 0 && (!series.statusSpans || series.statusSpans.length === 0)) ? (
        <div className="h-[245px] flex items-center justify-center text-xs text-slate-400 dark:text-slate-500 text-center px-4">
          {t('chart.waitingForSamples')}
        </div>
      ) : (
        <>
          <UPlotChart
            series={series}
            resolution={resolution}
            showPeaks={showPeaks}
            showInterpolatedPoints={showInterpolatedPoints}
            syncTooltips={syncTooltips}
            spanGaps={isOnuSubInterface}
            xMin={fromTs}
            xMax={toTs}
            onSelectRange={onSelectRange}
            onDoubleClick={onDoubleClick}
          />
          <MrtgLegend
            stats={series.stats}
            speedBps={iface.speedBps}
            statusSpans={series.statusSpans}
          />
        </>
      )}
    </section>
  );
}
