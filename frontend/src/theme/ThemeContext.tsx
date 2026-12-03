import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { ThemeMode } from '@nettopo-rtg/shared';

const STORAGE_KEY = 'nettopo_rtg_theme';

export interface ChartThemeTokens {
  axisStroke: string;
  gridStroke: string;
  inFill: string;
  inStroke: string;
  outStroke: string;
  inPeakStroke: string;
  outPeakStroke: string;
  selectFill: string;
}

const LIGHT_TOKENS: ChartThemeTokens = {
  axisStroke: '#475569',
  gridStroke: 'rgba(148, 163, 184, 0.25)',
  inFill: 'rgba(16, 185, 129, 0.35)',
  inStroke: '#059669',
  outStroke: '#2563eb',
  inPeakStroke: 'rgba(5, 150, 105, 0.65)',
  outPeakStroke: 'rgba(37, 99, 235, 0.65)',
  selectFill: 'rgba(59, 130, 246, 0.18)',
};

const DARK_TOKENS: ChartThemeTokens = {
  axisStroke: '#94a3b8',
  gridStroke: 'rgba(148, 163, 184, 0.16)',
  inFill: 'rgba(16, 185, 129, 0.32)',
  inStroke: '#34d399',
  outStroke: '#60a5fa',
  inPeakStroke: 'rgba(52, 211, 153, 0.68)',
  outPeakStroke: 'rgba(96, 165, 250, 0.68)',
  selectFill: 'rgba(96, 165, 250, 0.22)',
};

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'light' || saved === 'dark' || saved === 'system') {
      return saved;
    }
  } catch {
    // ignore
  }
  return 'system';
}

function getSystemDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export interface ThemeContextValue {
  theme: ThemeMode;
  resolvedTheme: 'light' | 'dark';
  setTheme: (mode: ThemeMode) => void;
  chartTokens: ChartThemeTokens;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>(readInitialTheme);
  const [systemDark, setSystemDark] = useState<boolean>(getSystemDark);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolvedTheme: 'light' | 'dark' =
    theme === 'system' ? (systemDark ? 'dark' : 'light') : theme;

  useEffect(() => {
    document.documentElement.classList.toggle('dark', resolvedTheme === 'dark');
  }, [resolvedTheme]);

  const setTheme = useCallback((mode: ThemeMode) => {
    setThemeState(mode);
    try {
      localStorage.setItem(STORAGE_KEY, mode);
    } catch {
      // ignore
    }
  }, []);

  const chartTokens = useMemo(
    () => (resolvedTheme === 'dark' ? DARK_TOKENS : LIGHT_TOKENS),
    [resolvedTheme],
  );

  return (
    <ThemeContext.Provider value={{ theme, resolvedTheme, setTheme, chartTokens }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within ThemeProvider');
  }
  return ctx;
}
