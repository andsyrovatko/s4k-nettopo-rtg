import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  formatRelativeDuration,
  formatRelativeOffset,
  resolveTimeRange,
  type GridColumns,
} from '@nettopo-rtg/shared';
import { useAuth } from './AuthContext';
import { useBranding } from './BrandingContext';

export type RefreshIntervalSec = 0 | 15 | 30 | 60 | 300;

interface RangePair {
  from: string;
  to: string;
}

export interface TimeRangeContextValue {
  fromExpr: string;
  toExpr: string;
  resolvedFrom: number;
  resolvedTo: number;
  isLive: boolean;
  canZoomBack: boolean;
  refreshIntervalSec: RefreshIntervalSec;
  showPeaks: boolean;
  showInterpolatedPoints: boolean;
  syncTooltips: boolean;
  gridColumns: GridColumns;
  refreshTick: number;
  setRange: (from: string, to: string, pushHistory?: boolean) => void;
  zoomToTimestamps: (fromTs: number, toTs: number) => void;
  zoomBack: () => void;
  zoomOut: () => void;
  step: (direction: -1 | 1) => void;
  snapToNow: () => void;
  setRefreshIntervalSec: (sec: RefreshIntervalSec) => void;
  toggleShowPeaks: () => void;
  toggleShowInterpolatedPoints: () => void;
  toggleSyncTooltips: () => void;
  setGridColumns: (cols: GridColumns) => void;
  triggerRefresh: () => void;
}

const TimeRangeContext = createContext<TimeRangeContextValue | null>(null);

const DEFAULT_FROM = 'now-6h';
const DEFAULT_TO = 'now';
const MIN_ZOOM_SPAN_SEC = 300;
const LS_GRID_COLS = 'nettopo_rtg_grid_cols';
const LS_SHOW_PEAKS = 'nettopo_rtg_show_peaks';
const LS_SHOW_INTERP_POINTS = 'nettopo_rtg_show_interpolated_points';
const LS_SYNC_TOOLTIPS = 'nettopo_rtg_sync_tooltips';
const SS_TIME_FROM = 'nettopo_rtg_time_from';
const SS_TIME_TO = 'nettopo_rtg_time_to';

function readInitialGridCols(): GridColumns {
  try {
    const val = Number(localStorage.getItem(LS_GRID_COLS));
    if (val === 1 || val === 2 || val === 3) return val;
  } catch {
    // ignore
  }
  return 2;
}

function readInitialShowPeaks(): boolean {
  try {
    const val = localStorage.getItem(LS_SHOW_PEAKS);
    if (val === 'false') return false;
    if (val === 'true') return true;
  } catch {
    // ignore
  }
  return true;
}

function readInitialShowInterpolatedPoints(): boolean {
  try {
    const val = localStorage.getItem(LS_SHOW_INTERP_POINTS);
    if (val === 'false') return false;
    if (val === 'true') return true;
  } catch {
    // ignore
  }
  return true;
}

function readInitialSyncTooltips(): boolean {
  try {
    return localStorage.getItem(LS_SYNC_TOOLTIPS) === 'true';
  } catch {
    // ignore
  }
  return false;
}

function readInitialTimeRange(searchParams: URLSearchParams): RangePair {
  const urlFrom = searchParams.get('from');
  const urlTo = searchParams.get('to');
  if (urlFrom && urlTo && resolveTimeRange(urlFrom, urlTo) !== null) {
    return { from: urlFrom, to: urlTo };
  }
  try {
    const ssFrom = sessionStorage.getItem(SS_TIME_FROM);
    const ssTo = sessionStorage.getItem(SS_TIME_TO);
    if (ssFrom && ssTo && resolveTimeRange(ssFrom, ssTo) !== null) {
      return { from: ssFrom, to: ssTo };
    }
  } catch {
    // ignore
  }
  return { from: DEFAULT_FROM, to: DEFAULT_TO };
}

export function gridColumnsClass(cols: GridColumns): string {
  switch (cols) {
    case 1:
      return 'grid-cols-1';
    case 3:
      return 'grid-cols-1 md:grid-cols-2 2xl:grid-cols-3';
    case 2:
    default:
      return 'grid-cols-1 xl:grid-cols-2';
  }
}

