import { useState, type FormEvent } from 'react';
import { Activity, Eye, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { LanguageCode, LoginLockoutMetaDto } from '@nettopo-rtg/shared';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { SHORT_LANGUAGE_LABELS, useI18n } from '../i18n/I18nContext';
import { ApiError } from '../api/client';
import { PasswordInput } from '../components/Common/PasswordInput';

export function LoginPage() {
  const { login } = useAuth();
  const branding = useBranding();
  const { language, enabledLanguages, setLanguage, t } = useI18n();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [lockout, setLockout] = useState<LoginLockoutMetaDto | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const performLogin = async (targetUsername: string, targetPassword: string) => {
    setError(null);
    setLockout(null);
    setSubmitting(true);
    try {
      await login(targetUsername.trim(), targetPassword);
    } catch (err) {
      if (err instanceof ApiError) {
        const meta = (err.data?.lockout as LoginLockoutMetaDto | undefined) ?? null;
        setLockout(meta);

        if (meta?.blocked && meta.blockType === 'user') {
          setError(t('auth.userLockedBanner', { minutes: meta.remainingMinutes }));
        } else if (meta?.blocked && meta.blockType === 'ip') {
          setError(t('auth.ipBlockedBanner', { minutes: meta.remainingMinutes }));
        } else if (err.status === 401) {
          setError(t('auth.invalidCredentials'));
        } else {
          setError(err.message);
        }
      } else {
        setError(err instanceof Error ? err.message : t('common.error'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await performLogin(username, password);
  };

  const demoSuper = branding.demoCredentials?.superadmin ?? {
    username: 'superadmin',
    password: 'superadmin',
  };
  const demoViewer = branding.demoCredentials?.viewer ?? {
    username: 'viewer',
    password: 'viewer',
  };

  return (
    <main className="flex-1 min-h-0 flex items-center justify-center p-4 bg-slate-50 dark:bg-slate-950 overflow-y-auto">
      <section className="w-full max-w-sm rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-sm">
        <div className="flex items-start justify-between gap-2.5 mb-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <Activity className="w-6 h-6 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
                {t('auth.signInTitle', { appName: branding.appName })}
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400">{branding.appSubtitle}</p>
            </div>
          </div>
          {enabledLanguages.length > 1 && (
            <select
              aria-label={t('settings.languageLabel')}
              value={language}
              onChange={(e) => setLanguage(e.target.value as LanguageCode)}
              className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-1.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 focus:outline-none shrink-0"
            >
              {enabledLanguages.map((code) => (
                <option key={code} value={code}>
                  {SHORT_LANGUAGE_LABELS[code]}
                </option>
              ))}
            </select>
          )}
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              {t('auth.username')}
            </label>
            <input
              type="text"
              required
              autoFocus
              maxLength={64}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full rounded-md border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              {t('auth.password')}
            </label>
            <PasswordInput
              required
              value={password}
              onChange={setPassword}
              autoComplete="current-password"
              className="py-2"
            />
          </div>

          {error && (
            <div
              className={`rounded-md border px-3 py-2 text-xs space-y-1 ${
                lockout?.blocked
                  ? 'bg-red-50 dark:bg-red-950/70 border-red-300 dark:border-red-800 text-red-800 dark:text-red-200'
                  : 'bg-red-50 dark:bg-red-950/60 border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
              }`}
            >
              <div className="flex items-start gap-2 font-medium">
                {lockout?.blocked && <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />}
                <span>{error}</span>
              </div>
              {lockout && !lockout.blocked && lockout.remainingAttempts > 0 && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  {t('auth.attemptsRemaining', {
                    remaining: lockout.remainingAttempts,
                    used: lockout.attemptsUsed,
                    max: lockout.maxAttempts,
                  })}
                </p>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full rounded-md bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white py-2 text-sm font-medium transition-colors"
          >
            {submitting ? t('auth.signingIn') : t('auth.signInButton')}
          </button>
        </form>

        {branding.demoMode && (
          <div className="mt-3.5 space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setUsername(demoSuper.username);
                  setPassword(demoSuper.password);
                  void performLogin(demoSuper.username, demoSuper.password);
                }}
                className="flex items-center justify-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white px-2.5 py-2 text-xs font-medium transition-colors"
              >
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{t('demo.loginAsSuperadmin')}</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setUsername(demoViewer.username);
                  setPassword(demoViewer.password);
                  void performLogin(demoViewer.username, demoViewer.password);
                }}
                className="flex items-center justify-center gap-1.5 rounded-md bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white px-2.5 py-2 text-xs font-medium transition-colors"
              >
                <Eye className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{t('demo.loginAsViewer')}</span>
              </button>
            </div>

            <div className="rounded-lg border border-amber-300 dark:border-amber-800/80 bg-amber-50/80 dark:bg-amber-950/30 px-3 py-2.5 text-[11px] text-amber-950 dark:text-amber-100 space-y-1">
              <div className="font-semibold text-amber-900 dark:text-amber-200">
                {t('demo.credentialsTitle')}
              </div>
              <div className="flex items-center justify-between font-mono">
                <span className="text-amber-700 dark:text-amber-400">{t('roles.superadmin')}:</span>
                <strong>
                  {demoSuper.username} / {demoSuper.password}
                </strong>
              </div>
              <div className="flex items-center justify-between font-mono">
                <span className="text-amber-700 dark:text-amber-400">{t('demo.viewerLabel')}:</span>
                <strong>
                  {demoViewer.username} / {demoViewer.password}
                </strong>
              </div>
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
