import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  canManageStartCharts,
  type StartChartExportItemDto,
  type StartChartsExportPayloadDto,
  type StartChartsImportMode,
  type StartChartsImportSkippedItemDto,
  type StartChartsImportSummaryDto,
  type StartChartsTargetUserDto,
  type UserRole,
} from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import type { AuthGuards, AuthenticatedUser } from '../auth/rbac.js';
import { findUserById } from '../db/queries/users.js';
import { listUserStartCharts } from '../db/queries/startCharts.js';
import {
  parseStrictPositiveInt,
  sanitizeControlChars,
  timingSafeStringEqual,
} from '../security/sanitize.js';

const MAX_IMPORT_ITEMS = 500;

interface ResolvedTargetUser {
  id: number;
  username: string;
  fullName: string;
  role: UserRole;
  isRoot: boolean;
  startChartsLocked: boolean;
}

function toTargetUserDto(u: ResolvedTargetUser): StartChartsTargetUserDto {
  return {
    id: u.id,
    username: u.username,
    fullName: u.fullName,
    role: u.role,
    startChartsLocked: u.startChartsLocked,
  };
}

export function registerStartChartsRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  config: AppConfig,
  guards: AuthGuards,
): void {
  const isRootSuperadmin = (username: string): boolean =>
    Boolean(
      config.adminUser &&
        timingSafeStringEqual(username.toLowerCase(), config.adminUser.toLowerCase()),
    );

  const resolveTargetUser = (
    actor: AuthenticatedUser,
    rawUserId: string | undefined,
    requireWrite: boolean,
  ):
    | { ok: true; targetUser: ResolvedTargetUser; isSelf: boolean }
    | { ok: false; status: number; error: string } => {
    if (rawUserId === undefined || rawUserId === '' || rawUserId === String(actor.id)) {
      if (requireWrite && actor.startChartsLocked) {
        return {
          ok: false,
          status: 403,
          error: 'Start Charts are locked by an administrator',
        };
      }
      return {
        ok: true,
        isSelf: true,
        targetUser: {
          id: actor.id,
          username: actor.username,
          fullName: actor.fullName,
          role: actor.role,
          isRoot: actor.isRoot,
          startChartsLocked: actor.startChartsLocked,
        },
      };
    }

    const targetId = parseStrictPositiveInt(rawUserId);
    if (targetId === null) {
      return { ok: false, status: 400, error: 'Invalid userId' };
    }

    const row = findUserById(db, targetId);
    if (!row) {
      return { ok: false, status: 404, error: 'User not found' };
    }

    const targetIsRoot = isRootSuperadmin(row.username);
    if (
      !canManageStartCharts(actor, {
        id: row.id,
        role: row.role,
        isRoot: targetIsRoot,
      })
    ) {
      return {
        ok: false,
        status: 403,
        error: 'Insufficient permissions to manage Start Charts for this user',
      };
    }

    return {
      ok: true,
      isSelf: false,
      targetUser: {
        id: row.id,
        username: row.username,
        fullName: row.full_name ?? '',
        role: row.role,
        isRoot: targetIsRoot,
        startChartsLocked: row.start_charts_locked === 1,
      },
    };
  };

  const handleList = async (
    actor: AuthenticatedUser,
    rawUserId: string | undefined,
    reply: FastifyReply,
  ) => {
    const resolved = resolveTargetUser(actor, rawUserId, false);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ error: resolved.error });
    }
    const includeHidden = actor.role !== 'operator';
    const includeCommunity = !config.demoMode && includeHidden;
    const charts = listUserStartCharts(db, resolved.targetUser.id, includeHidden, includeCommunity);
    return reply.code(200).send({
      charts,
      targetUser: toTargetUserDto(resolved.targetUser),
    });
  };

  const handleAdd = async (
    actor: AuthenticatedUser,
    rawUserId: string | undefined,
    body: { interfaceId?: number; customTitle?: string | null } | undefined,
    reply: FastifyReply,
  ) => {
    const resolved = resolveTargetUser(actor, rawUserId, true);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ error: resolved.error });
    }

    const interfaceId = body?.interfaceId;
    if (typeof interfaceId !== 'number' || !Number.isFinite(interfaceId) || interfaceId <= 0) {
      return reply.code(400).send({ error: 'Valid interfaceId is required' });
    }

    const exists = db
      .prepare(
        `SELECT i.id
         FROM interfaces i
         JOIN hosts h ON h.id = i.host_id
         WHERE i.id = ? AND h.is_archived = 0 AND i.is_stale = 0`,
      )
      .get(interfaceId) as { id: number } | undefined;

    if (!exists) {
      return reply.code(404).send({ error: 'Interface not found' });
    }

    let customTitle: string | null = null;
    if (body?.customTitle !== undefined && body.customTitle !== null) {
      if (typeof body.customTitle !== 'string') {
        return reply.code(400).send({ error: 'customTitle must be a string or null' });
      }
      const cleaned = sanitizeControlChars(body.customTitle).trim();
      if (cleaned.length > 200) {
        return reply.code(400).send({ error: 'customTitle cannot exceed 200 characters' });
      }
      customTitle = cleaned || null;
    }

    const maxOrderRow = db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM user_start_charts WHERE user_id = ?')
      .get(resolved.targetUser.id) as { max_order: number };

    const now = Math.floor(Date.now() / 1000);
    db.prepare(
      `INSERT INTO user_start_charts (user_id, interface_id, custom_title, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id, interface_id) DO UPDATE SET
         custom_title = COALESCE(excluded.custom_title, user_start_charts.custom_title)`,
    ).run(resolved.targetUser.id, interfaceId, customTitle, maxOrderRow.max_order + 1, now);

    const includeHidden = actor.role !== 'operator';
    const includeCommunity = !config.demoMode && includeHidden;
    const charts = listUserStartCharts(db, resolved.targetUser.id, includeHidden, includeCommunity);
    const created = charts.find((c) => c.interfaceId === interfaceId) ?? null;
    return reply.code(201).send({
      chart: created,
      charts,
      targetUser: toTargetUserDto(resolved.targetUser),
    });
  };

  const handleExport = async (
    actor: AuthenticatedUser,
    rawUserId: string | undefined,
    reply: FastifyReply,
  ) => {
    const resolved = resolveTargetUser(actor, rawUserId, false);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ error: resolved.error });
    }

    const includeHidden = actor.role !== 'operator';
    const includeCommunity = !config.demoMode && includeHidden;
    const charts = listUserStartCharts(db, resolved.targetUser.id, includeHidden, includeCommunity);
    const items: StartChartExportItemDto[] = charts.map((c, idx) => ({
      hostname: c.host.hostname,
      if_name: c.interface.ifName ?? c.interface.ifDescr ?? null,
      if_index: c.interface.ifIndex,
      display_order: idx,
      ...(c.customTitle ? { custom_title: c.customTitle } : {}),
    }));

    const payload: StartChartsExportPayloadDto = {
      version: '1',
      exportedAt: new Date().toISOString(),
      username: resolved.targetUser.username,
      charts: items,
    };

    const safeUsername = resolved.targetUser.username.replace(/[^a-zA-Z0-9._-]/g, '_');
    const dateStamp = new Date().toISOString().slice(0, 10);
    reply.header(
      'Content-Disposition',
      `attachment; filename="start-charts-${safeUsername}-${dateStamp}.json"`,
    );
    return reply.code(200).send(payload);
  };

  const handleImport = async (
    actor: AuthenticatedUser,
    rawUserId: string | undefined,
    body: { mode?: unknown; charts?: unknown } | undefined,
    reply: FastifyReply,
  ) => {
    const resolved = resolveTargetUser(actor, rawUserId, true);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ error: resolved.error });
    }

    const rawMode = body?.mode ?? 'append';
    if (rawMode !== 'replace' && rawMode !== 'append') {
      return reply.code(400).send({ error: 'mode must be "replace" or "append"' });
    }
    const mode: StartChartsImportMode = rawMode;

    if (!Array.isArray(body?.charts)) {
      return reply.code(400).send({ error: 'charts array is required' });
    }
    if (body.charts.length > MAX_IMPORT_ITEMS) {
      return reply.code(400).send({ error: `Cannot import more than ${MAX_IMPORT_ITEMS} charts at once` });
    }

    const rawEntries = body.charts.map((item, idx) => ({ item, idx }));
    rawEntries.sort((a, b) => {
      const aRec = a.item && typeof a.item === 'object' ? (a.item as Record<string, unknown>) : null;
      const bRec = b.item && typeof b.item === 'object' ? (b.item as Record<string, unknown>) : null;
      const aOrderRaw = aRec?.display_order ?? aRec?.displayOrder;
      const bOrderRaw = bRec?.display_order ?? bRec?.displayOrder;
      const aOrder = typeof aOrderRaw === 'number' && Number.isFinite(aOrderRaw) ? aOrderRaw : a.idx;
      const bOrder = typeof bOrderRaw === 'number' && Number.isFinite(bOrderRaw) ? bOrderRaw : b.idx;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return a.idx - b.idx;
    });

    const isAdmin = actor.role !== 'operator';
    const hiddenClause = isAdmin ? '' : 'AND i.is_hidden = 0';

    const selectHostStmt = db.prepare(
      'SELECT id FROM hosts WHERE is_archived = 0 AND LOWER(hostname) = LOWER(?) LIMIT 1',
    );
    const selectIfByNameStmt = db.prepare(
      `SELECT i.id
       FROM interfaces i
       WHERE i.host_id = ? AND i.is_stale = 0 ${hiddenClause}
         AND (i.if_name = ? OR i.if_descr = ?)
       ORDER BY CASE WHEN i.if_name = ? THEN 0 ELSE 1 END, i.id ASC
       LIMIT 1`,
    );
    const selectIfByIndexStmt = db.prepare(
      `SELECT i.id
       FROM interfaces i
       WHERE i.host_id = ? AND i.is_stale = 0 ${hiddenClause}
         AND i.if_index = ?
       LIMIT 1`,
    );

    let imported = 0;
    const skippedItems: StartChartsImportSkippedItemDto[] = [];

    const runImportTx = db.transaction(() => {
      const seenInterfaceIds = new Set<number>();
      let nextSortOrder = 0;

      if (mode === 'replace') {
        db.prepare('DELETE FROM user_start_charts WHERE user_id = ?').run(resolved.targetUser.id);
      } else {
        const existingRows = db
          .prepare('SELECT interface_id, sort_order FROM user_start_charts WHERE user_id = ?')
          .all(resolved.targetUser.id) as Array<{ interface_id: number; sort_order: number }>;
        for (const r of existingRows) {
          seenInterfaceIds.add(r.interface_id);
          if (r.sort_order >= nextSortOrder) {
            nextSortOrder = r.sort_order + 1;
          }
        }
      }

      const insertStmt = db.prepare(
        `INSERT INTO user_start_charts (user_id, interface_id, custom_title, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const now = Math.floor(Date.now() / 1000);

      for (const { item } of rawEntries) {
        if (!item || typeof item !== 'object') {
          skippedItems.push({ hostname: '', if_name: null, if_index: 0, reason: 'invalid_entry' });
          continue;
        }
        const rec = item as Record<string, unknown>;
        const hostname =
          typeof rec.hostname === 'string' ? sanitizeControlChars(rec.hostname).trim() : '';
        const rawIfName = rec.if_name ?? rec.ifName;
        const ifName =
          typeof rawIfName === 'string' ? sanitizeControlChars(rawIfName).trim() || null : null;
        const rawIfIndex = rec.if_index ?? rec.ifIndex;
        const ifIndex =
          typeof rawIfIndex === 'number' && Number.isInteger(rawIfIndex) && rawIfIndex > 0
            ? rawIfIndex
            : null;
        const rawCustomTitle = rec.custom_title ?? rec.customTitle;
        let customTitle: string | null = null;
        if (typeof rawCustomTitle === 'string') {
          const cleaned = sanitizeControlChars(rawCustomTitle).trim();
          customTitle = cleaned ? cleaned.slice(0, 200) : null;
        }

        if (!hostname || (!ifName && ifIndex === null)) {
          skippedItems.push({
            hostname,
            if_name: ifName,
            if_index: ifIndex ?? 0,
            reason: 'invalid_entry',
          });
          continue;
        }

        const hostRow = selectHostStmt.get(hostname) as { id: number } | undefined;
        if (!hostRow) {
          skippedItems.push({
            hostname,
            if_name: ifName,
            if_index: ifIndex ?? 0,
            reason: 'host_not_found',
          });
          continue;
        }

        let ifRow: { id: number } | undefined;
        if (ifName) {
          ifRow = selectIfByNameStmt.get(hostRow.id, ifName, ifName, ifName) as
            | { id: number }
            | undefined;
        }
        if (!ifRow && ifIndex !== null) {
          ifRow = selectIfByIndexStmt.get(hostRow.id, ifIndex) as { id: number } | undefined;
        }

        if (!ifRow) {
          skippedItems.push({
            hostname,
            if_name: ifName,
            if_index: ifIndex ?? 0,
            reason: 'interface_not_found',
          });
          continue;
        }

        if (seenInterfaceIds.has(ifRow.id)) {
          skippedItems.push({
            hostname,
            if_name: ifName,
            if_index: ifIndex ?? 0,
            reason: 'duplicate',
          });
          continue;
        }

        seenInterfaceIds.add(ifRow.id);
        insertStmt.run(resolved.targetUser.id, ifRow.id, customTitle, nextSortOrder, now);
        nextSortOrder += 1;
        imported += 1;
      }
    });

    runImportTx();

    const includeCommunity = !config.demoMode && isAdmin;
    const charts = listUserStartCharts(db, resolved.targetUser.id, isAdmin, includeCommunity);
    const summary: StartChartsImportSummaryDto = {
      mode,
      imported,
      skipped: skippedItems.length,
      total: rawEntries.length,
      skippedItems,
      charts,
    };
    return reply.code(200).send(summary);
  };

  app.get<{ Querystring: { userId?: string } }>(
    '/api/start-charts',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleList(request.authUser!, request.query.userId, reply),
  );

  app.get<{ Params: { userId: string } }>(
    '/api/start-charts/user/:userId',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleList(request.authUser!, request.params.userId, reply),
  );

  app.post<{
    Querystring: { userId?: string };
    Body: { interfaceId?: number; customTitle?: string | null };
  }>(
    '/api/start-charts',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleAdd(request.authUser!, request.query.userId, request.body, reply),
  );

  app.post<{
    Params: { userId: string };
    Body: { interfaceId?: number; customTitle?: string | null };
  }>(
    '/api/start-charts/user/:userId',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleAdd(request.authUser!, request.params.userId, request.body, reply),
  );

  app.get<{ Querystring: { userId?: string } }>(
    '/api/start-charts/export',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleExport(request.authUser!, request.query.userId, reply),
  );

  app.get<{ Params: { userId: string } }>(
    '/api/start-charts/user/:userId/export',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleExport(request.authUser!, request.params.userId, reply),
  );

  app.post<{
    Querystring: { userId?: string };
    Body: { mode?: unknown; charts?: unknown };
  }>(
    '/api/start-charts/import',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleImport(request.authUser!, request.query.userId, request.body, reply),
  );

  app.post<{
    Params: { userId: string };
    Body: { mode?: unknown; charts?: unknown };
  }>(
    '/api/start-charts/user/:userId/import',
    { preHandler: guards.requireAuth },
    async (request, reply) => handleImport(request.authUser!, request.params.userId, request.body, reply),
  );

  app.patch<{
    Params: { interfaceId: string };
    Querystring: { userId?: string };
    Body: { customTitle?: string | null; sortOrder?: number };
  }>('/api/start-charts/:interfaceId', { preHandler: guards.requireAuth }, async (request, reply) => {
    const actor = request.authUser!;
    const resolved = resolveTargetUser(actor, request.query.userId, true);
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ error: resolved.error });
    }

    const interfaceId = parseStrictPositiveInt(request.params.interfaceId);
    if (interfaceId === null) {
      return reply.code(400).send({ error: 'Invalid interfaceId' });
    }

    const existing = db
      .prepare('SELECT id, custom_title, sort_order FROM user_start_charts WHERE user_id = ? AND interface_id = ?')
      .get(resolved.targetUser.id, interfaceId) as
      | { id: number; custom_title: string | null; sort_order: number }
      | undefined;

    if (!existing) {
      return reply.code(404).send({ error: 'Start chart entry not found' });
    }

    let nextTitle = existing.custom_title;
    if (request.body?.customTitle !== undefined) {
      if (request.body.customTitle === null) {
        nextTitle = null;
      } else if (typeof request.body.customTitle !== 'string') {
        return reply.code(400).send({ error: 'customTitle must be a string or null' });
      } else {
        const cleaned = sanitizeControlChars(request.body.customTitle).trim();
        if (cleaned.length > 200) {
          return reply.code(400).send({ error: 'customTitle cannot exceed 200 characters' });
        }
        nextTitle = cleaned || null;
      }
    }

    const nextSortOrder =
      typeof request.body?.sortOrder === 'number' && Number.isFinite(request.body.sortOrder)
        ? Math.trunc(request.body.sortOrder)
        : existing.sort_order;

    db.prepare('UPDATE user_start_charts SET custom_title = ?, sort_order = ? WHERE id = ?').run(
      nextTitle,
      nextSortOrder,
      existing.id,
    );

    const includeHidden = actor.role !== 'operator';
    const includeCommunity = !config.demoMode && includeHidden;
    const charts = listUserStartCharts(db, resolved.targetUser.id, includeHidden, includeCommunity);
    const updated = charts.find((c) => c.interfaceId === interfaceId) ?? null;
    return reply.code(200).send({
      chart: updated,
      charts,
      targetUser: toTargetUserDto(resolved.targetUser),
    });
  });

  app.delete<{
    Params: { interfaceId: string };
    Querystring: { userId?: string };
  }>(
    '/api/start-charts/:interfaceId',
    { preHandler: guards.requireAuth },
    async (request, reply) => {
      const actor = request.authUser!;
      const resolved = resolveTargetUser(actor, request.query.userId, true);
      if (!resolved.ok) {
        return reply.code(resolved.status).send({ error: resolved.error });
      }

      const interfaceId = parseStrictPositiveInt(request.params.interfaceId);
      if (interfaceId === null) {
        return reply.code(400).send({ error: 'Invalid interfaceId' });
      }

      db.prepare('DELETE FROM user_start_charts WHERE user_id = ? AND interface_id = ?').run(
        resolved.targetUser.id,
        interfaceId,
      );

      const includeHidden = actor.role !== 'operator';
      const includeCommunity = !config.demoMode && includeHidden;
      const charts = listUserStartCharts(db, resolved.targetUser.id, includeHidden, includeCommunity);
      return reply.code(200).send({
        ok: true,
        charts,
        targetUser: toTargetUserDto(resolved.targetUser),
      });
    },
  );
}
