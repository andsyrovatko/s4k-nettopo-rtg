import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Copy, X } from 'lucide-react';
import type { SearchMatchDto } from '@nettopo-rtg/shared';
import { useI18n } from '../../i18n/I18nContext';
import { formatSpeed } from '../../utils/format';

interface PortSearchResultsProps {
  matches: SearchMatchDto[];
  loading: boolean;
  selectedHostIds?: Set<number>;
  selectedPortIds: Set<number>;
  onTogglePort: (interfaceId: number, hostId?: number) => void;
  onClear: () => void;
  onNavigate?: () => void;
  startEditMode?: boolean;
}

export function PortSearchResults({
  matches,
  loading,
  selectedHostIds,
  selectedPortIds,
  onTogglePort,
  onClear,
  onNavigate,
  startEditMode = false,
}: PortSearchResultsProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const handleCopyMatch = async (e: React.MouseEvent, match: SearchMatchDto, portLabel: string) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(`${match.hostname} ${portLabel}`);
      setCopiedId(match.interfaceId);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === match.interfaceId ? null : prev));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="py-2 px-2">
      <div className="flex items-center justify-between px-1.5 pb-2 border-b border-slate-200 dark:border-slate-800">
        <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
          {loading ? t('common.loading') : t('sidebar.portSearchResults', { count: matches.length })}
        </span>
        <button
          type="button"
          onClick={onClear}
          title={t('sidebar.clearSearch')}
          className="rounded p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {!loading && matches.length === 0 ? (
        <div className="py-4 text-center text-xs text-slate-500 dark:text-slate-400">
          {t('sidebar.noPortMatches')}
        </div>
      ) : (
        <ul className="mt-2 space-y-1">
          {matches.map((match) => {
            const portLabel = match.ifName || match.ifDescr || `#${match.ifIndex}`;
            const desc = match.customAlias ?? match.ifAlias;
            const checked =
              selectedPortIds.has(match.interfaceId) ||
              (!startEditMode && Boolean(selectedHostIds?.has(match.hostId)));

            return (
              <li key={match.interfaceId} className="flex items-start gap-1.5">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => onTogglePort(match.interfaceId, match.hostId)}
                  aria-label={`${match.hostname} ${portLabel}`}
                  className="mt-2.5 ml-1 h-3.5 w-3.5 rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500 shrink-0 cursor-pointer"
                />
                {startEditMode ? (
                  <button
                    type="button"
                    onClick={() => onTogglePort(match.interfaceId, match.hostId)}
                    className="flex-1 min-w-0 text-left rounded-md border border-transparent hover:border-slate-200 dark:hover:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800/70 px-2 py-1.5 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                        {match.hostname}
                      </span>
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          match.hostStatus === 'UP'
                            ? 'bg-emerald-500'
                            : match.hostStatus === 'DOWN'
                              ? 'bg-red-500'
                              : 'bg-slate-400'
                        }`}
                      />
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-mono text-emerald-700 dark:text-emerald-400">
                        {portLabel}
                      </span>
                      <span>{formatSpeed(match.speedBps)}</span>
                    </div>
                    {desc && (
                      <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300 truncate">
                        {desc}
                      </div>
                    )}
                  </button>
                ) : (
                  <div
                    role="link"
                    tabIndex={0}
                    draggable={false}
                    onClick={() => {
                      if (window.getSelection()?.toString()) return;
                      navigate(`/ports?ids=${match.interfaceId}`);
                      onNavigate?.();
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        navigate(`/ports?ids=${match.interfaceId}`);
                        onNavigate?.();
                      }
                    }}
                    className="group flex-1 min-w-0 block rounded-md border border-transparent hover:border-slate-200 dark:hover:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800/70 px-2 py-1.5 transition-colors select-text cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-slate-800 dark:text-slate-200 truncate select-text">
                        {match.hostname}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => void handleCopyMatch(e, match, portLabel)}
                          title={copiedId === match.interfaceId ? t('chart.copied') : t('chart.copy')}
                          className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 transition-opacity"
                        >
                          {copiedId === match.interfaceId ? (
                            <Check className="w-3 h-3 text-emerald-500" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                        </button>
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            match.hostStatus === 'UP'
                              ? 'bg-emerald-500'
                              : match.hostStatus === 'DOWN'
                                ? 'bg-red-500'
                                : 'bg-slate-400'
                          }`}
                        />
                      </div>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-mono text-emerald-700 dark:text-emerald-400 select-text">
                        {portLabel}
                      </span>
                      <span>{formatSpeed(match.speedBps)}</span>
                    </div>
                    {desc && (
                      <div className="mt-0.5 text-[11px] text-slate-600 dark:text-slate-300 truncate select-text">
                        {desc}
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
