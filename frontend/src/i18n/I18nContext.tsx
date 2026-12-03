import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { LanguageCode } from '@nettopo-rtg/shared';
import { useBranding } from '../context/BrandingContext';
import en from './locales/en.json';
import ru from './locales/ru.json';
import uk from './locales/uk.json';

type Dictionary = Record<string, unknown>;

const DICTIONARIES: Record<LanguageCode, Dictionary> = { en, ru, uk };
const ALL_LANGUAGES: LanguageCode[] = ['en', 'uk', 'ru'];
const STORAGE_KEY = 'nettopo_rtg_lang';

export const SHORT_LANGUAGE_LABELS: Record<LanguageCode, string> = {
  en: 'EN',
  uk: 'UA',
  ru: 'RU',
};

export const FULL_LANGUAGE_LABELS: Record<LanguageCode, string> = {
  en: 'English (EN)',
  uk: 'Українська (UA)',
  ru: 'Русский (RU)',
};

function lookupKey(dict: Dictionary, path: string): string | null {
  let curr: unknown = dict;
  for (const part of path.split('.')) {
    if (typeof curr !== 'object' || curr === null || !(part in curr)) {
      return null;
    }
    curr = (curr as Record<string, unknown>)[part];
  }
  return typeof curr === 'string' ? curr : null;
}

function readStoredLanguage(): LanguageCode | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'ru' || saved === 'uk') {
      return saved;
    }
  } catch {
    // ignore
  }
  return null;
}

export interface I18nContextValue {
  language: LanguageCode;
  enabledLanguages: LanguageCode[];
  defaultLanguage: LanguageCode;
  setLanguage: (lang: LanguageCode) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const branding = useBranding();
  const [preferredLanguage, setPreferredLanguage] = useState<LanguageCode | null>(readStoredLanguage);

  const enabledLanguages = useMemo<LanguageCode[]>(
    () =>
      branding.enabledLanguages && branding.enabledLanguages.length > 0
        ? branding.enabledLanguages
        : ALL_LANGUAGES,
    [branding.enabledLanguages],
  );

  const defaultLanguage = useMemo<LanguageCode>(() => {
    if (branding.defaultLanguage && enabledLanguages.includes(branding.defaultLanguage)) {
      return branding.defaultLanguage;
    }
    if (enabledLanguages.includes('en')) {
      return 'en';
    }
    return enabledLanguages[0] ?? 'en';
  }, [branding.defaultLanguage, enabledLanguages]);

  const language: LanguageCode =
    preferredLanguage !== null && enabledLanguages.includes(preferredLanguage)
      ? preferredLanguage
      : defaultLanguage;

  const setLanguage = useCallback(
    (lang: LanguageCode) => {
      if (!enabledLanguages.includes(lang)) {
        setPreferredLanguage(null);
        return;
      }
      setPreferredLanguage(lang);
      try {
        localStorage.setItem(STORAGE_KEY, lang);
      } catch {
        // ignore
      }
    },
    [enabledLanguages],
  );

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  const t = useCallback(
    (key: string, vars?: Record<string, string | number>): string => {
      let template = lookupKey(DICTIONARIES[language], key) ?? lookupKey(en, key) ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          template = template.replaceAll(`{{${k}}}`, String(v));
        }
      }
      return template;
    },
    [language],
  );

  return (
    <I18nContext.Provider
      value={{ language, enabledLanguages, defaultLanguage, setLanguage, t }}
    >
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within I18nProvider');
  }
  return ctx;
}
