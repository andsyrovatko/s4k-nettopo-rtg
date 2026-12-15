import type { FastifyReply, FastifyRequest } from 'fastify';
import type { GridColumns, LanguageCode, ThemeMode, UserRole } from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import { timingSafeStringEqual } from '../security/sanitize.js';
import { AUTH_COOKIE_NAME, verifyAuthToken } from './jwt.js';

export interface AuthenticatedUser {
  id: number;
  username: string;
  fullName: string;
  role: UserRole;
  theme: ThemeMode;
  language: LanguageCode;
  gridColumns: GridColumns;
  sidebarCollapsed: boolean;
  sidebarWidth: number | null;
  showPeaks: boolean;
  showInterpolatedPoints: boolean;
  syncTooltips: boolean;
  canChangePassword: boolean;
  startChartsLocked: boolean;
  fullNameLocked: boolean;
  lockoutExempt: boolean;
  isRoot: boolean;
  tokenVersion: number;
  isActive: boolean;
  createdAt: number;
  updatedAt: number;
  lastLoginAt: number | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthenticatedUser;
  }
}

interface DbUserAuthRow {
  id: number;
  username: string;
  full_name: string;
  role: UserRole;
  theme: ThemeMode;
  language: LanguageCode;
  grid_columns: GridColumns;
  sidebar_collapsed: number;
  sidebar_width: number | null;
  show_peaks: number;
  show_interpolated_points: number;
  sync_tooltips: number;
  can_change_password: number;
  start_charts_locked: number;
  full_name_locked: number;
  lockout_exempt: number;
  token_version: number;
  is_active: number;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

export const DEMO_MODE_FORBIDDEN_ERROR = 'This action is disabled in Demo Mode';

export interface AuthGuards {
  requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireRole: (...roles: UserRole[]) => (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  blockInDemoMode: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
}

export function createAuthGuards(db: SqliteDatabase, config: AppConfig): AuthGuards {
  const requireAuth = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = request.cookies[AUTH_COOKIE_NAME];
    if (!token) {
      await reply.code(401).send({ error: 'Authentication required' });
      return;
    }

    const payload = verifyAuthToken(token, config.jwtSecret);
    if (!payload) {
      await reply.code(401).send({ error: 'Invalid or expired session' });
      return;
    }

    const row = db
      .prepare(
        `SELECT id, username, full_name, role, theme, language, grid_columns, sidebar_collapsed, sidebar_width, show_peaks,
                show_interpolated_points, sync_tooltips, can_change_password, start_charts_locked, full_name_locked, lockout_exempt, token_version, is_active, created_at, updated_at, last_login_at
         FROM users
         WHERE id = ?`,
      )
      .get(payload.userId) as DbUserAuthRow | undefined;
    if (!row || row.is_active !== 1 || row.token_version !== payload.tokenVersion) {
      await reply.code(401).send({ error: 'Session revoked or user inactive' });
      return;
    }

    request.authUser = {
      id: row.id,
      username: row.username,
      fullName: row.full_name ?? '',
      role: row.role,
      theme: row.theme,
      language: row.language,
      gridColumns: row.grid_columns,
      sidebarCollapsed: row.sidebar_collapsed === 1,
      sidebarWidth: row.sidebar_width ?? null,
      showPeaks: row.show_peaks === 1,
      showInterpolatedPoints: row.show_interpolated_points === 1,
      syncTooltips: row.sync_tooltips === 1,
      canChangePassword: row.can_change_password === 1,
      startChartsLocked: row.start_charts_locked === 1,
      fullNameLocked: row.full_name_locked === 1,
      lockoutExempt: row.lockout_exempt === 1,
      isRoot: Boolean(
        config.adminUser &&
          timingSafeStringEqual(row.username.toLowerCase(), config.adminUser.toLowerCase()),
      ),
      tokenVersion: row.token_version,
      isActive: row.is_active === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastLoginAt: row.last_login_at,
    };
  };

  const requireRole = (...roles: UserRole[]) => {
    return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      if (!request.authUser) {
        await requireAuth(request, reply);
        if (reply.sent) {
          return;
        }
      }

      if (!request.authUser || !roles.includes(request.authUser.role)) {
        await reply.code(403).send({ error: 'Insufficient permissions' });
        return;
      }
    };
  };

  const blockInDemoMode = async (_request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (config.demoMode) {
      await reply.code(403).send({ error: DEMO_MODE_FORBIDDEN_ERROR });
      return;
    }
  };

  return { requireAuth, requireRole, blockInDemoMode };
}
