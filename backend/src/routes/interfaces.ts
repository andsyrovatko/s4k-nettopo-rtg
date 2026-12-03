import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '../db/connection.js';
import type { AuthGuards } from '../auth/rbac.js';
import { getInterfaceById } from '../db/queries/hosts.js';
import { parseStrictPositiveInt, sanitizeControlChars } from '../security/sanitize.js';

export function registerInterfaceRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  guards: AuthGuards,
): void {
  app.patch<{
    Params: { id: string };
    Body: { customAlias?: string | null; isHidden?: boolean; displayOrder?: number };
  }>(
    '/api/interfaces/:id',
    { preHandler: guards.requireRole('admin', 'superadmin') },
    async (request, reply) => {
      const interfaceId = parseStrictPositiveInt(request.params.id);
      if (interfaceId === null) {
        return reply.code(400).send({ error: 'Invalid interface ID' });
      }

      const existing = getInterfaceById(db, interfaceId);
      if (!existing) {
        return reply.code(404).send({ error: 'Interface not found' });
      }

      const body = request.body ?? {};
      let nextCustomAlias = existing.customAlias;
      if (body.customAlias !== undefined) {
        if (body.customAlias === null) {
          nextCustomAlias = null;
        } else if (typeof body.customAlias !== 'string') {
          return reply.code(400).send({ error: 'customAlias must be a string or null' });
        } else {
          const cleaned = sanitizeControlChars(body.customAlias).trim();
          if (cleaned.length > 200) {
            return reply.code(400).send({ error: 'customAlias cannot exceed 200 characters' });
          }
          nextCustomAlias = cleaned || null;
        }
      }

      const nextIsHidden = body.isHidden === undefined ? existing.isHidden : Boolean(body.isHidden);
      const nextDisplayOrder =
        typeof body.displayOrder === 'number' && Number.isFinite(body.displayOrder)
          ? Math.trunc(body.displayOrder)
          : existing.displayOrder;

      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        `UPDATE interfaces
         SET custom_alias = ?, is_hidden = ?, display_order = ?, updated_at = ?
         WHERE id = ?`,
      ).run(nextCustomAlias, nextIsHidden ? 1 : 0, nextDisplayOrder, now, interfaceId);

      const updated = getInterfaceById(db, interfaceId);
      return reply.code(200).send({ interface: updated });
    },
  );
}
