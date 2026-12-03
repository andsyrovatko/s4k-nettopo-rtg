import type { HostStatusSpanDto, MetricStatsDto } from '@nettopo-rtg/shared';
import { useI18n } from '../../i18n/I18nContext';
import { formatBps, formatPercent } from '../../utils/format';

interface MrtgLegendProps {
  stats: MetricStatsDto;
  speedBps: number;
  statusSpans?: HostStatusSpanDto[];
}

export function MrtgLegend({ stats, speedBps, statusSpans }: MrtgLegendProps) {
  const { t } = useI18n();
  const hasHostDown = Boolean(statusSpans?.some((s) => s.status === 'host_down'));
  const hasSnmpDown = Boolean(statusSpans?.some((s) => s.status === 'snmp_down'));

  const renderCell = (bps: number) => {
    const pct = formatPercent(bps, speedBps);
    return (
      <span className="font-mono">
        {formatBps(bps)}
        {pct && <span className="ml-1 text-[10px] text-slate-400 dark:text-slate-500">({pct})</span>}
      </span>
    );
  };

  return (
    <div className="mt-2 overflow-x-auto border-t border-slate-100 dark:border-slate-800 pt-2">
      <table className="w-full text-[11px] text-slate-600 dark:text-slate-300">
        <thead>
          <tr className="text-left text-slate-400 dark:text-slate-500 font-medium">
            <th className="py-0.5 pr-3 font-medium" />
            <th className="py-0.5 px-2 font-medium">{t('chart.max')}</th>
            <th className="py-0.5 px-2 font-medium">{t('chart.average')}</th>
            <th className="py-0.5 pl-2 font-medium">{t('chart.current')}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="py-0.5 pr-3 flex items-center gap-1.5 font-medium">
              <span className="inline-block w-2.5 h-2.5 rounded-sm bg-emerald-500" />
              <span>{t('chart.inbound')}</span>
            </td>
            <td className="py-0.5 px-2">{renderCell(stats.inMax)}</td>
            <td className="py-0.5 px-2">{renderCell(stats.inAvg)}</td>
            <td className="py-0.5 pl-2">{renderCell(stats.inCurrent)}</td>
          </tr>
          <tr>
            <td className="py-0.5 pr-3 flex items-center gap-1.5 font-medium">
              <span className="inline-block w-2.5 h-0.5 bg-blue-600 dark:bg-blue-400" />
              <span>{t('chart.outbound')}</span>
            </td>
            <td className="py-0.5 px-2">{renderCell(stats.outMax)}</td>
            <td className="py-0.5 px-2">{renderCell(stats.outAvg)}</td>
            <td className="py-0.5 pl-2">{renderCell(stats.outCurrent)}</td>
          </tr>
        </tbody>
      </table>
      {(hasHostDown || hasSnmpDown) && (
        <div className="mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-3 text-[10px]">
          {hasHostDown && (
            <span className="inline-flex items-center gap-1.5 text-red-600 dark:text-red-400 font-medium">
              <span className="inline-block w-3 h-0.5 bg-red-500" />
              <span>{t('chart.hostDownBadge')}</span>
            </span>
          )}
          {hasSnmpDown && (
            <span className="inline-flex items-center gap-1.5 text-orange-600 dark:text-orange-400 font-medium">
              <span className="inline-block w-3 h-0.5 bg-orange-500" />
              <span>{t('chart.snmpDownBadge')}</span>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
