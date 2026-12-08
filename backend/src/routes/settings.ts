import type { FastifyInstance } from 'fastify';
import type {
  NotificationSettingsUpdateDto,
  RuntimeTuningSettingsDto,
  SecuritySettingsDto,
} from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import { applySqliteCacheSizeMb, type SqliteDatabase } from '../db/connection.js';
import type { AuthGuards } from '../auth/rbac.js';
import {
  compileIgnoredRegexes,
  getAutoRediscoveryInterval,
  getIgnoredInterfacePatterns,
  getRuntimeTuningSettings,
  getStaleInterfaceRetentionDays,
  matchesIgnoredPattern,
  validateAndSaveAutoRediscoveryInterval,
  validateAndSaveIgnoredPatterns,
  validateAndSaveRuntimeTuningSettings,
  validateAndSaveStaleInterfaceRetentionDays,
} from '../db/queries/settings.js';
import {
  addBlacklistEntryAndClearBlock,
  addWhitelistEntryAndUnban,
  getNotificationConfig,
  getSecuritySettings,
  listActiveBlockedIps,
  maskNotificationConfig,
  unbanIp,
  validateAndSaveNotificationSettings,
  validateAndSaveSecuritySettings,
} from '../db/queries/security.js';
import { sendTestEmailAlert, sendTestTelegramAlert } from '../security/alerts.js';
import { sanitizeEnvValue } from '../security/sanitize.js';
import type { PollerBridge } from '../worker/bridge.js';

