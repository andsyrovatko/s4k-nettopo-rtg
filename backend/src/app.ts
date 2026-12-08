import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import type { AppConfig } from './config.js';
import { createLiveDbProxy, isRestoring, type SqliteDatabase } from './db/connection.js';
import { BackupService } from './db/backupService.js';
import { bootstrapNotificationSettingsFromEnv } from './db/queries/security.js';
import { createAuthGuards } from './auth/rbac.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerHostRoutes } from './routes/hosts.js';
import { registerInterfaceRoutes } from './routes/interfaces.js';
import { registerSearchRoutes } from './routes/search.js';
import { registerMetricsRoutes } from './routes/metrics.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerBackupRoutes } from './routes/backups.js';
import { registerStartChartsRoutes } from './routes/startCharts.js';
import { registerSettingsRoutes } from './routes/settings.js';
import type { PollerBridge } from './worker/bridge.js';
import type { MetricsBridgeReader } from './routes/metrics.js';

export interface BuildAppOptions {
  logger?: boolean;
  serveStatic?: boolean;
  pollerBridge?: PollerBridge;
  metricsBridge?: MetricsBridgeReader;
  backupService?: BackupService;
}

export async function buildApp(
  db: SqliteDatabase,
  config: AppConfig,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? true,
    trustProxy: true,
    bodyLimit: 256 * 1024,
    requestTimeout: 0,
  });

  const liveDb = createLiveDbProxy(db);

  if (!config.demoMode) {
    bootstrapNotificationSettingsFromEnv(liveDb);
  }

  app.addHook('onRequest', async (request, reply) => {
    if (isRestoring() && request.url.startsWith('/api/')) {
      return reply.code(503).send({ error: 'Database restore in progress' });
    }
  });

  app.addHook('onSend', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('X-XSS-Protection', '0');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    if (request.url === '/sw.js') {
      reply.header('Cache-Control', 'no-cache');
    }
    const xfProto = request.headers['x-forwarded-proto'];
    const proto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
    if (
      config.cookieSecure ||
      request.protocol === 'https' ||
      proto?.split(',')[0]?.trim().toLowerCase() === 'https'
    ) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
  });

  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, {
    limits: {
      ...(config.backup.maxUploadMb > 0
        ? { fileSize: config.backup.maxUploadMb * 1024 * 1024 }
        : {}),
      files: 1,
    },
  });
  await app.register(fastifyRateLimit, {
    global: false,
  });

  const guards = createAuthGuards(liveDb, config);
  const backupService =
    options.backupService ?? new BackupService(liveDb, config, options.pollerBridge);

  app.addHook('onClose', async () => {
    backupService.stopBackupTimer();
  });

  registerHealthRoutes(app, liveDb, config, options.pollerBridge);
  registerAuthRoutes(app, liveDb, config, guards);
  registerHostRoutes(app, liveDb, config, guards, options.pollerBridge);
  registerInterfaceRoutes(app, liveDb, guards);
  registerSearchRoutes(app, liveDb, guards);
  registerMetricsRoutes(app, liveDb, guards, options.metricsBridge ?? options.pollerBridge);
  registerStartChartsRoutes(app, liveDb, config, guards);
  registerSettingsRoutes(app, liveDb, config, guards, options.pollerBridge);
  registerAdminRoutes(app, liveDb, config, guards, options.pollerBridge);
  registerBackupRoutes(app, config, guards, backupService);

  if (options.serveStatic !== false) {
    const frontendDistDir = path.resolve(
      fileURLToPath(new URL('../../frontend/dist', import.meta.url)),
    );

    if (fs.existsSync(frontendDistDir)) {
      await app.register(fastifyStatic, {
        root: frontendDistDir,
        prefix: '/',
        wildcard: false,
        globIgnore: ['manifest.webmanifest', '**/manifest.webmanifest'],
      });

      app.setNotFoundHandler((request, reply) => {
        if (request.url.startsWith('/api/')) {
          return reply.code(404).send({ error: 'Not Found' });
        }
        return reply.sendFile('index.html');
      });
    }
  }

  return app;
}
