import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import type { GridColumns, LanguageCode, ThemeMode, UserDto } from '@nettopo-rtg/shared';
import { authApi } from '../api/client';
import { useI18n } from '../i18n/I18nContext';
import { useTheme } from '../theme/ThemeContext';

export interface UserPreferencesPatch {
  theme?: ThemeMode;
  language?: LanguageCode;
  gridColumns?: GridColumns;
  sidebarCollapsed?: boolean;
  sidebarWidth?: number | null;
  showPeaks?: boolean;
  showInterpolatedPoints?: boolean;
  syncTooltips?: boolean;
}

export interface AuthContextValue {
  user: UserDto | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshMe: () => Promise<void>;
  updatePreferences: (prefs: UserPreferencesPatch) => Promise<void>;
  updateProfile: (fullName: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const { setLanguage } = useI18n();
  const { setTheme } = useTheme();

  const applyUserPreferences = useCallback(
    (u: UserDto) => {
      setTheme(u.theme);
      setLanguage(u.language);
    },
    [setLanguage, setTheme],
  );

  const refreshMe = useCallback(async () => {
    try {
      const res = await authApi.me();
      setUser(res.user);
      applyUserPreferences(res.user);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, [applyUserPreferences]);

  useEffect(() => {
    void refreshMe();
  }, [refreshMe]);

  const login = useCallback(
    async (username: string, password: string) => {
      const res = await authApi.login(username, password);
      setUser(res.user);
      applyUserPreferences(res.user);
    },
    [applyUserPreferences],
  );

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } finally {
      setUser(null);
    }
  }, []);

  const updatePreferences = useCallback(
    async (prefs: UserPreferencesPatch) => {
      if (prefs.theme) {
        setTheme(prefs.theme);
      }
      if (prefs.language) {
        setLanguage(prefs.language);
      }
      const res = await authApi.updatePreferences(prefs);
      if (res.user) {
        setUser(res.user);
      }
    },
    [setLanguage, setTheme],
  );

  const updateProfile = useCallback(async (fullName: string) => {
    const res = await authApi.updateProfile(fullName);
    if (res.user) {
      setUser(res.user);
    }
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, refreshMe, updatePreferences, updateProfile }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return ctx;
}
