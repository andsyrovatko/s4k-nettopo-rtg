import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type {
  BrandingDto,
  ChangelogReleaseDto,
  ChangelogResponseDto,
  ChangelogSectionDto,
  ChangelogTag,
  HealthCheckDto,
} from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import type { PollerBridge } from '../worker/bridge.js';

const RELEASE_RE = /^##\s+\[?([^\]\s]+)\]?\s*-\s*(\d{4}-\d{2}-\d{2})/;
const SECTION_RE = /^###\s+(.+)$/;
const ITEM_RE = /^-\s+(?:\[(NEW|FIX|SECURITY|IMPROVEMENT)\]\s+)?(.+)$/;

function readChangelogFile(lang?: string): string | null {
  const normalized = typeof lang === 'string' ? lang.trim().toLowerCase() : 'en';
  const filenames =
    normalized === 'uk' || normalized === 'ua'
      ? ['CHANGELOG.uk.md', 'CHANGELOG.md']
      : ['CHANGELOG.md'];

  for (const filename of filenames) {
    const candidates = [
      path.resolve(process.cwd(), filename),
      path.resolve(fileURLToPath(new URL(`../../../${filename}`, import.meta.url))),
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          return fs.readFileSync(p, 'utf8');
        }
      } catch {
        // try next candidate
      }
    }
  }
  return null;
}

function readPackageVersion(): string {
  const candidates = [
    path.resolve(process.cwd(), 'version.ts'),
    path.resolve(fileURLToPath(new URL('../../../version.ts', import.meta.url))),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8');
        const m = /APP_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(raw);
        if (m && m[1]) return m[1];
      }
    } catch {
      // ignore
    }
  }
  return '0.4.6-beta';
}

function parseChangelog(markdown: string): ChangelogReleaseDto[] {
  const releases: ChangelogReleaseDto[] = [];
  let currentRelease: ChangelogReleaseDto | null = null;
  let currentSection: ChangelogSectionDto | null = null;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const relMatch = RELEASE_RE.exec(line);
    if (relMatch && relMatch[1] && relMatch[2]) {
      currentRelease = {
        version: relMatch[1].replace(/^v/i, ''),
        date: relMatch[2],
        sections: [],
      };
      releases.push(currentRelease);
      currentSection = null;
      continue;
    }

    const secMatch = SECTION_RE.exec(line);
    if (secMatch && secMatch[1] && currentRelease) {
      currentSection = {
        heading: secMatch[1].trim(),
        items: [],
      };
      currentRelease.sections.push(currentSection);
      continue;
    }

    const itemMatch = ITEM_RE.exec(line);
    if (itemMatch && itemMatch[2] && currentRelease) {
      if (!currentSection) {
        currentSection = { heading: 'Changes', items: [] };
        currentRelease.sections.push(currentSection);
      }
      const tag = (itemMatch[1] as ChangelogTag | undefined) ?? 'IMPROVEMENT';
      currentSection.items.push({
        tag,
        text: itemMatch[2].trim(),
      });
    }
  }

  return releases;
}

export function registerHealthRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  config: AppConfig,
  pollerBridge?: PollerBridge,
): void {
  app.get('/manifest.webmanifest', async (_request, reply) => {
    const manifest = {
      name: config.branding.appName,
      short_name: config.branding.appShortTag,
      description: config.branding.appSubtitle,
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: '#0f172a',
      theme_color: '#0f172a',
      icons: [
        {
          src: '/icons/icon-192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'any maskable',
        },
        {
          src: '/icons/icon-512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'any maskable',
        },
        {
          src: '/icons/apple-touch-icon.png',
          sizes: '180x180',
          type: 'image/png',
        },
      ],
    };
    return reply
      .code(200)
      .header('Content-Type', 'application/manifest+json; charset=utf-8')
      .send(manifest);
  });

  app.get('/api/branding', async (_request, reply) => {
    const body: BrandingDto = {
      ...config.branding,
      enabledLanguages: config.enabledLanguages,
      defaultLanguage: config.defaultLanguage,
      showGithubLink: config.showGithubLink,
      githubUrl: config.githubUrl,
      demoMode: config.demoMode,
      ...(config.demoMode
        ? {
            demoCredentials: {
              superadmin: {
                username: config.adminUser,
                password: config.adminPassword,
              },
              viewer: {
                username: 'viewer',
                password: 'viewer',
              },
            },
          }
        : {}),
    };
    return reply.code(200).send(body);
  });

  app.get('/api/health', async (_request, reply) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const uptimeSec = Math.floor(process.uptime());
    const publicBranding: BrandingDto = {
      ...config.branding,
      enabledLanguages: config.enabledLanguages,
      defaultLanguage: config.defaultLanguage,
      showGithubLink: config.showGithubLink,
      githubUrl: config.githubUrl,
      demoMode: config.demoMode,
    };

    try {
      db.prepare('SELECT 1 AS ok').get();

      const workerFresh = pollerBridge
        ? timestamp - pollerBridge.getTelemetry().lastHeartbeatAt <= 60
        : true;

      const body: HealthCheckDto = {
        status: workerFresh ? 'ok' : 'degraded',
        db: 'connected',
        uptimeSec,
        timestamp,
        branding: publicBranding,
      };
      return reply.code(workerFresh ? 200 : 503).send(body);
    } catch {
      const body: HealthCheckDto = {
        status: 'degraded',
        db: 'error',
        uptimeSec,
        timestamp,
        branding: publicBranding,
      };
      return reply.code(503).send(body);
    }
  });

  app.get<{ Querystring: { lang?: string } }>('/api/changelog', async (request, reply) => {
    const raw = readChangelogFile(request.query.lang);
    const releases = raw ? parseChangelog(raw) : [];
    const currentVersion = releases[0]?.version ?? readPackageVersion();
    const body: ChangelogResponseDto = {
      currentVersion,
      releases,
    };
    return reply.code(200).send(body);
  });
}
