import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { HostDto } from '@nettopo-rtg/shared';
import { hostsApi } from '../../api/client';
import { useAuth } from '../../context/AuthContext';
import { TopNavbar } from './TopNavbar';
import { CollapsibleSidebar } from '../Sidebar/CollapsibleSidebar';

const LS_SIDEBAR_COLLAPSED = 'nettopo_rtg_sidebar_collapsed';
const LS_SIDEBAR_WIDTH = 'nettopo_rtg_sidebar_width';
const DEFAULT_SIDEBAR_WIDTH = 288;
const MIN_SIDEBAR_WIDTH = 240;

function getMaxSidebarWidth(): number {
  if (typeof window === 'undefined') return 480;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.floor(window.innerWidth / 3));
}

function clampSidebarWidth(width: number): number {
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(getMaxSidebarWidth(), Math.round(width)));
}

function readInitialSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(LS_SIDEBAR_COLLAPSED) === 'true';
  } catch {
    return false;
  }
}

function readInitialSidebarWidth(): number {
  try {
    const raw = Number(localStorage.getItem(LS_SIDEBAR_WIDTH));
    if (Number.isFinite(raw) && raw >= MIN_SIDEBAR_WIDTH) {
      return clampSidebarWidth(raw);
    }
  } catch {
    // ignore
  }
  return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
}

export function AppShell({ children }: { children: ReactNode }) {
  const { user, updatePreferences } = useAuth();
  const [hosts, setHosts] = useState<HostDto[]>([]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [sidebarWidth, setSidebarWidth] = useState<number>(readInitialSidebarWidth);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  useEffect(() => {
    if (!user) return;
    setSidebarCollapsed(user.sidebarCollapsed);
    if (user.sidebarWidth !== null && user.sidebarWidth !== undefined) {
      const clamped = clampSidebarWidth(user.sidebarWidth);
      setSidebarWidth(clamped);
      try {
        localStorage.setItem(LS_SIDEBAR_WIDTH, String(clamped));
      } catch {
        // ignore
      }
    }
    try {
      localStorage.setItem(LS_SIDEBAR_COLLAPSED, String(user.sidebarCollapsed));
    } catch {
      // ignore
    }
  }, [user?.id]);

  useEffect(() => {
    const onWindowResize = () => {
      setSidebarWidth((prev) => clampSidebarWidth(prev));
      if (window.innerWidth >= 768) {
        setMobileSidebarOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMobileSidebarOpen(false);
      }
    };
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const handleToggleCollapse = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LS_SIDEBAR_COLLAPSED, String(next));
      } catch {
        // ignore
      }
      void updatePreferences({ sidebarCollapsed: next }).catch(() => {});
      return next;
    });
  }, [updatePreferences]);

  const handleResizeWidth = useCallback(
    (nextWidth: number, commit: boolean) => {
      const clamped = clampSidebarWidth(nextWidth);
      setSidebarWidth(clamped);
      if (commit) {
        try {
          localStorage.setItem(LS_SIDEBAR_WIDTH, String(clamped));
        } catch {
          // ignore
        }
        void updatePreferences({ sidebarWidth: clamped }).catch(() => {});
      }
    },
    [updatePreferences],
  );

  const loadHosts = useCallback(async () => {
    try {
      const res = await hostsApi.list();
      setHosts(res.hosts);
    } catch {
      // handled by auth/network boundary
    }
  }, []);

  useEffect(() => {
    void loadHosts();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadHosts();
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [loadHosts]);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-slate-50 dark:bg-slate-950">
      <TopNavbar
        mobileSidebarOpen={mobileSidebarOpen}
        onToggleMobileSidebar={() => setMobileSidebarOpen((v) => !v)}
      />
      <div className="flex-1 flex min-h-0 overflow-hidden">
        <CollapsibleSidebar
          hosts={hosts}
          collapsed={sidebarCollapsed}
          width={sidebarWidth}
          mobileOpen={mobileSidebarOpen}
          onCloseMobile={() => setMobileSidebarOpen(false)}
          onToggleCollapse={handleToggleCollapse}
          onResizeWidth={handleResizeWidth}
        />
        <main className="flex-1 overflow-y-auto min-w-0">{children}</main>
      </div>
    </div>
  );
}
