import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { BrandingDto } from '@nettopo-rtg/shared';
import { systemApi } from '../api/client';

const DEFAULT_BRANDING: BrandingDto = {
  appName: 'Router Traffic Grapher',
  appShortTag: 'RTG',
  appSubtitle: 'Network Interface Monitoring',
  appAuthor: '',
  enabledLanguages: ['en', 'uk', 'ru'],
  defaultLanguage: 'en',
  showGithubLink: true,
  githubUrl: 'https://github.com/andsyrovatko/s4k-nettopo-rtg',
};

const BrandingContext = createContext<BrandingDto>(DEFAULT_BRANDING);

export function BrandingProvider({ children }: { children: ReactNode }) {
  const [branding, setBranding] = useState<BrandingDto>(DEFAULT_BRANDING);

  useEffect(() => {
    let cancelled = false;
    void systemApi
      .getBranding()
      .then((res) => {
        if (!cancelled && res?.appName) {
          setBranding(res);
        }
      })
      .catch(() => {
        // fallback to defaults
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    document.title = branding.appName;
    const appleTitleMeta = document.querySelector('meta[name="apple-mobile-web-app-title"]');
    if (appleTitleMeta) {
      appleTitleMeta.setAttribute('content', branding.appShortTag);
    }
  }, [branding.appName, branding.appShortTag]);

  return <BrandingContext.Provider value={branding}>{children}</BrandingContext.Provider>;
}

export function useBranding(): BrandingDto {
  return useContext(BrandingContext);
}
