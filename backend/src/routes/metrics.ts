import type { FastifyInstance } from 'fastify';
import { resolveTimeRange } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../db/connection.js';
import type { AuthGuards } from '../auth/rbac.js';
import { queryHostMetrics, queryMetricsForInterfaces } from '../db/queries/metrics.js';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../security/sanitize.js';

export function registerMetricsRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  guards: AuthGuards,
): void {
  app.get<{
    Params: { id: string };
    Querystring: { from?: string; to?: string; interfaceIds?: string };
  }>('/api/hosts/:id/metrics', { preHandler: guards.requireAuth }, async (request, reply) => {
    const hostId = parseStrictPositiveInt(request.params.id);
    if (hostId === null) {
      return reply.code(400).send({ error: 'Invalid host ID' });
    }

    const hostExists = db
      .prepare('SELECT id FROM hosts WHERE id = ? AND is_archived = 0')
      .get(hostId) as { id: number } | undefined;
    if (!hostExists) {
      return reply.code(404).send({ error: 'Host not found' });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const fromInput = request.query.from ?? 'now-24h';
    const toInput = request.query.to ?? 'now';

    const resolved = resolveTimeRange(fromInput, toInput, nowSec);
    if (!resolved) {
      return reply.code(400).send({ error: 'Invalid from/to time range' });
    }

    let interfaceIds: number[] | undefined;
    if (request.query.interfaceIds) {
      const parsedIds = parseStrictPositiveIntList(request.query.interfaceIds, 200);
      if (parsedIds === null) {
        return reply.code(400).send({ error: 'Invalid or oversized interfaceIds parameter' });
      }
      interfaceIds = parsedIds;
    }

    const result = queryHostMetrics(db, {
      hostId,
      fromTs: resolved.from,
      toTs: resolved.to,
      interfaceIds,
      nowSec,
    });

    return reply.code(200).send(result);
  });

  app.get<{
    Querystring: { from?: string; to?: string; interfaceIds?: string };
  }>('/api/metrics/batch', { preHandler: guards.requireAuth }, async (request, reply) => {
    const interfaceIds = parseStrictPositiveIntList(request.query.interfaceIds, 200);
    if (interfaceIds === null || interfaceIds.length === 0) {
      return reply.code(400).send({ error: 'Valid interfaceIds query parameter is required (max 200)' });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const resolved = resolveTimeRange(
      request.query.from ?? 'now-24h',
      request.query.to ?? 'now',
      nowSec,
    );
    if (!resolved) {
      return reply.code(400).send({ error: 'Invalid from/to time range' });
    }

    const placeholders = interfaceIds.map(() => '?').join(',');
    const validRows = db
      .prepare(
        `SELECT i.id
         FROM interfaces i
         JOIN hosts h ON h.id = i.host_id
         WHERE h.is_archived = 0 AND i.is_stale = 0 AND i.id IN (${placeholders})`,
      )
      .all(...interfaceIds) as { id: number }[];

    const result = queryMetricsForInterfaces(db, {
      interfaceIds: validRows.map((r) => r.id),
      fromTs: resolved.from,
      toTs: resolved.to,
      nowSec,
    });

    return reply.code(200).send(result);
  });
}
