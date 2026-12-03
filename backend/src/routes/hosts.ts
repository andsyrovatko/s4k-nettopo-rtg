import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import type { AuthGuards } from '../auth/rbac.js';
import { getHostDetail, getPortsByIds, listActiveHosts, listEmptyUpHosts } from '../db/queries/hosts.js';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../security/sanitize.js';
import type { PollerBridge } from '../worker/bridge.js';

export function registerHostRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  config: AppConfig,
  guards: AuthGuards,
  pollerBridge?: PollerBridge,
): void {
  app.get('/api/hosts', { preHandler: guards.requireAuth }, async (request, reply) => {
    const includeCommunity = !config.demoMode && request.authUser!.role !== 'operator';
    const hosts = listActiveHosts(db, includeCommunity);
    return reply.code(200).send({ hosts });
  });

  app.get('/api/hosts/empty', { preHandler: guards.requireAuth }, async (_request, reply) => {
    const emptyHosts = listEmptyUpHosts(db);
    return reply.code(200).send({ emptyHosts });
  });

  app.get<{ Params: { id: string }; Querystring: { includeHidden?: string } }>(
    '/api/hosts/:id',
    { preHandler: guards.requireAuth },
    async (request, reply) => {
      const hostId = parseStrictPositiveInt(request.params.id);
      if (hostId === null) {
        return reply.code(400).send({ error: 'Invalid host ID' });
      }

      const isAdmin = request.authUser!.role !== 'operator';
      const includeHidden = isAdmin && request.query.includeHidden === 'true';
      const includeCommunity = !config.demoMode && isAdmin;
      const detail = getHostDetail(db, hostId, includeHidden, includeCommunity);

      if (!detail) {
        return reply.code(404).send({ error: 'Host not found' });
      }

      return reply.code(200).send({ host: detail });
    },
  );

  app.patch<{ Params: { id: string }; Body: { pollIntervalSec?: number } }>(
    '/api/hosts/:id',
    { preHandler: guards.requireRole('admin', 'superadmin') },
    async (request, reply) => {
      const hostId = parseStrictPositiveInt(request.params.id);
      if (hostId === null) {
        return reply.code(400).send({ error: 'Invalid host ID' });
      }

      const interval = request.body?.pollIntervalSec;
      if (interval !== 30 && interval !== 60) {
        return reply.code(400).send({ error: 'pollIntervalSec must be 30 or 60' });
      }

      const now = Math.floor(Date.now() / 1000);
      const info = db
        .prepare('UPDATE hosts SET poll_interval_sec = ?, updated_at = ? WHERE id = ? AND is_archived = 0')
        .run(interval, now, hostId);

      if (info.changes === 0) {
        return reply.code(404).send({ error: 'Host not found' });
      }

      const host = getHostDetail(db, hostId, false, !config.demoMode);
      return reply.code(200).send({ host });
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/hosts/:id/discover',
    { preHandler: [guards.requireRole('admin', 'superadmin'), guards.blockInDemoMode] },
    async (request, reply) => {
      const hostId = parseStrictPositiveInt(request.params.id);
      if (hostId === null) {
        return reply.code(400).send({ error: 'Invalid host ID' });
      }

      if (!pollerBridge) {
        return reply.code(503).send({ error: 'Poller worker is unavailable' });
      }

      const result = await pollerBridge.triggerDiscoverHost(hostId);
      return reply.code(200).send({ result });
    },
  );

  app.get<{ Querystring: { ids?: string; includeHidden?: string } }>(
    '/api/ports',
    { preHandler: guards.requireAuth },
    async (request, reply) => {
      const ids = parseStrictPositiveIntList(request.query.ids, 200);
      if (ids === null) {
        return reply.code(400).send({ error: 'Invalid or oversized ids parameter' });
      }
      if (ids.length === 0) {
        return reply.code(200).send({ ports: [] });
      }

      const isAdmin = request.authUser!.role !== 'operator';
      const includeHidden = isAdmin && request.query.includeHidden === 'true';
      const includeCommunity = !config.demoMode && isAdmin;
      const ports = getPortsByIds(db, ids, includeHidden, includeCommunity);
      return reply.code(200).send({ ports });
    },
  );
}
