import { useEffect, useState, type ReactNode } from 'react';
import { Sparkles, X } from 'lucide-react';
import type { ChangelogReleaseDto, ChangelogTag } from '@nettopo-rtg/shared';
import { APP_VERSION } from '../../../../version';
import { systemApi } from '../../api/client';
import { useBranding } from '../../context/BrandingContext';
import { useI18n } from '../../i18n/I18nContext';
import { GithubLink } from '../Common/GithubLink';

interface ChangelogModalProps {
  open: boolean;
  onClose: () => void;
}

const TAG_STYLES: Record<ChangelogTag, string> = {
  SECURITY:
    'bg-rose-100 dark:bg-rose-950/70 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800/70',
  FIX: 'bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
  NEW: 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
  IMPROVEMENT:
    'bg-sky-100 dark:bg-sky-950/70 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800/70',
};

function renderInlineCode(text: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
      return (
        <code
          key={idx}
          className="rounded bg-slate-100 dark:bg-slate-800/90 border border-slate-200 dark:border-slate-700/70 px-1 py-0.5 font-mono text-[11px] text-slate-800 dark:text-slate-200"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

export function ChangelogModal({ open, onClose }: ChangelogModalProps) {
  const branding = useBranding();
  const { language, t } = useI18n();
  const [releases, setReleases] = useState<ChangelogReleaseDto[]>([]);
  const [currentVersion, setCurrentVersion] = useState<string>(APP_VERSION);
  const [showFullHistory, setShowFullHistory] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void systemApi
      .getChangelog(language)
      .then((res) => {
        if (!cancelled) {
          setReleases(res.releases);
          if (res.currentVersion) {
            setCurrentVersion(res.currentVersion);
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setReleases([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, language]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const visibleReleases = showFullHistory ? releases : releases.slice(0, 1);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-sm p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="h-9 w-9 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center text-emerald-600 dark:text-emerald-400 shrink-0">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                  {t('changelog.title')}
                </h2>
                <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                  v{currentVersion}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                {branding.appName}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {releases.length > 1 && (
              <button
                type="button"
                onClick={() => setShowFullHistory((prev) => !prev)}
                className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 hover:border-emerald-500/50 hover:text-emerald-600 dark:hover:text-emerald-300 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 transition-colors"
              >
                {showFullHistory ? t('changelog.currentRelease') : t('changelog.fullHistory')}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={t('changelog.close')}
              className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6">
          {loading ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">{t('common.loading')}</p>
          ) : visibleReleases.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">{t('changelog.empty')}</p>
          ) : (
            visibleReleases.map((release) => (
              <div key={release.version} className="space-y-3">
                <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100 dark:border-slate-800">
                  <span className="rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 px-2 py-0.5 font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                    v{release.version}
                  </span>
                  <span className="font-mono text-xs text-slate-400 dark:text-slate-500">
                    {release.date}
                  </span>
                </div>

                {release.sections.map((section) => (
                  <div key={section.heading} className="space-y-2">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-emerald-600 dark:text-emerald-400">
                      {section.heading}
                    </h3>
                    <ul className="space-y-1.5">
                      {section.items.map((item, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300 leading-relaxed"
                        >
                          <span
                            className={`mt-0.5 shrink-0 rounded border px-1.5 py-0.2 text-[9px] font-bold tracking-wide ${
                              TAG_STYLES[item.tag]
                            }`}
                          >
                            {item.tag}
                          </span>
                          <span className="min-w-0">{renderInlineCode(item.text)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/95 flex items-center justify-between gap-3">
          <div>
            <GithubLink className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800/80 hover:border-emerald-500/50 hover:text-emerald-600 dark:hover:text-emerald-300 px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300" />
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md bg-emerald-600 hover:bg-emerald-500 text-white px-4 py-1.5 text-xs font-medium transition-colors"
          >
            {t('changelog.close')}
          </button>
        </div>
      </div>
    </div>
  );
}
