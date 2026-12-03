import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import {
  canEditUserFullName,
  canToggleFullNameLock,
  canToggleStartChartsLock,
  compareUsersByHierarchy,
  isAsciiPrintablePassword,
  validatePasswordPolicy,
  type SystemHealthDto,
  type TaskStateDto,
  type UserRole,
} from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import type { AuthGuards } from '../auth/rbac.js';
import {
  countActiveSuperadmins,
  findUserById,
  findUserByUsername,
  listAllUsers,
  mapUserDto,
} from '../db/queries/users.js';
import { hashPassword } from '../auth/password.js';
import { clearSystemEvents, listSystemEvents } from '../db/queries/events.js';
import {
  parseStrictPositiveInt,
  sanitizeControlChars,
  timingSafeStringEqual,
} from '../security/sanitize.js';
import type { PollerBridge } from '../worker/bridge.js';

const VALID_ROLES = new Set<UserRole>(['superadmin', 'admin', 'operator']);

function parseFullName(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'fullName must be a string' };
  }
  const cleaned = sanitizeControlChars(raw).trim();
  if (cleaned.length > 120) {
    return { ok: false, error: 'Full name cannot exceed 120 characters' };
  }
  return { ok: true, value: cleaned };
}

function getFileSizeSafe(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function registerAdminRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  config: AppConfig,
  guards: AuthGuards,
  pollerBridge?: PollerBridge,
): void {
  const adminOrSuper = guards.requireRole('admin', 'superadmin');
  const superadminOnly = guards.requireRole('superadmin');

  const isRootSuperadmin = (username: string): boolean =>
    Boolean(
      config.adminUser &&
        timingSafeStringEqual(username.toLowerCase(), config.adminUser.toLowerCase()),
    );

  const canManagePasswordPolicy = (
    actor: import('../auth/rbac.js').AuthenticatedUser,
    target: { username: string; role: UserRole },
  ): boolean => {
    if (isRootSuperadmin(target.username)) {
      return false;
    }
    if (actor.isRoot) {
      return true;
    }
    if (actor.role === 'superadmin') {
      return target.role === 'admin' || target.role === 'operator';
    }
    if (actor.role === 'admin') {
      return target.role === 'operator';
    }
    return false;
  };

  app.get('/api/admin/users', { preHandler: adminOrSuper }, async (_request, reply) => {
    const users = listAllUsers(db)
      .map((u) => {
        const root = isRootSuperadmin(u.username);
        return {
          ...u,
          isProtected: root,
          isRoot: root,
        };
      })
      .sort(compareUsersByHierarchy);
    return reply.code(200).send({ users });
  });

  app.post<{ Body: { username?: string; password?: string; role?: UserRole; fullName?: string } }>(
    '/api/admin/users',
    { preHandler: [adminOrSuper, guards.blockInDemoMode] },
    async (request, reply) => {
      const actor = request.authUser!;
      const username = sanitizeControlChars(request.body?.username ?? '').trim();
      const password = request.body?.password ?? '';
      const role = request.body?.role ?? 'operator';

      let fullName = '';
      if (request.body?.fullName !== undefined) {
        const parsedName = parseFullName(request.body.fullName);
        if (!parsedName.ok) {
          return reply.code(400).send({ error: parsedName.error });
        }
        fullName = parsedName.value;
      }

      if (!username || username.length < 2 || username.length > 64) {
        return reply.code(400).send({ error: 'Valid username (2-64 chars) is required' });
      }
      if (password.length > 256) {
        return reply.code(400).send({ error: 'Password cannot exceed 256 characters' });
      }
      if (!password) {
        return reply.code(400).send({ error: 'Password is required' });
      }
      if (!isAsciiPrintablePassword(password)) {
        return reply.code(400).send({
          error: 'Password must contain only printable ASCII (Latin) characters',
        });
      }
      if (!actor.isRoot && !validatePasswordPolicy(password).valid) {
        return reply.code(400).send({
          error:
            'Password must be at least 8 characters, contain only Latin/ASCII characters, at least 1 uppercase Latin letter, and at least 1 digit',
        });
      }
      if (!VALID_ROLES.has(role)) {
        return reply.code(400).send({ error: 'Invalid role' });
      }
      if (actor.role === 'admin' && role === 'superadmin') {
        return reply.code(403).send({ error: 'Admins cannot create superadmin accounts' });
      }
      if (findUserByUsername(db, username)) {
        return reply.code(409).send({ error: 'Username already exists' });
      }

      const passwordHash = await hashPassword(password);
      const now = Math.floor(Date.now() / 1000);
      const info = db
        .prepare(
          `INSERT INTO users (username, full_name, password_hash, role, theme, language, token_version, is_active, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'system', ?, 1, 1, ?, ?)`,
        )
        .run(username, fullName, passwordHash, role, config.defaultLanguage, now, now);

      const created = findUserById(db, Number(info.lastInsertRowid));
      const createdRoot = created ? isRootSuperadmin(created.username) : false;
      return reply.code(201).send({
        user: created ? { ...mapUserDto(created), isProtected: createdRoot, isRoot: createdRoot } : null,
      });
    },
  );

  app.patch<{
    Params: { id: string };
    Body: { role?: UserRole; password?: string; isActive?: boolean; fullName?: string };
  }>('/api/admin/users/:id', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, async (request, reply) => {
    const actor = request.authUser!;
    const targetId = parseStrictPositiveInt(request.params.id);
    if (targetId === null) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }

    const existing = findUserById(db, targetId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found' });
    }

    const targetIsRoot = isRootSuperadmin(existing.username);
    const nextRole = request.body?.role ?? existing.role;
    if (!VALID_ROLES.has(nextRole)) {
      return reply.code(400).send({ error: 'Invalid role' });
    }

    const nextIsActive =
      request.body?.isActive === undefined ? existing.is_active === 1 : Boolean(request.body.isActive);

    const newPassword = request.body?.password;
    if (newPassword !== undefined) {
      if (typeof newPassword !== 'string' || newPassword.length > 256) {
        return reply.code(400).send({ error: 'Password cannot exceed 256 characters' });
      }
      if (!newPassword) {
        return reply.code(400).send({ error: 'Password is required' });
      }
      if (!isAsciiPrintablePassword(newPassword)) {
        return reply.code(400).send({
          error: 'Password must contain only printable ASCII (Latin) characters',
        });
      }
      if (!actor.isRoot && !validatePasswordPolicy(newPassword).valid) {
        return reply.code(400).send({
          error:
            'Password must be at least 8 characters, contain only Latin/ASCII characters, at least 1 uppercase Latin letter, and at least 1 digit',
        });
      }
    }

    let nextFullName = existing.full_name ?? '';
    if (request.body?.fullName !== undefined) {
      const parsedName = parseFullName(request.body.fullName);
      if (!parsedName.ok) {
        return reply.code(400).send({ error: parsedName.error });
      }
      if (
        !canEditUserFullName(actor, {
          id: existing.id,
          role: existing.role,
          isRoot: targetIsRoot,
          fullNameLocked: existing.full_name_locked === 1,
        })
      ) {
        return reply.code(403).send({ error: 'Insufficient permissions to edit full name for this user' });
      }
      nextFullName = parsedName.value;
    }

    if (targetIsRoot && (nextRole !== 'superadmin' || !nextIsActive)) {
      return reply.code(403).send({
        error: 'Cannot deactivate or change role of the root superadmin account',
      });
    }

    if (actor.role === 'admin' && (existing.role === 'superadmin' || nextRole === 'superadmin')) {
      return reply.code(403).send({ error: 'Admins cannot modify superadmin accounts' });
    }

    const wasActiveSuperadmin = existing.role === 'superadmin' && existing.is_active === 1;
    const willBeActiveSuperadmin = nextRole === 'superadmin' && nextIsActive;
    if (wasActiveSuperadmin && !willBeActiveSuperadmin && countActiveSuperadmins(db) <= 1) {
      return reply.code(400).send({ error: 'Cannot demote or deactivate the last active superadmin' });
    }

    const now = Math.floor(Date.now() / 1000);
    const nextHash = newPassword ? await hashPassword(newPassword) : existing.password_hash;
    const revokeTokens =
      nextRole !== existing.role || nextIsActive !== (existing.is_active === 1) || Boolean(newPassword);
    const nextTokenVersion = revokeTokens ? existing.token_version + 1 : existing.token_version;

    db.prepare(
      `UPDATE users
       SET role = ?, full_name = ?, password_hash = ?, is_active = ?, token_version = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextRole, nextFullName, nextHash, nextIsActive ? 1 : 0, nextTokenVersion, now, targetId);

    const updated = findUserById(db, targetId);
    const updatedRoot = updated ? isRootSuperadmin(updated.username) : false;
    return reply.code(200).send({
      user: updated ? { ...mapUserDto(updated), isProtected: updatedRoot, isRoot: updatedRoot } : null,
    });
  });

  const fullNameHandler = async (
    request: import('fastify').FastifyRequest<{
      Params: { id: string };
      Body: { fullName?: unknown };
    }>,
    reply: import('fastify').FastifyReply,
  ) => {
    const actor = request.authUser!;
    const targetId = parseStrictPositiveInt(request.params.id);
    if (targetId === null) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }

    const parsedName = parseFullName(request.body?.fullName);
    if (!parsedName.ok) {
      return reply.code(400).send({ error: parsedName.error });
    }

    const existing = findUserById(db, targetId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found' });
    }

    const targetIsRoot = isRootSuperadmin(existing.username);
    if (
      !canEditUserFullName(actor, {
        id: existing.id,
        role: existing.role,
        isRoot: targetIsRoot,
        fullNameLocked: existing.full_name_locked === 1,
      })
    ) {
      return reply.code(403).send({ error: 'Insufficient permissions to edit full name for this user' });
    }

    const now = Math.floor(Date.now() / 1000);
    db.prepare('UPDATE users SET full_name = ?, updated_at = ? WHERE id = ?').run(
      parsedName.value,
      now,
      targetId,
    );

    const updated = findUserById(db, targetId);
    const updatedRoot = updated ? isRootSuperadmin(updated.username) : false;
    return reply.code(200).send({
      user: updated
        ? { ...mapUserDto(updated, now), isProtected: updatedRoot, isRoot: updatedRoot }
        : null,
    });
  };

  app.patch<{
    Params: { id: string };
    Body: { fullName?: unknown };
  }>('/api/users/:id/full-name', { preHandler: [guards.requireAuth, guards.blockInDemoMode] }, fullNameHandler);

  app.patch<{
    Params: { id: string };
    Body: { fullName?: unknown };
  }>('/api/admin/users/:id/full-name', { preHandler: [guards.requireAuth, guards.blockInDemoMode] }, fullNameHandler);

  const passwordPolicyHandler = async (
    request: import('fastify').FastifyRequest<{
      Params: { id: string };
      Body: { canChangePassword?: unknown };
    }>,
    reply: import('fastify').FastifyReply,
  ) => {
    const actor = request.authUser!;
    const targetId = parseStrictPositiveInt(request.params.id);
    if (targetId === null) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (typeof request.body?.canChangePassword !== 'boolean') {
      return reply.code(400).send({ error: 'canChangePassword must be a boolean' });
    }

    const existing = findUserById(db, targetId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found' });
    }

    if (!canManagePasswordPolicy(actor, existing)) {
      return reply.code(403).send({
        error: 'Insufficient permissions to modify password policy for this user',
      });
    }

    const now = Math.floor(Date.now() / 1000);
    db.prepare('UPDATE users SET can_change_password = ?, updated_at = ? WHERE id = ?').run(
      request.body.canChangePassword ? 1 : 0,
      now,
      targetId,
    );

    const updated = findUserById(db, targetId);
    return reply.code(200).send({
      user: updated
        ? { ...mapUserDto(updated), isProtected: isRootSuperadmin(updated.username) }
        : null,
    });
  };

  app.patch<{
    Params: { id: string };
    Body: { canChangePassword?: unknown };
  }>('/api/users/:id/password-policy', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, passwordPolicyHandler);

  app.patch<{
    Params: { id: string };
    Body: { canChangePassword?: unknown };
  }>('/api/admin/users/:id/password-policy', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, passwordPolicyHandler);

  const startChartsLockHandler = async (
    request: import('fastify').FastifyRequest<{
      Params: { id: string };
      Body: { startChartsLocked?: unknown };
    }>,
    reply: import('fastify').FastifyReply,
  ) => {
    const actor = request.authUser!;
    const targetId = parseStrictPositiveInt(request.params.id);
    if (targetId === null) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (typeof request.body?.startChartsLocked !== 'boolean') {
      return reply.code(400).send({ error: 'startChartsLocked must be a boolean' });
    }

    const existing = findUserById(db, targetId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found' });
    }

    const targetIsRoot = isRootSuperadmin(existing.username);
    if (
      !canToggleStartChartsLock(actor, {
        id: existing.id,
        role: existing.role,
        isRoot: targetIsRoot,
      })
    ) {
      return reply.code(403).send({
        error: 'Insufficient permissions to modify Start Charts lock for this user',
      });
    }

    const now = Math.floor(Date.now() / 1000);
    db.prepare('UPDATE users SET start_charts_locked = ?, updated_at = ? WHERE id = ?').run(
      request.body.startChartsLocked ? 1 : 0,
      now,
      targetId,
    );

    const updated = findUserById(db, targetId);
    const updatedRoot = updated ? isRootSuperadmin(updated.username) : false;
    return reply.code(200).send({
      user: updated
        ? { ...mapUserDto(updated, now), isProtected: updatedRoot, isRoot: updatedRoot }
        : null,
    });
  };

  app.patch<{
    Params: { id: string };
    Body: { startChartsLocked?: unknown };
  }>('/api/users/:id/start-charts-lock', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, startChartsLockHandler);

  app.patch<{
    Params: { id: string };
    Body: { startChartsLocked?: unknown };
  }>('/api/admin/users/:id/start-charts-lock', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, startChartsLockHandler);

  const fullNameLockHandler = async (
    request: import('fastify').FastifyRequest<{
      Params: { id: string };
      Body: { fullNameLocked?: unknown };
    }>,
    reply: import('fastify').FastifyReply,
  ) => {
    const actor = request.authUser!;
    const targetId = parseStrictPositiveInt(request.params.id);
    if (targetId === null) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (typeof request.body?.fullNameLocked !== 'boolean') {
      return reply.code(400).send({ error: 'fullNameLocked must be a boolean' });
    }

    const existing = findUserById(db, targetId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found' });
    }

    const targetIsRoot = isRootSuperadmin(existing.username);
    if (
      !canToggleFullNameLock(actor, {
        id: existing.id,
        role: existing.role,
        isRoot: targetIsRoot,
      })
    ) {
      return reply.code(403).send({
        error: 'Insufficient permissions to modify Full Name lock for this user',
      });
    }

    const now = Math.floor(Date.now() / 1000);
    db.prepare('UPDATE users SET full_name_locked = ?, updated_at = ? WHERE id = ?').run(
      request.body.fullNameLocked ? 1 : 0,
      now,
      targetId,
    );

    const updated = findUserById(db, targetId);
    const updatedRoot = updated ? isRootSuperadmin(updated.username) : false;
    return reply.code(200).send({
      user: updated
        ? { ...mapUserDto(updated, now), isProtected: updatedRoot, isRoot: updatedRoot }
        : null,
    });
  };

  app.patch<{
    Params: { id: string };
    Body: { fullNameLocked?: unknown };
  }>('/api/users/:id/full-name-lock', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, fullNameLockHandler);

  app.patch<{
    Params: { id: string };
    Body: { fullNameLocked?: unknown };
  }>('/api/admin/users/:id/full-name-lock', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, fullNameLockHandler);

  const lockoutExemptHandler = async (
    request: import('fastify').FastifyRequest<{
      Params: { id: string };
      Body: { lockoutExempt?: unknown };
    }>,
    reply: import('fastify').FastifyReply,
  ) => {
    const actor = request.authUser!;
    const targetId = parseStrictPositiveInt(request.params.id);
    if (targetId === null) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }
    if (typeof request.body?.lockoutExempt !== 'boolean') {
      return reply.code(400).send({ error: 'lockoutExempt must be a boolean' });
    }

    const existing = findUserById(db, targetId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found' });
    }

    if (!canManagePasswordPolicy(actor, existing)) {
      return reply.code(403).send({
        error: 'Insufficient permissions to modify lockout policy for this user',
      });
    }

    const now = Math.floor(Date.now() / 1000);
    if (request.body.lockoutExempt) {
      db.prepare(
        `UPDATE users
         SET lockout_exempt = 1, failed_login_attempts = 0, last_failed_login_at = NULL, locked_until = NULL, updated_at = ?
         WHERE id = ?`,
      ).run(now, targetId);
    } else {
      db.prepare('UPDATE users SET lockout_exempt = 0, updated_at = ? WHERE id = ?').run(
        now,
        targetId,
      );
    }

    const updated = findUserById(db, targetId);
    return reply.code(200).send({
      user: updated
        ? { ...mapUserDto(updated, now), isProtected: isRootSuperadmin(updated.username) }
        : null,
    });
  };

  app.patch<{
    Params: { id: string };
    Body: { lockoutExempt?: unknown };
  }>('/api/users/:id/lockout-exempt', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, lockoutExemptHandler);

  app.patch<{
    Params: { id: string };
    Body: { lockoutExempt?: unknown };
  }>('/api/admin/users/:id/lockout-exempt', { preHandler: [adminOrSuper, guards.blockInDemoMode] }, lockoutExemptHandler);

  const unblockUserHandler = async (
    request: import('fastify').FastifyRequest<{ Params: { id: string } }>,
    reply: import('fastify').FastifyReply,
  ) => {
    const actor = request.authUser!;
    const targetId = parseStrictPositiveInt(request.params.id);
    if (targetId === null) {
      return reply.code(400).send({ error: 'Invalid user ID' });
    }

    const existing = findUserById(db, targetId);
    if (!existing) {
      return reply.code(404).send({ error: 'User not found' });
    }

    if (!canManagePasswordPolicy(actor, existing)) {
      return reply.code(403).send({
        error: 'Insufficient permissions to unblock this user',
      });
    }

    const now = Math.floor(Date.now() / 1000);
    db.prepare(
      `UPDATE users
       SET failed_login_attempts = 0, last_failed_login_at = NULL, locked_until = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(now, targetId);

    const updated = findUserById(db, targetId);
    return reply.code(200).send({
      user: updated
        ? { ...mapUserDto(updated, now), isProtected: isRootSuperadmin(updated.username) }
        : null,
    });
  };

  app.post<{ Params: { id: string } }>(
    '/api/users/:id/unblock',
    { preHandler: [adminOrSuper, guards.blockInDemoMode] },
    unblockUserHandler,
  );

  app.post<{ Params: { id: string } }>(
    '/api/admin/users/:id/unblock',
    { preHandler: [adminOrSuper, guards.blockInDemoMode] },
    unblockUserHandler,
  );

  app.delete<{ Params: { id: string } }>(
    '/api/admin/users/:id',
    { preHandler: [adminOrSuper, guards.blockInDemoMode] },
    async (request, reply) => {
      const actor = request.authUser!;
      const targetId = parseStrictPositiveInt(request.params.id);
      if (targetId === null) {
        return reply.code(400).send({ error: 'Invalid user ID' });
      }
      if (targetId === actor.id) {
        return reply.code(400).send({ error: 'Cannot delete your own account' });
      }

      const existing = findUserById(db, targetId);
      if (!existing) {
        return reply.code(404).send({ error: 'User not found' });
      }

      if (isRootSuperadmin(existing.username)) {
        return reply.code(403).send({ error: 'Cannot delete the root superadmin account' });
      }

      if (actor.role === 'admin' && existing.role === 'superadmin') {
        return reply.code(403).send({ error: 'Admins cannot delete superadmin accounts' });
      }

      if (existing.role === 'superadmin' && existing.is_active === 1 && countActiveSuperadmins(db) <= 1) {
        return reply.code(400).send({ error: 'Cannot delete the last active superadmin' });
      }

      db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
      return reply.code(200).send({ ok: true });
    },
  );

  const syncTask: TaskStateDto = {
    running: false,
    startedAt: null,
    finishedAt: null,
    summary: null,
    error: null,
  };

  const discoverTask: TaskStateDto = {
    running: false,
    startedAt: null,
    finishedAt: null,
    summary: null,
    error: null,
  };

  const triggerSyncHandler = async (
    _request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    if (!pollerBridge) {
      return reply.code(503).send({ error: 'Poller worker is unavailable' });
    }
    if (syncTask.running) {
      return reply.code(200).send({ status: 'already_running', task: { ...syncTask } });
    }

    syncTask.running = true;
    syncTask.startedAt = Date.now();
    syncTask.finishedAt = null;
    syncTask.summary = null;
    syncTask.error = null;

    void pollerBridge
      .triggerSyncHosts()
      .then((raw) => {
        const res = raw as {
          aborted?: boolean;
          reason?: string;
          included?: number;
          newlyActivatedHostIds?: number[];
          archived?: number;
        } | null;
        if (res?.aborted) {
          syncTask.error = res.reason ?? 'Host config sync aborted';
          syncTask.summary = null;
        } else {
          const inc = res?.included ?? 0;
          const added = res?.newlyActivatedHostIds?.length ?? 0;
          const arch = res?.archived ?? 0;
          syncTask.summary = `Synced ${inc} hosts (${added} new, ${arch} archived)`;
          syncTask.error = null;
        }
      })
      .catch((err) => {
        syncTask.error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        syncTask.running = false;
        syncTask.finishedAt = Date.now();
      });

    return reply.code(202).send({ status: 'started', task: { ...syncTask } });
  };

  const triggerDiscoverHandler = async (
    _request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    if (!pollerBridge) {
      return reply.code(503).send({ error: 'Poller worker is unavailable' });
    }
    if (discoverTask.running) {
      return reply.code(200).send({ status: 'already_running', task: { ...discoverTask } });
    }

    discoverTask.running = true;
    discoverTask.startedAt = Date.now();
    discoverTask.finishedAt = null;
    discoverTask.summary = null;
    discoverTask.error = null;

    void pollerBridge
      .triggerDiscoverAll()
      .then((raw) => {
        const results = Array.isArray(raw)
          ? (raw as Array<{ ok: boolean; discoveredCount: number }>)
          : [];
        const total = results.length;
        const okCount = results.filter((r) => r.ok).length;
        const ifCount = results.reduce((sum, r) => sum + (r.discoveredCount ?? 0), 0);
        discoverTask.summary = `Discovered ${ifCount} interfaces across ${okCount}/${total} UP hosts`;
        discoverTask.error = null;
      })
      .catch((err) => {
        discoverTask.error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        discoverTask.running = false;
        discoverTask.finishedAt = Date.now();
      });

    return reply.code(202).send({ status: 'started', task: { ...discoverTask } });
  };

  const systemHealthHandler = async (
    _request: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    const mem = process.memoryUsage();
    const hostCounts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN is_archived = 0 THEN 1 ELSE 0 END) AS active_hosts,
           SUM(CASE WHEN is_archived = 0 AND status = 'UP' THEN 1 ELSE 0 END) AS up_hosts,
           SUM(CASE WHEN is_archived = 0 AND status = 'DOWN' THEN 1 ELSE 0 END) AS down_hosts,
           SUM(CASE WHEN is_archived = 1 THEN 1 ELSE 0 END) AS archived_hosts
         FROM hosts`,
      )
      .get() as {
      active_hosts: number | null;
      up_hosts: number | null;
      down_hosts: number | null;
      archived_hosts: number | null;
    };

    const ifCounts = db
      .prepare(
        `SELECT COUNT(*) AS active_interfaces
         FROM interfaces i
         JOIN hosts h ON h.id = i.host_id
         WHERE h.is_archived = 0 AND i.is_hidden = 0 AND i.is_stale = 0`,
      )
      .get() as { active_interfaces: number };

    const telemetry = pollerBridge?.getTelemetry();
    const dbSizeBytes = config.dbPath === ':memory:' ? 0 : getFileSizeSafe(config.dbPath);
    const walSizeBytes = config.dbPath === ':memory:' ? 0 : getFileSizeSafe(`${config.dbPath}-wal`);

    const health: SystemHealthDto = {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      dbSizeBytes,
      walSizeBytes,
      activeHosts: hostCounts.active_hosts ?? 0,
      upHosts: hostCounts.up_hosts ?? 0,
      downHosts: hostCounts.down_hosts ?? 0,
      archivedHosts: hostCounts.archived_hosts ?? 0,
      activeInterfaces: ifCounts.active_interfaces,
      lastPingDurationMs: telemetry?.lastPingDurationMs ?? null,
      lastSnmpDurationMs: telemetry?.lastSnmpDurationMs ?? null,
      snmpSuccessRate1h: telemetry?.snmpSuccessRate1h ?? null,
      snmpFailedPolls1h: telemetry?.snmpFailedPolls1h ?? 0,
      uptimeSec: Math.floor(process.uptime()),
      tasks: {
        sync: { ...syncTask },
        discover: { ...discoverTask },
      },
    };

    return reply.code(200).send(health);
  };

  app.post('/api/admin/sync-hosts', { preHandler: [superadminOnly, guards.blockInDemoMode] }, triggerSyncHandler);
  app.post('/api/system/sync', { preHandler: [superadminOnly, guards.blockInDemoMode] }, triggerSyncHandler);

  app.post('/api/admin/discover-all', { preHandler: [superadminOnly, guards.blockInDemoMode] }, triggerDiscoverHandler);
  app.post('/api/system/discover', { preHandler: [superadminOnly, guards.blockInDemoMode] }, triggerDiscoverHandler);

  app.get('/api/admin/system-health', { preHandler: superadminOnly }, systemHealthHandler);
  app.get('/api/system/health', { preHandler: superadminOnly }, systemHealthHandler);

  app.get<{ Querystring: { limit?: string } }>(
    '/api/system/events',
    { preHandler: superadminOnly },
    async (request, reply) => {
      const parsed = Number.parseInt(request.query.limit ?? '100', 10);
      const limit = Number.isFinite(parsed) ? Math.min(Math.max(1, parsed), 500) : 100;
      const events = listSystemEvents(db, limit);
      return reply.code(200).send({ events });
    },
  );

  app.delete('/api/system/events', { preHandler: [superadminOnly, guards.blockInDemoMode] }, async (_request, reply) => {
    const deleted = clearSystemEvents(db);
    return reply.code(200).send({ ok: true, deleted });
  });
}
