import { useRef, useState } from 'react';
import { Calendar } from 'lucide-react';
import { formatRelativeOffset, parseTimeExpression, resolveTimeRange } from '@nettopo-rtg/shared';
import { useI18n } from '../../i18n/I18nContext';

interface RelativeDatePopoverProps {
  fromExpr: string;
  toExpr: string;
  resolvedFrom: number;
  resolvedTo: number;
  onApply: (from: string, to: string) => void;
  onClose: () => void;
}

const QUICK_RANGES: Array<{ from: string; to: string; key: string }> = [
  { from: 'now-15m', to: 'now', key: 'now-15m' },
  { from: 'now-1h', to: 'now', key: 'now-1h' },
  { from: 'now-3h', to: 'now', key: 'now-3h' },
  { from: 'now-6h', to: 'now', key: 'now-6h' },
  { from: 'now-12h', to: 'now', key: 'now-12h' },
  { from: 'now-24h', to: 'now', key: 'now-24h' },
  { from: 'now-2d', to: 'now', key: 'now-2d' },
  { from: 'now-7d', to: 'now', key: 'now-7d' },
  { from: 'now-14d', to: 'now', key: 'now-14d' },
  { from: 'now-30d', to: 'now', key: 'now-30d' },
  { from: 'now-90d', to: 'now', key: 'now-90d' },
  { from: 'now-6M', to: 'now', key: 'now-6M' },
  { from: 'now-1y', to: 'now', key: 'now-1y' },
  { from: 'now-5y', to: 'now', key: 'now-5y' },
  { from: 'now/d', to: 'now', key: 'today' },
  { from: 'now-1d/d', to: 'now/d', key: 'yesterday' },
];

