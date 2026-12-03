import { AlertTriangle } from 'lucide-react';
import { useBranding } from '../../context/BrandingContext';
import { useI18n } from '../../i18n/I18nContext';
import { GithubLink } from '../Common/GithubLink';

export function DemoBanner() {
  const branding = useBranding();
  const { t } = useI18n();

  if (!branding.demoMode) {
    return null;
  }

  const showGithub = Boolean(branding.showGithubLink && branding.githubUrl?.trim());

  return (
    <div
      role="status"
      className="shrink-0 w-full border-b border-amber-500/40 bg-amber-500/15 dark:bg-amber-950/85 px-3 py-1.5 text-xs font-medium text-amber-950 dark:text-amber-200 flex items-center justify-between gap-2"
    >
      {showGithub && <span className="hidden sm:block sm:w-16 shrink-0" aria-hidden="true" />}
      <div className="flex-1 flex items-center justify-center gap-2 text-center min-w-0">
        <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
        <span>{t('demo.topBanner')}</span>
      </div>
      {showGithub && (
        <GithubLink className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 px-2 py-0.5 text-[11px] text-amber-950 dark:text-amber-100" />
      )}
    </div>
  );
}
