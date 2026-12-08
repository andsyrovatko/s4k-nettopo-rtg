import type { FastifyInstance } from 'fastify';
import { resolveTimeRange } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../db/connection.js';
import type { AuthGuards } from '../auth/rbac.js';
import { queryMetricsForInterfaces } from '../db/queries/metrics.js';
import { parseStrictPositiveInt, parseStrictPositiveIntList } from '../security/sanitize.js';
import type { PollerBridge } from '../worker/bridge.js';

export type MetricsBridgeReader = Pick<PollerBridge, 'getBufferedMetrics'>;

export function registerMetricsRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  guards: AuthGuards,
  pollerBridge?: MetricsBridgeReader,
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

    let requestedIds: number[] | undefined;
    if (request.query.interfaceIds) {
      const parsedIds = parseStrictPositiveIntList(request.query.interfaceIds, 200);
      if (parsedIds === null) {
        return reply.code(400).send({ error: 'Invalid or oversized interfaceIds parameter' });
      }
      requestedIds = parsedIds;
    }

    let targetInterfaceIds: number[];
    if (requestedIds && requestedIds.length > 0) {
      const placeholders = requestedIds.map(() => '?').join(',');
      const rows = db
        .prepare(
          `SELECT id FROM interfaces
           WHERE host_id = ? AND is_stale = 0 AND id IN (${placeholders})
           ORDER BY display_order ASC, if_index ASC`,
        )
        .all(hostId, ...requestedIds) as { id: number }[];
      targetInterfaceIds = rows.map((r) => r.id);
    } else {
      const rows = db
        .prepare(
          `SELECT id FROM interfaces
           WHERE host_id = ? AND is_hidden = 0 AND is_stale = 0
           ORDER BY display_order ASC, if_index ASC`,
        )
        .all(hostId) as { id: number }[];
      targetInterfaceIds = rows.map((r) => r.id);
    }

    // IPC-first -> SQLite-second prevents gaps if a buffer flush runs concurrently
    const bufferedSnapshot =
      pollerBridge && targetInterfaceIds.length > 0
        ? await pollerBridge.getBufferedMetrics(
            targetInterfaceIds,
            Math.max(0, resolved.from - 60),
            resolved.to,
          )
        : null;

    const result = queryMetricsForInterfaces(db, {
      interfaceIds: targetInterfaceIds,
      fromTs: resolved.from,
      toTs: resolved.to,
      nowSec,
      bufferedSnapshot,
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
    const targetInterfaceIds = validRows.map((r) => r.id);

    // IPC-first -> SQLite-second prevents gaps if a buffer flush runs concurrently
    const bufferedSnapshot =
      pollerBridge && targetInterfaceIds.length > 0
        ? await pollerBridge.getBufferedMetrics(
            targetInterfaceIds,
            Math.max(0, resolved.from - 60),
            resolved.to,
          )
        : null;

    const result = queryMetricsForInterfaces(db, {
      interfaceIds: targetInterfaceIds,
      fromTs: resolved.from,
      toTs: resolved.to,
      nowSec,
      bufferedSnapshot,
    });

    return reply.code(200).send(result);
  });
}
