import { useEffect, useRef } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { ThemeProvider } from './theme/ThemeContext';
import { I18nProvider, useI18n } from './i18n/I18nContext';
import { BrandingProvider, useBranding } from './context/BrandingContext';
import { AuthProvider, useAuth } from './context/AuthContext';
import { TimeRangeProvider } from './context/TimeRangeContext';
import { StartChartsProvider, useStartCharts } from './context/StartChartsContext';
import { AppShell } from './components/Layout/AppShell';
import { DemoBanner } from './components/Layout/DemoBanner';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { StartChartsPage } from './pages/StartChartsPage';
import { HostDetailPage } from './pages/HostDetailPage';
import { MultiViewPage } from './pages/MultiViewPage';
import { SettingsPage } from './pages/SettingsPage';
import { AdminUsersPage } from './pages/AdminUsersPage';
import { AdminSystemPage } from './pages/AdminSystemPage';

function HomeRedirect() {
  const { charts, loading } = useStartCharts();
  const { t } = useI18n();

  if (loading) {
    return (
      <div className="p-6 text-sm text-slate-500">{t('common.loading')}</div>
    );
  }

  return <Navigate to={charts.length > 0 ? '/start' : '/dashboard'} replace />;
}

const DEMO_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEMO_ACTIVITY_EVENTS: readonly (keyof WindowEventMap)[] = [
  'mousemove',
  'keydown',
  'click',
  'scroll',
  'touchstart',
];

function ProtectedRoutes() {
  const { user, loading, logout } = useAuth();
  const { demoMode } = useBranding();
  const navigate = useNavigate();
  const { t } = useI18n();
  const isLoggingOutRef = useRef(false);

  useEffect(() => {
    if (demoMode !== true || !user) {
      return;
    }

    isLoggingOutRef.current = false;
    let timerId: number | undefined;
    let lastResetAt = 0;

    const scheduleLogout = () => {
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
      timerId = window.setTimeout(() => {
        if (isLoggingOutRef.current) {
          return;
        }
        isLoggingOutRef.current = true;
        void logout().finally(() => {
          navigate('/login', { replace: true });
        });
      }, DEMO_IDLE_TIMEOUT_MS);
    };

    const handleActivity = () => {
      const now = Date.now();
      if (now - lastResetAt < 1000) {
        return;
      }
      lastResetAt = now;
      scheduleLogout();
    };

    scheduleLogout();
    for (const eventName of DEMO_ACTIVITY_EVENTS) {
      window.addEventListener(eventName, handleActivity, { passive: true, capture: true });
    }

    return () => {
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
      for (const eventName of DEMO_ACTIVITY_EVENTS) {
        window.removeEventListener(eventName, handleActivity, { capture: true });
      }
    };
  }, [demoMode, user, logout, navigate]);

  if (loading) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center text-sm text-slate-500">
        {t('common.loading')}
      </div>
    );
  }

  if (!user) {
    return <LoginPage />;
  }

  return (
    <TimeRangeProvider>
      <StartChartsProvider>
        <AppShell>
          <Routes>
            <Route path="/" element={<HomeRedirect />} />
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/start" element={<StartChartsPage />} />
            <Route path="/hosts/:id" element={<HostDetailPage />} />
            <Route path="/ports" element={<MultiViewPage />} />
            <Route path="/multi" element={<MultiViewPage />} />
            <Route path="/view" element={<MultiViewPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            {(user.role === 'admin' || user.role === 'superadmin') && (
              <Route path="/admin/users" element={<AdminUsersPage />} />
            )}
            {user.role === 'superadmin' && (
              <Route path="/admin/system" element={<AdminSystemPage />} />
            )}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </AppShell>
      </StartChartsProvider>
    </TimeRangeProvider>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <BrandingProvider>
        <I18nProvider>
          <AuthProvider>
            <BrowserRouter>
              <div className="h-screen flex flex-col overflow-hidden bg-slate-50 dark:bg-slate-950">
                <DemoBanner />
                <ProtectedRoutes />
              </div>
            </BrowserRouter>
          </AuthProvider>
        </I18nProvider>
      </BrandingProvider>
    </ThemeProvider>
  );
}