export function registerSettingsRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  config: AppConfig,
  guards: AuthGuards,
  pollerBridge?: PollerBridge,
): void {
  const adminOrSuper = guards.requireRole('admin', 'superadmin');
  const superadminOnly = guards.requireRole('superadmin');

  app.get('/api/settings/ignored-interfaces', { preHandler: adminOrSuper }, async (_request, reply) => {
    const patterns = getIgnoredInterfacePatterns(db);
    return reply.code(200).send({ patterns });
  });

  app.put<{ Body: { patterns?: unknown } }>(
    '/api/settings/ignored-interfaces',
    { preHandler: adminOrSuper },
    async (request, reply) => {
      const rawPatterns = request.body?.patterns;
      if (!Array.isArray(rawPatterns) || !rawPatterns.every((p) => typeof p === 'string')) {
        return reply.code(400).send({ error: 'patterns must be an array of strings' });
      }

      let saved: string[];
      try {
        saved = validateAndSaveIgnoredPatterns(db, rawPatterns);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid regex pattern',
        });
      }

      // Immediately hide any previously discovered interfaces matching the updated patterns
      const regexes = compileIgnoredRegexes(saved);
      const now = Math.floor(Date.now() / 1000);
      const existing = db
        .prepare('SELECT id, if_name, if_descr FROM interfaces WHERE is_hidden = 0')
        .all() as Array<{ id: number; if_name: string | null; if_descr: string | null }>;

      const hideStmt = db.prepare('UPDATE interfaces SET is_hidden = 1, updated_at = ? WHERE id = ?');
      const tx = db.transaction(() => {
        for (const row of existing) {
          if (matchesIgnoredPattern(row.if_name, row.if_descr, regexes)) {
            hideStmt.run(now, row.id);
          }
        }
      });
      tx();

      return reply.code(200).send({ patterns: saved });
    },
  );

  app.get('/api/settings/auto-rediscovery', { preHandler: adminOrSuper }, async (_request, reply) => {
    const setting = getAutoRediscoveryInterval(db);
    return reply.code(200).send(setting);
  });

  app.put<{ Body: { interval?: unknown } }>(
    '/api/settings/auto-rediscovery',
    { preHandler: adminOrSuper },
    async (request, reply) => {
      const rawInterval = request.body?.interval;
      if (typeof rawInterval !== 'string') {
        return reply.code(400).send({ error: 'interval must be a string (e.g. 30s, 30m, 1h, 1w)' });
      }

      try {
        const saved = validateAndSaveAutoRediscoveryInterval(db, rawInterval);
        return reply.code(200).send(saved);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid interval',
        });
      }
    },
  );

  app.get('/api/settings/stale-retention', { preHandler: adminOrSuper }, async (_request, reply) => {
    const days = getStaleInterfaceRetentionDays(db);
    return reply.code(200).send({ days });
  });

  app.put<{ Body: { days?: unknown } }>(
    '/api/settings/stale-retention',
    { preHandler: adminOrSuper },
    async (request, reply) => {
      try {
        const days = validateAndSaveStaleInterfaceRetentionDays(db, request.body?.days);
        return reply.code(200).send({ days });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid retention days',
        });
      }
    },
  );

  app.get('/api/settings/runtime-tuning', { preHandler: adminOrSuper }, async (_request, reply) => {
    const settings = getRuntimeTuningSettings(db, config.runtimeTuning);
    return reply.code(200).send({ settings });
  });

  app.put<{ Body: Partial<RuntimeTuningSettingsDto> }>(
    '/api/settings/runtime-tuning',
    { preHandler: [adminOrSuper, guards.blockInDemoMode] },
    async (request, reply) => {
      try {
        const saved = validateAndSaveRuntimeTuningSettings(
          db,
          request.body ?? {},
          config.runtimeTuning,
        );
        applySqliteCacheSizeMb(db, saved.sqliteCacheSizeMb);
        if (pollerBridge) {
          await pollerBridge.reloadRuntimeTuning().catch(() => {});
        }
        return reply.code(200).send({ settings: saved });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid runtime tuning settings',
        });
      }
    },
  );

  // --- Superadmin-only Fail2Ban Security & Whitelist endpoints ---

  app.get('/api/settings/security', { preHandler: superadminOnly }, async (_request, reply) => {
    return reply.code(200).send({
      settings: getSecuritySettings(db),
      blockedIps: listActiveBlockedIps(db),
    });
  });

  app.put<{ Body: Partial<SecuritySettingsDto> }>(
    '/api/settings/security',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      try {
        const result = validateAndSaveSecuritySettings(db, request.body ?? {});
        return reply.code(200).send({
          settings: result.settings,
          blockedIps: listActiveBlockedIps(db),
          unbannedCount: result.unbannedCount,
        });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid security settings',
        });
      }
    },
  );

  app.get(
    '/api/settings/security/blocked-ips',
    { preHandler: superadminOnly },
    async (_request, reply) => {
      return reply.code(200).send({ blockedIps: listActiveBlockedIps(db) });
    },
  );

  app.delete<{ Params: { ip: string } }>(
    '/api/settings/security/blocked-ips/:ip',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      try {
        unbanIp(db, decodeURIComponent(request.params.ip));
        return reply.code(200).send({ ok: true, blockedIps: listActiveBlockedIps(db) });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid IP address',
        });
      }
    },
  );

  app.post<{ Body: { entry?: unknown } }>(
    '/api/settings/security/whitelist-ip',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      if (typeof request.body?.entry !== 'string') {
        return reply.code(400).send({ error: 'entry must be an IP or CIDR string' });
      }
      try {
        const result = addWhitelistEntryAndUnban(db, request.body.entry);
        return reply.code(200).send(result);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid IP or CIDR entry',
        });
      }
    },
  );

  app.post<{ Body: { entry?: unknown } }>(
    '/api/settings/security/blacklist-ip',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      if (typeof request.body?.entry !== 'string') {
        return reply.code(400).send({ error: 'entry must be an IP or CIDR string' });
      }
      try {
        const result = addBlacklistEntryAndClearBlock(db, request.body.entry);
        return reply.code(200).send(result);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid IP or CIDR entry',
        });
      }
    },
  );

  // --- Superadmin-only Telegram & SMTP Notification endpoints ---

  app.get('/api/settings/notifications', { preHandler: superadminOnly }, async (_request, reply) => {
    if (config.demoMode) {
      return reply.code(200).send({
        settings: {
          telegramEnabled: false,
          hasTelegramBotToken: false,
          telegramChatId: '',
          smtpEnabled: false,
          smtpHost: '',
          smtpPort: 587,
          smtpUser: '',
          hasSmtpPass: false,
          smtpSecure: false,
          smtpFrom: '',
          smtpTo: '',
        },
      });
    }
    const cfg = getNotificationConfig(db);
    return reply.code(200).send({ settings: maskNotificationConfig(cfg) });
  });

  app.put<{ Body: Partial<NotificationSettingsUpdateDto> }>(
    '/api/settings/notifications',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      try {
        const result = validateAndSaveNotificationSettings(db, request.body ?? {});
        return reply.code(200).send(result);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid notification settings',
        });
      }
    },
  );

  app.post<{ Body: Partial<NotificationSettingsUpdateDto> }>(
    '/api/settings/notifications/test-telegram',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      const stored = getNotificationConfig(db);
      const body = request.body ?? {};
      const tokenOverride =
        typeof body.telegramBotToken === 'string' ? sanitizeEnvValue(body.telegramBotToken) : '';
      const chatOverride =
        typeof body.telegramChatId === 'string' ? sanitizeEnvValue(body.telegramChatId) : '';

      const effective = {
        ...stored,
        telegramBotToken: tokenOverride || stored.telegramBotToken,
        telegramChatId: chatOverride || stored.telegramChatId,
      };

      try {
        await sendTestTelegramAlert(effective, config.branding);
        return reply.code(200).send({ ok: true });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Telegram test alert failed',
        });
      }
    },
  );

  app.post<{ Body: Partial<NotificationSettingsUpdateDto> }>(
    '/api/settings/notifications/test-email',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      const stored = getNotificationConfig(db);
      const body = request.body ?? {};
      const passOverride =
        typeof body.smtpPass === 'string' ? sanitizeEnvValue(body.smtpPass) : '';

      const effective = {
        ...stored,
        smtpHost:
          typeof body.smtpHost === 'string' ? sanitizeEnvValue(body.smtpHost) : stored.smtpHost,
        smtpPort:
          typeof body.smtpPort === 'number' && Number.isInteger(body.smtpPort)
            ? body.smtpPort
            : stored.smtpPort,
        smtpUser:
          typeof body.smtpUser === 'string' ? sanitizeEnvValue(body.smtpUser) : stored.smtpUser,
        smtpPass: passOverride || stored.smtpPass,
        smtpSecure:
          typeof body.smtpSecure === 'boolean' ? body.smtpSecure : stored.smtpSecure,
        smtpFrom:
          typeof body.smtpFrom === 'string' ? sanitizeEnvValue(body.smtpFrom) : stored.smtpFrom,
        smtpTo: typeof body.smtpTo === 'string' ? sanitizeEnvValue(body.smtpTo) : stored.smtpTo,
      };

      try {
        await sendTestEmailAlert(effective, config.branding);
        return reply.code(200).send({ ok: true });
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'SMTP test alert failed',
        });
      }
    },
  );
}