export function TimeRangeProvider({ children }: { children: ReactNode }) {
  const { user, updatePreferences } = useAuth();
  const { demoMode } = useBranding();
  const [searchParams, setSearchParams] = useSearchParams();
  const [zoomStack, setZoomStack] = useState<RangePair[]>([]);
  const [refreshIntervalSec, setRefreshIntervalSec] = useState<RefreshIntervalSec>(60);
  const [showPeaks, setShowPeaks] = useState<boolean>(readInitialShowPeaks);
  const [showInterpolatedPoints, setShowInterpolatedPoints] = useState<boolean>(
    readInitialShowInterpolatedPoints,
  );
  const [syncTooltips, setSyncTooltips] = useState<boolean>(readInitialSyncTooltips);
  const [gridColumns, setGridColumnsState] = useState<GridColumns>(readInitialGridCols);
  const [refreshTick, setRefreshTick] = useState<number>(0);

  const [{ from: fromExpr, to: toExpr }, setRangeState] = useState<RangePair>(() =>
    readInitialTimeRange(searchParams),
  );

  // Sync from authenticated user profile on load
  useEffect(() => {
    if (!user) return;
    const userSyncTooltips = Boolean(user.syncTooltips);
    setShowPeaks(user.showPeaks);
    setShowInterpolatedPoints(user.showInterpolatedPoints);
    setSyncTooltips(userSyncTooltips);
    setGridColumnsState(user.gridColumns);
    try {
      localStorage.setItem(LS_SHOW_PEAKS, String(user.showPeaks));
      localStorage.setItem(LS_SHOW_INTERP_POINTS, String(user.showInterpolatedPoints));
      localStorage.setItem(LS_SYNC_TOOLTIPS, String(userSyncTooltips));
      localStorage.setItem(LS_GRID_COLS, String(user.gridColumns));
    } catch {
      // ignore
    }
  }, [user?.id]);

  // Sync from explicit URL query params if present, but never reset on route changes without params
  useEffect(() => {
    const urlFrom = searchParams.get('from');
    const urlTo = searchParams.get('to');
    if (urlFrom && urlTo && resolveTimeRange(urlFrom, urlTo) !== null) {
      setRangeState((prev) => {
        if (prev.from === urlFrom && prev.to === urlTo) {
          return prev;
        }
        try {
          sessionStorage.setItem(SS_TIME_FROM, urlFrom);
          sessionStorage.setItem(SS_TIME_TO, urlTo);
        } catch {
          // ignore
        }
        return { from: urlFrom, to: urlTo };
      });
    }
  }, [searchParams]);

  const isLive = toExpr.trim() === 'now';

  const nowSec = Math.floor(Date.now() / 1000);
  const resolved = useMemo(
    () => resolveTimeRange(fromExpr, toExpr, nowSec) ?? { from: nowSec - 21600, to: nowSec },
    [fromExpr, toExpr, nowSec, refreshTick],
  );

  const applyRangeToUrl = useCallback(
    (from: string, to: string) => {
      setRangeState({ from, to });
      try {
        sessionStorage.setItem(SS_TIME_FROM, from);
        sessionStorage.setItem(SS_TIME_TO, to);
      } catch {
        // ignore
      }
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('from', from);
          next.set('to', to);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const setRange = useCallback(
    (from: string, to: string, pushHistory: boolean = true) => {
      if (pushHistory && (from !== fromExpr || to !== toExpr)) {
        setZoomStack((prev) => [...prev.slice(-19), { from: fromExpr, to: toExpr }]);
      }
      applyRangeToUrl(from, to);
    },
    [applyRangeToUrl, fromExpr, toExpr],
  );

  const zoomToTimestamps = useCallback(
    (fromTs: number, toTs: number) => {
      const now = Math.floor(Date.now() / 1000);
      const start = Math.floor(Math.min(fromTs, toTs));
      let end = Math.floor(Math.max(fromTs, toTs));
      if (end - start < MIN_ZOOM_SPAN_SEC) {
        end = start + MIN_ZOOM_SPAN_SEC;
      }
      const nextFrom = formatRelativeOffset(start, now);
      const nextTo = end >= now - 5 ? 'now' : formatRelativeOffset(end, now);
      setRange(nextFrom, nextTo, true);
    },
    [setRange],
  );

  const zoomBack = useCallback(() => {
    setZoomStack((prev) => {
      if (prev.length === 0) {
        return prev;
      }
      const last = prev[prev.length - 1]!;
      applyRangeToUrl(last.from, last.to);
      return prev.slice(0, -1);
    });
  }, [applyRangeToUrl]);

  const zoomOut = useCallback(() => {
    const now = Math.floor(Date.now() / 1000);
    const span = Math.max(MIN_ZOOM_SPAN_SEC, resolved.to - resolved.from);
    const halfExtra = Math.floor(span / 2);
    const newTo = Math.min(now, resolved.to + halfExtra);
    const newFrom = Math.max(0, newTo - span * 2);
    if (newTo >= now - 5) {
      setRange(formatRelativeOffset(now - span * 2, now), 'now', true);
    } else {
      setRange(formatRelativeOffset(newFrom, now), formatRelativeOffset(newTo, now), true);
    }
  }, [resolved.from, resolved.to, setRange]);

  const step = useCallback(
    (direction: -1 | 1) => {
      const now = Math.floor(Date.now() / 1000);
      const span = Math.max(MIN_ZOOM_SPAN_SEC, resolved.to - resolved.from);
      const shift = Math.max(60, Math.floor(span * 0.5)) * direction;

      let newFrom = Math.max(0, resolved.from + shift);
      const newTo = newFrom + span;
      if (newTo >= now - 5) {
        newFrom = Math.max(0, now - span);
        setRange(formatRelativeOffset(newFrom, now), 'now', false);
        return;
      }
      setRange(formatRelativeOffset(newFrom, now), formatRelativeOffset(newTo, now), false);
    },
    [resolved.from, resolved.to, setRange],
  );

  const snapToNow = useCallback(() => {
    const span = Math.max(MIN_ZOOM_SPAN_SEC, resolved.to - resolved.from);
    setRange(formatRelativeDuration(span), 'now', true);
  }, [resolved.from, resolved.to, setRange]);

  const toggleShowPeaks = useCallback(() => {
    setShowPeaks((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LS_SHOW_PEAKS, String(next));
      } catch {
        // ignore
      }
      void updatePreferences({ showPeaks: next }).catch(() => {});
      return next;
    });
  }, [updatePreferences]);

  const toggleShowInterpolatedPoints = useCallback(() => {
    setShowInterpolatedPoints((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LS_SHOW_INTERP_POINTS, String(next));
      } catch {
        // ignore
      }
      void updatePreferences({ showInterpolatedPoints: next }).catch(() => {});
      return next;
    });
  }, [updatePreferences]);

  const toggleSyncTooltips = useCallback(() => {
    const next = !syncTooltips;
    setSyncTooltips(next);
    try {
      localStorage.setItem(LS_SYNC_TOOLTIPS, String(next));
    } catch {
      // ignore
    }
    if (user && !demoMode) {
      void updatePreferences({ syncTooltips: next }).catch(() => {});
    }
  }, [syncTooltips, user, demoMode, updatePreferences]);

  const setGridColumns = useCallback(
    (cols: GridColumns) => {
      setGridColumnsState(cols);
      try {
        localStorage.setItem(LS_GRID_COLS, String(cols));
      } catch {
        // ignore
      }
      void updatePreferences({ gridColumns: cols }).catch(() => {});
    },
    [updatePreferences],
  );

  const triggerRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!isLive || refreshIntervalSec === 0) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        setRefreshTick((t) => t + 1);
      }
    }, refreshIntervalSec * 1000);
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        setRefreshTick((t) => t + 1);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isLive, refreshIntervalSec]);

  return (
    <TimeRangeContext.Provider
      value={{
        fromExpr,
        toExpr,
        resolvedFrom: resolved.from,
        resolvedTo: resolved.to,
        isLive,
        canZoomBack: zoomStack.length > 0,
        refreshIntervalSec,
        showPeaks,
        showInterpolatedPoints,
        syncTooltips,
        gridColumns,
        refreshTick,
        setRange,
        zoomToTimestamps,
        zoomBack,
        zoomOut,
        step,
        snapToNow,
        setRefreshIntervalSec,
        toggleShowPeaks,
        toggleShowInterpolatedPoints,
        toggleSyncTooltips,
        setGridColumns,
        triggerRefresh,
      }}
    >
      {children}
    </TimeRangeContext.Provider>
  );
}

export function useTimeRange(): TimeRangeContextValue {
  const ctx = useContext(TimeRangeContext);
  if (!ctx) {
    throw new Error('useTimeRange must be used within TimeRangeProvider');
  }
  return ctx;
}
