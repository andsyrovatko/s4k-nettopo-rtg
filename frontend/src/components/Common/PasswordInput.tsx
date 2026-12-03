import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { stripNonAsciiPrintable } from '@nettopo-rtg/shared';
import { useI18n } from '../../i18n/I18nContext';

interface PasswordInputProps {
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
  minLength?: number;
  placeholder?: string;
  className?: string;
  autoComplete?: string;
  asciiOnly?: boolean;
}

export function PasswordInput({
  value,
  onChange,
  required,
  disabled = false,
  minLength,
  placeholder,
  className = '',
  autoComplete,
  asciiOnly = true,
}: PasswordInputProps) {
  const [visible, setVisible] = useState(false);
  const [nonAsciiHint, setNonAsciiHint] = useState(false);
  const hintTimerRef = useRef<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { t } = useI18n();

  useEffect(() => {
    return () => {
      if (hintTimerRef.current !== null) {
        window.clearTimeout(hintTimerRef.current);
      }
    };
  }, []);

  const triggerHint = () => {
    setNonAsciiHint(true);
    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
    }
    hintTimerRef.current = window.setTimeout(() => {
      setNonAsciiHint(false);
      hintTimerRef.current = null;
    }, 3000);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!asciiOnly) return;
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && /[^\x20-\x7E]/.test(e.key)) {
      e.preventDefault();
      triggerHint();
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    if (!asciiOnly) return;
    const raw = e.clipboardData.getData('text');
    const cleaned = stripNonAsciiPrintable(raw);
    if (cleaned !== raw) {
      e.preventDefault();
      triggerHint();
      const el = inputRef.current;
      const start = el?.selectionStart ?? value.length;
      const end = el?.selectionEnd ?? value.length;
      const nextValue = value.slice(0, start) + cleaned + value.slice(end);
      onChange(nextValue);
      const nextPos = start + cleaned.length;
      window.requestAnimationFrame(() => {
        inputRef.current?.setSelectionRange(nextPos, nextPos);
      });
    }
  };

  const handleChange = (raw: string) => {
    if (!asciiOnly) {
      onChange(raw);
      return;
    }
    const cleaned = stripNonAsciiPrintable(raw);
    if (cleaned !== raw) {
      triggerHint();
    }
    onChange(cleaned);
  };

  return (
    <div>
      <div className="relative">
        <input
          ref={inputRef}
          type={visible ? 'text' : 'password'}
          value={value}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onChange={(e) => handleChange(e.target.value)}
          required={required}
          disabled={disabled}
          minLength={minLength}
          placeholder={placeholder}
          autoComplete={autoComplete}
          className={`w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-3 pr-9 py-1.5 text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-1 focus:ring-emerald-500 disabled:opacity-60 disabled:cursor-not-allowed ${className}`}
        />
        <button
          type="button"
          disabled={disabled}
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? t('settings.hidePassword') : t('settings.showPassword')}
          title={visible ? t('settings.hidePassword') : t('settings.showPassword')}
          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {visible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
      {nonAsciiHint && (
        <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">
          {t('settings.passwordAsciiOnlyHint')}
        </p>
      )}
    </div>
  );
}
