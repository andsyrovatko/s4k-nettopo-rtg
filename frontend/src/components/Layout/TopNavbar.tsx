import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  Activity,
  Check,
  ChevronDown,
  LayoutDashboard,
  LogOut,
  Menu,
  Monitor,
  Moon,
  PanelLeft,
  Settings,
  Shield,
  Star,
  Sun,
  Users,
  X,
} from 'lucide-react';
import type { LanguageCode, ThemeMode } from '@nettopo-rtg/shared';
import { APP_VERSION } from '../../../../version';
import { useAuth } from '../../context/AuthContext';
import { useBranding } from '../../context/BrandingContext';
import { SHORT_LANGUAGE_LABELS, useI18n } from '../../i18n/I18nContext';
import { useTheme } from '../../theme/ThemeContext';
import { ChangelogModal } from './ChangelogModal';

interface TopNavbarProps {
  mobileSidebarOpen?: boolean;
  onToggleMobileSidebar?: () => void;
}

export function TopNavbar({
  mobileSidebarOpen = false,
  onToggleMobileSidebar,
}: TopNavbarProps) {
  const { user, logout, updatePreferences } = useAuth();
  const branding = useBranding();
  const { language, enabledLanguages, t } = useI18n();
  const { theme, setTheme } = useTheme();
  const location = useLocation();
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const mobileMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const themeMenuContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMobileMenuOpen(false);
    setThemeMenuOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!mobileMenuOpen && !themeMenuOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        mobileMenuOpen &&
        mobileMenuContainerRef.current &&
        !mobileMenuContainerRef.current.contains(target)
      ) {
        setMobileMenuOpen(false);
      }
      if (
        themeMenuOpen &&
        themeMenuContainerRef.current &&
        !themeMenuContainerRef.current.contains(target)
      ) {
        setThemeMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileMenuOpen(false);
        setThemeMenuOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [mobileMenuOpen, themeMenuOpen]);

  const navLinkClass = (path: string) =>
    `flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
      location.pathname === path
        ? 'bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white'
        : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
    }`;

  const mobileNavLinkClass = (path: string) =>
    `flex items-center gap-2.5 px-3 py-2 rounded-md text-xs font-medium transition-colors ${
      location.pathname === path
        ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
        : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/70'
    }`;

  const THEME_OPTIONS: ThemeMode[] = ['system', 'light', 'dark'];

  const renderThemeIcon = (mode: ThemeMode) => {
    if (mode === 'light') {
      return <Sun className="w-3.5 h-3.5 text-amber-500 shrink-0" />;
    }
    if (mode === 'dark') {
      return <Moon className="w-3.5 h-3.5 text-indigo-400 shrink-0" />;
    }
    return <Monitor className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400 shrink-0" />;
  };

  const handleSelectTheme = (mode: ThemeMode) => {
    setTheme(mode);
    setThemeMenuOpen(false);
    if (user) {
      void updatePreferences({ theme: mode });
    }
  };

  return (
    <header className="relative z-40 h-12 shrink-0 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-2.5 md:px-3 flex items-center justify-between gap-2 md:gap-3">
      <div className="flex items-center gap-2 md:gap-4 min-w-0">
        {onToggleMobileSidebar && (
          <button
            type="button"
            onClick={onToggleMobileSidebar}
            aria-expanded={mobileSidebarOpen}
            aria-label={
              mobileSidebarOpen ? t('sidebar.closeHostsDrawer') : t('sidebar.openHostsDrawer')
            }
            title={
              mobileSidebarOpen ? t('sidebar.closeHostsDrawer') : t('sidebar.openHostsDrawer')
            }
            className="md:hidden p-1.5 rounded-md text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 shrink-0"
          >
            <PanelLeft className="w-4 h-4" />
          </button>
        )}

        <div className="flex items-center gap-2 min-w-0">
          <Link to="/" className="flex items-center gap-2 shrink-0">
            <Activity className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
          </Link>
          <div className="leading-tight min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <Link
                to="/"
                className="font-semibold text-sm tracking-tight hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors truncate max-w-[140px] sm:max-w-none"
              >
                {branding.appName}
              </Link>
              <button
                type="button"
                onClick={() => setChangelogOpen(true)}
                title={t('changelog.title')}
                className="hidden md:inline-block rounded border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600 dark:text-slate-300 hover:border-emerald-500/50 hover:text-emerald-600 dark:hover:text-emerald-300 cursor-pointer transition-colors shrink-0"
              >
                v{APP_VERSION}
              </button>
            </div>
            <div className="hidden md:block text-[11px] leading-tight text-slate-400 whitespace-nowrap">
              {branding.appAuthor && !branding.appSubtitle.includes(branding.appAuthor)
                ? `${branding.appSubtitle} · ${branding.appAuthor}`
                : branding.appSubtitle}
            </div>
          </div>
        </div>

        <nav className="hidden md:flex items-center gap-1">
          <Link to="/dashboard" className={navLinkClass('/dashboard')}>
            <LayoutDashboard className="w-3.5 h-3.5" />
            <span>{t('nav.dashboard')}</span>
          </Link>
          <Link to="/start" className={navLinkClass('/start')}>
            <Star className="w-3.5 h-3.5" />
            <span>{t('nav.startCharts')}</span>
          </Link>
          <Link to="/settings" className={navLinkClass('/settings')}>
            <Settings className="w-3.5 h-3.5" />
            <span>{t('nav.settings')}</span>
          </Link>
          {(user?.role === 'admin' || user?.role === 'superadmin') && (
            <Link to="/admin/users" className={navLinkClass('/admin/users')}>
              <Users className="w-3.5 h-3.5" />
              <span>{t('nav.users')}</span>
            </Link>
          )}
          {user?.role === 'superadmin' && (
            <Link to="/admin/system" className={navLinkClass('/admin/system')}>
              <Shield className="w-3.5 h-3.5" />
              <span>{t('nav.system')}</span>
            </Link>
          )}
        </nav>
      </div>

      <div className="flex items-center gap-1.5 md:gap-2 shrink-0">
        <select
          aria-label={t('settings.languageLabel')}
          value={language}
          disabled={enabledLanguages.length <= 1}
          onChange={(e) => void updatePreferences({ language: e.target.value as LanguageCode })}
          className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-1.5 md:px-2 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 focus:outline-none disabled:opacity-70"
        >
          {enabledLanguages.map((code) => (
            <option key={code} value={code}>
              {SHORT_LANGUAGE_LABELS[code]}
            </option>
          ))}
        </select>

        <div ref={themeMenuContainerRef} className="relative">
          <button
            type="button"
            onClick={() => setThemeMenuOpen((prev) => !prev)}
            aria-haspopup="menu"
            aria-expanded={themeMenuOpen}
            aria-label={t('settings.themeLabel')}
            title={t(`nav.theme.${theme}`)}
            className="flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-1.5 md:px-2 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 focus:outline-none"
          >
            {renderThemeIcon(theme)}
            <span className="hidden md:inline">{t(`nav.theme.${theme}`)}</span>
            <ChevronDown className="w-3 h-3 text-slate-400 shrink-0" />
          </button>

          {themeMenuOpen && (
            <div
              role="menu"
              aria-label={t('settings.themeLabel')}
              className="absolute right-0 top-full mt-1.5 z-50 min-w-[144px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-1 space-y-0.5"
            >
              {THEME_OPTIONS.map((mode) => {
                const isActive = theme === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isActive}
                    onClick={() => handleSelectTheme(mode)}
                    className={`w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors ${
                      isActive
                        ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                        : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800/70'
                    }`}
                  >
                    {renderThemeIcon(mode)}
                    <span className="flex-1 text-left">{t(`nav.theme.${mode}`)}</span>
                    {isActive && (
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {user && (
          <div className="hidden md:flex items-center gap-2 pl-2 border-l border-slate-200 dark:border-slate-800">
            <div className="flex flex-col items-end leading-tight">
              <span className="text-xs font-medium text-slate-800 dark:text-slate-200">
                {user.fullName || user.username}
              </span>
              <span className="text-[10px] text-slate-500 dark:text-slate-400">
                {user.fullName
                  ? `${user.username} · ${t(`roles.${user.role}`)}`
                  : t(`roles.${user.role}`)}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void logout()}
              title={t('nav.logout')}
              className="p-1.5 rounded-md text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        )}

        <div ref={mobileMenuContainerRef} className="md:hidden relative">
          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            aria-expanded={mobileMenuOpen}
            aria-label={mobileMenuOpen ? t('nav.closeMenu') : t('nav.menu')}
            title={mobileMenuOpen ? t('nav.closeMenu') : t('nav.menu')}
            className="p-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          </button>

          {mobileMenuOpen && (
            <div className="absolute right-0 top-full mt-2 z-50 w-60 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-2 space-y-1">
              {user && (
                <div className="px-3 py-2 border-b border-slate-100 dark:border-slate-800 mb-1">
                  <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                    {user.fullName || user.username}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                    {user.fullName
                      ? `${user.username} · ${t(`roles.${user.role}`)}`
                      : t(`roles.${user.role}`)}
                  </div>
                </div>
              )}

              <Link to="/dashboard" className={mobileNavLinkClass('/dashboard')}>
                <LayoutDashboard className="w-4 h-4 shrink-0" />
                <span>{t('nav.dashboard')}</span>
              </Link>
              <Link to="/start" className={mobileNavLinkClass('/start')}>
                <Star className="w-4 h-4 shrink-0" />
                <span>{t('nav.startCharts')}</span>
              </Link>
              <Link to="/settings" className={mobileNavLinkClass('/settings')}>
                <Settings className="w-4 h-4 shrink-0" />
                <span>{t('nav.settings')}</span>
              </Link>
              {(user?.role === 'admin' || user?.role === 'superadmin') && (
                <Link to="/admin/users" className={mobileNavLinkClass('/admin/users')}>
                  <Users className="w-4 h-4 shrink-0" />
                  <span>{t('nav.users')}</span>
                </Link>
              )}
              {user?.role === 'superadmin' && (
                <Link to="/admin/system" className={mobileNavLinkClass('/admin/system')}>
                  <Shield className="w-4 h-4 shrink-0" />
                  <span>{t('nav.system')}</span>
                </Link>
              )}

              <div className="pt-1 mt-1 border-t border-slate-100 dark:border-slate-800 space-y-1">
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    setChangelogOpen(true);
                  }}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-md text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70"
                >
                  <span>{t('changelog.title')}</span>
                  <span className="font-mono text-[10px] rounded border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                    v{APP_VERSION}
                  </span>
                </button>

                {user && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      void logout();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
                  >
                    <LogOut className="w-4 h-4 shrink-0" />
                    <span>{t('nav.logout')}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
      <ChangelogModal open={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </header>
  );
}