function formatFullDateTime(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function toDatetimeLocalValue(epochSec: number): string {
  return formatFullDateTime(epochSec).replace(' ', 'T').slice(0, 16);
}

export function RelativeDatePopover({
  fromExpr,
  toExpr,
  resolvedFrom,
  resolvedTo,
  onApply,
  onClose,
}: RelativeDatePopoverProps) {
  const { t } = useI18n();
  const [fromInput, setFromInput] = useState(fromExpr);
  const [toInput, setToInput] = useState(toExpr);
  const [fromDateText, setFromDateText] = useState(() => formatFullDateTime(resolvedFrom));
  const [toDateText, setToDateText] = useState(() => formatFullDateTime(resolvedTo));
  const [error, setError] = useState<string | null>(null);

  const fromPickerRef = useRef<HTMLInputElement | null>(null);
  const toPickerRef = useRef<HTMLInputElement | null>(null);

  const handleExprChange = (which: 'from' | 'to', val: string) => {
    if (which === 'from') {
      setFromInput(val);
      const parsed = parseTimeExpression(val);
      if (parsed !== null) {
        setFromDateText(formatFullDateTime(parsed));
      }
    } else {
      setToInput(val);
      const parsed = parseTimeExpression(val);
      if (parsed !== null) {
        setToDateText(formatFullDateTime(parsed));
      }
    }
  };

  const handleDateTextChange = (which: 'from' | 'to', val: string) => {
    if (which === 'from') {
      setFromDateText(val);
      const ms = Date.parse(val.trim().replace(' ', 'T'));
      if (!Number.isNaN(ms)) {
        const ts = Math.floor(ms / 1000);
        setFromInput(formatRelativeOffset(ts));
      }
    } else {
      setToDateText(val);
      const ms = Date.parse(val.trim().replace(' ', 'T'));
      if (!Number.isNaN(ms)) {
        const ts = Math.floor(ms / 1000);
        setToInput(formatRelativeOffset(ts));
      }
    }
  };

  const handlePickerChange = (which: 'from' | 'to', val: string) => {
    const ms = Date.parse(val);
    if (Number.isNaN(ms)) return;
    const ts = Math.floor(ms / 1000);
    if (which === 'from') {
      setFromDateText(formatFullDateTime(ts));
      setFromInput(formatRelativeOffset(ts));
    } else {
      setToDateText(formatFullDateTime(ts));
      setToInput(formatRelativeOffset(ts));
    }
  };

  const handleApply = () => {
    const resolved = resolveTimeRange(fromInput, toInput);
    if (!resolved) {
      setError(t('timePicker.invalidRange'));
      return;
    }
    setError(null);
    onApply(fromInput.trim(), toInput.trim());
    onClose();
  };

  const currentFromSec = parseTimeExpression(fromInput) ?? resolvedFrom;
  const currentToSec = parseTimeExpression(toInput) ?? resolvedTo;

  return (
    <div className="absolute right-2 md:right-4 top-full mt-1.5 z-50 w-[540px] max-w-[calc(100vw-1rem)] max-h-[80vh] overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
      <div className="space-y-3">
        <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
          {t('timePicker.customRangeTitle')}
        </div>

        <div className="space-y-1">
          <label className="block text-[11px] text-slate-500 dark:text-slate-400">
            {t('timePicker.from')}
          </label>
          <input
            type="text"
            value={fromInput}
            onChange={(e) => handleExprChange('from', e.target.value)}
            placeholder="now-24h"
            className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs font-mono"
          />
          <div className="relative flex items-center gap-1">
            <input
              type="text"
              value={fromDateText}
              onChange={(e) => handleDateTextChange('from', e.target.value)}
              placeholder="YYYY-MM-DD HH:mm:ss"
              className="flex-1 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-2 py-1 text-[11px] font-mono text-slate-700 dark:text-slate-200"
            />
            <button
              type="button"
              onClick={() => fromPickerRef.current?.showPicker()}
              className="p-1.5 rounded border border-slate-200 dark:border-slate-800 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              <Calendar className="w-3.5 h-3.5" />
            </button>
            <input
              ref={fromPickerRef}
              type="datetime-local"
              value={toDatetimeLocalValue(currentFromSec)}
              onChange={(e) => handlePickerChange('from', e.target.value)}
              className="sr-only"
              tabIndex={-1}
            />
          </div>
        </div>

        <div className="space-y-1">
          <label className="block text-[11px] text-slate-500 dark:text-slate-400">
            {t('timePicker.to')}
          </label>
          <input
            type="text"
            value={toInput}
            onChange={(e) => handleExprChange('to', e.target.value)}
            placeholder="now"
            className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs font-mono"
          />
          <div className="relative flex items-center gap-1">
            <input
              type="text"
              value={toDateText}
              onChange={(e) => handleDateTextChange('to', e.target.value)}
              placeholder="YYYY-MM-DD HH:mm:ss"
              className="flex-1 rounded border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-2 py-1 text-[11px] font-mono text-slate-700 dark:text-slate-200"
            />
            <button
              type="button"
              onClick={() => toPickerRef.current?.showPicker()}
              className="p-1.5 rounded border border-slate-200 dark:border-slate-800 text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              <Calendar className="w-3.5 h-3.5" />
            </button>
            <input
              ref={toPickerRef}
              type="datetime-local"
              value={toDatetimeLocalValue(currentToSec)}
              onChange={(e) => handlePickerChange('to', e.target.value)}
              className="sr-only"
              tabIndex={-1}
            />
          </div>
        </div>

        {error && <div className="text-[11px] text-red-600 dark:text-red-400">{error}</div>}

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={handleApply}
            className="rounded bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-1 text-xs font-medium"
          >
            {t('timePicker.apply')}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-slate-300 dark:border-slate-700 px-3 py-1 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {t('host.cancel')}
          </button>
        </div>
      </div>

      <div className="border-t sm:border-t-0 sm:border-l border-slate-200 dark:border-slate-800 pt-3 sm:pt-0 sm:pl-4">
        <div className="text-xs font-semibold text-slate-700 dark:text-slate-200 mb-2">
          {t('timePicker.quickRangesTitle')}
        </div>
        <div className="grid grid-cols-2 gap-1">
          {QUICK_RANGES.map((item) => {
            const active = fromExpr === item.from && toExpr === item.to;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  onApply(item.from, item.to);
                  onClose();
                }}
                className={`text-left rounded px-2 py-1 text-[11px] transition-colors ${
                  active
                    ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 font-medium'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                {t(`timePicker.quickList.${item.key}`)}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
