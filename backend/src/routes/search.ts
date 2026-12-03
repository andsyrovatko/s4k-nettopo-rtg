import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '../db/connection.js';
import type { AuthGuards } from '../auth/rbac.js';
import { searchInterfaces } from '../db/queries/search.js';
import { sanitizeControlChars } from '../security/sanitize.js';

export function registerSearchRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  guards: AuthGuards,
): void {
  app.get<{ Querystring: { q?: string; limit?: string } }>(
    '/api/search',
    { preHandler: guards.requireAuth },
    async (request, reply) => {
      const q = sanitizeControlChars(request.query.q ?? '').trim();
      if (!q) {
        return reply.code(200).send({ matches: [] });
      }
      if (q.length > 128) {
        return reply.code(400).send({ error: 'Search query cannot exceed 128 characters' });
      }

      const parsedLimit = Number.parseInt(request.query.limit ?? '50', 10);
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(1, parsedLimit), 100) : 50;

      const matches = searchInterfaces(db, q, limit);
      return reply.code(200).send({ matches });
    },
  );
}
