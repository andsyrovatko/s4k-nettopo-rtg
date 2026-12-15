import type { FastifyInstance } from 'fastify';
import {
  isAsciiPrintablePassword,
  validatePasswordPolicy,
  type GridColumns,
  type LanguageCode,
  type LoginLockoutMetaDto,
  type ThemeMode,
  type UserDto,
} from '@nettopo-rtg/shared';
import { normalizeLanguageCode, type AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import { recordSystemEvent } from '../db/queries/events.js';
import {
  clearIpBlockRecord,
  getIpBlockRecord,
  getNotificationConfig,
  getSecuritySettings,
  recordIpFailedAttempt,
} from '../db/queries/security.js';
import { findUserById, findUserByUsername, mapUserDto } from '../db/queries/users.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import {
  clearAuthCookie,
  resolveCookieSecure,
  resolveTokenTtlSec,
  setAuthCookie,
  signAuthToken,
} from '../auth/jwt.js';
import type { AuthGuards } from '../auth/rbac.js';
import {
  dispatchFailedLoginAlert,
  dispatchIpBlockedAlert,
  dispatchUserBlockedAlert,
} from '../security/alerts.js';
import { extractClientIp, isIpWhitelisted } from '../security/ipUtils.js';
import { sanitizeControlChars, timingSafeStringEqual } from '../security/sanitize.js';

const VALID_THEMES = new Set<ThemeMode>(['light', 'dark', 'system']);

export function registerAuthRoutes(
  app: FastifyInstance,
  db: SqliteDatabase,
  config: AppConfig,
  guards: AuthGuards,
): void {
  app.post<{ Body: { username?: unknown; password?: unknown } }>(
    '/api/auth/login',
    {
      config: {
        rateLimit: {
          max: 60,
          timeWindow: '1 minute',
          keyGenerator: (request) => extractClientIp(request),
        },
      },
    },
    async (request, reply) => {
      if (typeof request.body?.username !== 'string' || typeof request.body?.password !== 'string') {
        return reply.code(400).send({ error: 'Username and password are required' });
      }

      const username = sanitizeControlChars(request.body.username).trim();
      const password = request.body.password;

      if (!username || !password) {
        return reply.code(400).send({ error: 'Username and password are required' });
      }
      if (username.length > 64 || password.length > 256) {
        return reply.code(400).send({ error: 'Credentials exceed maximum allowed length' });
      }

      const now = Math.floor(Date.now() / 1000);
      const clientIp = extractClientIp(request);
      const security = getSecuritySettings(db);
      const whitelisted = isIpWhitelisted(clientIp, security.ipWhitelist);

      if (!whitelisted && isIpWhitelisted(clientIp, security.ipBlacklist)) {
        return reply.code(403).send({
          error: 'Access denied: your IP address is permanently blacklisted',
        });
      }

      // Check active IP block before authenticating (whitelisted IPs are never blocked)
      if (!whitelisted) {
        const ipBlock = getIpBlockRecord(db, clientIp);
        if (ipBlock?.blocked_until && ipBlock.blocked_until > now) {
          const remainingMinutes = Math.max(1, Math.ceil((ipBlock.blocked_until - now) / 60));
          const lockout: LoginLockoutMetaDto = {
            blocked: true,
            blockType: 'ip',
            remainingAttempts: 0,
            attemptsUsed: ipBlock.failed_attempts,
            maxAttempts: security.maxLoginAttempts,
            remainingMinutes,
          };
          return reply.code(429).send({
            error: `IP address temporarily blocked for ${remainingMinutes} minute(s)`,
            lockout,
          });
        }
        if (ipBlock?.blocked_until && ipBlock.blocked_until <= now) {
          clearIpBlockRecord(db, clientIp);
        }
      }

      const user = findUserByUsername(db, username);

      // Non-existent username -> track per-IP failed attempts & ban IP on threshold (unless whitelisted)
      if (!user) {
        if (whitelisted) {
          return reply.code(401).send({ error: 'Invalid credentials' });
        }

        const ipState = recordIpFailedAttempt(db, clientIp, username, security, now);
        const notifyConfig = getNotificationConfig(db);

        if (ipState.newlyBlocked) {
          recordSystemEvent(db, {
            eventType: 'ip_blocked',
            severity: 'warn',
            message: `Fail2Ban blocked IP ${clientIp} after ${ipState.attempts}/${security.maxLoginAttempts} failed login attempts for non-existent username "${username}"`,
            details: {
              blockType: 'ip',
              userExists: false,
              ip: clientIp,
              username,
              attempts: ipState.attempts,
              maxAttempts: security.maxLoginAttempts,
              durationMinutes: security.lockoutDurationMinutes,
            },
            createdAt: now,
          });

          if (!config.demoMode) {
            dispatchIpBlockedAlert(notifyConfig, {
              clientIp,
              username,
              maxAttempts: security.maxLoginAttempts,
              durationMinutes: security.lockoutDurationMinutes,
              tsSec: now,
              branding: config.branding,
            });
          }

          const lockout: LoginLockoutMetaDto = {
            blocked: true,
            blockType: 'ip',
            remainingAttempts: 0,
            attemptsUsed: ipState.attempts,
            maxAttempts: security.maxLoginAttempts,
            remainingMinutes: security.lockoutDurationMinutes,
          };
          return reply.code(429).send({
            error: `IP address temporarily blocked for ${security.lockoutDurationMinutes} minute(s)`,
            lockout,
          });
        }

        if (!config.demoMode && ipState.attempts >= security.alertAfterAttempt) {
          dispatchFailedLoginAlert(notifyConfig, {
            username,
            clientIp,
            attempt: ipState.attempts,
            maxAttempts: security.maxLoginAttempts,
            targetType: 'ip',
            tsSec: now,
            branding: config.branding,
          });
        }

        const lockout: LoginLockoutMetaDto = {
          blocked: false,
          blockType: 'ip',
          remainingAttempts: Math.max(0, security.maxLoginAttempts - ipState.attempts),
          attemptsUsed: ipState.attempts,
          maxAttempts: security.maxLoginAttempts,
          remainingMinutes: 0,
        };
        return reply.code(401).send({ error: 'Invalid credentials', lockout });
      }

      const isRoot = Boolean(
        config.adminUser &&
          timingSafeStringEqual(user.username.toLowerCase(), config.adminUser.toLowerCase()),
      );
      const isExempt = isRoot || user.lockout_exempt === 1;
      const userLockoutEnabled = security.userLockoutEnabled !== false;
      const skipUserLockout = !userLockoutEnabled || isExempt;

      // Existing non-exempt user currently locked out (when user lockout is enabled)
      if (!skipUserLockout && user.locked_until && user.locked_until > now) {
        const remainingMinutes = Math.max(1, Math.ceil((user.locked_until - now) / 60));
        const lockout: LoginLockoutMetaDto = {
          blocked: true,
          blockType: 'user',
          remainingAttempts: 0,
          attemptsUsed: user.failed_login_attempts,
          maxAttempts: security.maxLoginAttempts,
          remainingMinutes,
        };
        return reply.code(423).send({
          error: `Account temporarily locked for ${remainingMinutes} minute(s)`,
          lockout,
        });
      }

      if (user.is_active !== 1) {
        return reply.code(401).send({ error: 'Invalid credentials' });
      }

      const ok = await verifyPassword(user.password_hash, password);
      if (!ok) {
        // Existing username + wrong password: NEVER ban IP; track per-user failed attempts
        const resetCutoff = security.attemptResetMinutes * 60;
        const previousLockExpired = user.locked_until !== null && user.locked_until <= now;
        const staleAttempts =
          user.last_failed_login_at !== null && now - user.last_failed_login_at >= resetCutoff;

        const baseAttempts =
          previousLockExpired || staleAttempts ? 0 : user.failed_login_attempts;
        const nextAttempts = baseAttempts + 1;
        const notifyConfig = getNotificationConfig(db);

        if (skipUserLockout) {
          db.prepare(
            `UPDATE users
             SET failed_login_attempts = ?, last_failed_login_at = ?, locked_until = NULL, updated_at = ?
             WHERE id = ?`,
          ).run(nextAttempts, now, now, user.id);

          if (!config.demoMode && nextAttempts >= security.alertAfterAttempt) {
            dispatchFailedLoginAlert(notifyConfig, {
              username: user.username,
              clientIp,
              attempt: Math.min(nextAttempts, security.maxLoginAttempts),
              maxAttempts: security.maxLoginAttempts,
              targetType: 'user',
              tsSec: now,
              branding: config.branding,
            });
          }

          return reply.code(401).send({ error: 'Invalid credentials' });
        }

        const shouldLock = nextAttempts >= security.maxLoginAttempts;
        const lockedUntil = shouldLock ? now + security.lockoutDurationMinutes * 60 : null;

        db.prepare(
          `UPDATE users
           SET failed_login_attempts = ?, last_failed_login_at = ?, locked_until = ?, updated_at = ?
           WHERE id = ?`,
        ).run(nextAttempts, now, lockedUntil, now, user.id);

        if (shouldLock) {
          recordSystemEvent(db, {
            eventType: 'user_locked',
            severity: 'warn',
            message: `Existing user "${user.username}" locked for ${security.lockoutDurationMinutes}m after ${nextAttempts}/${security.maxLoginAttempts} failed login attempts from ${clientIp}`,
            details: {
              blockType: 'user',
              userExists: true,
              userId: user.id,
              username: user.username,
              ip: clientIp,
              attempts: nextAttempts,
              maxAttempts: security.maxLoginAttempts,
              durationMinutes: security.lockoutDurationMinutes,
            },
            createdAt: now,
          });

          if (!config.demoMode) {
            dispatchUserBlockedAlert(notifyConfig, {
              username: user.username,
              clientIp,
              maxAttempts: security.maxLoginAttempts,
              durationMinutes: security.lockoutDurationMinutes,
              tsSec: now,
              branding: config.branding,
            });
          }

          const lockout: LoginLockoutMetaDto = {
            blocked: true,
            blockType: 'user',
            remainingAttempts: 0,
            attemptsUsed: nextAttempts,
            maxAttempts: security.maxLoginAttempts,
            remainingMinutes: security.lockoutDurationMinutes,
          };
          return reply.code(423).send({
            error: `Account temporarily locked for ${security.lockoutDurationMinutes} minute(s)`,
            lockout,
          });
        }

        if (!config.demoMode && nextAttempts >= security.alertAfterAttempt) {
          dispatchFailedLoginAlert(notifyConfig, {
            username: user.username,
            clientIp,
            attempt: nextAttempts,
            maxAttempts: security.maxLoginAttempts,
            targetType: 'user',
            tsSec: now,
            branding: config.branding,
          });
        }

        const lockout: LoginLockoutMetaDto = {
          blocked: false,
          blockType: 'user',
          remainingAttempts: Math.max(0, security.maxLoginAttempts - nextAttempts),
          attemptsUsed: nextAttempts,
          maxAttempts: security.maxLoginAttempts,
          remainingMinutes: 0,
        };
        return reply.code(401).send({ error: 'Invalid credentials', lockout });
      }

      // Successful login: immediately reset user's failed_login_attempts and locked_until
      db.prepare(
        `UPDATE users
         SET failed_login_attempts = 0, last_failed_login_at = NULL, locked_until = NULL,
             last_login_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(now, now, user.id);

      const tokenTtlSec = resolveTokenTtlSec(config.demoMode);
      const token = signAuthToken(
        { userId: user.id, tokenVersion: user.token_version },
        config.jwtSecret,
        tokenTtlSec,
      );
      setAuthCookie(reply, token, resolveCookieSecure(request, config.cookieSecure), tokenTtlSec);

      const dto: UserDto = {
        ...mapUserDto(
          {
            ...user,
            failed_login_attempts: 0,
            last_failed_login_at: null,
            locked_until: null,
            last_login_at: now,
            updated_at: now,
          },
          now,
        ),
        isRoot,
      };
      return reply.code(200).send({ user: dto });
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    clearAuthCookie(reply, resolveCookieSecure(request, config.cookieSecure));
    return reply.code(200).send({ ok: true });
  });

  app.get('/api/auth/me', { preHandler: guards.requireAuth }, async (request, reply) => {
    const u = request.authUser!;
    const dto: UserDto = {
      id: u.id,
      username: u.username,
      fullName: u.fullName,
      role: u.role,
      theme: u.theme,
      language: u.language,
      gridColumns: u.gridColumns,
      sidebarCollapsed: u.sidebarCollapsed,
      sidebarWidth: u.sidebarWidth,
      showPeaks: u.showPeaks,
      showInterpolatedPoints: u.showInterpolatedPoints,
      syncTooltips: u.syncTooltips,
      canChangePassword: u.canChangePassword,
      startChartsLocked: u.startChartsLocked,
      fullNameLocked: u.fullNameLocked,
      lockoutExempt: u.lockoutExempt,
      isRoot: u.isRoot,
      isActive: u.isActive,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      lastLoginAt: u.lastLoginAt,
    };
    return reply.code(200).send({ user: dto });
  });

  const preferencesHandler = async (
    request: {
      authUser?: import('../auth/rbac.js').AuthenticatedUser;
      body?: {
        theme?: ThemeMode;
        language?: LanguageCode;
        gridColumns?: GridColumns;
        sidebarCollapsed?: boolean;
        sidebarWidth?: number | null;
        showPeaks?: boolean;
        showInterpolatedPoints?: boolean;
        syncTooltips?: boolean;
      };
    },
    reply: import('fastify').FastifyReply,
  ) => {
    const u = request.authUser!;
    const nextTheme = request.body?.theme ?? u.theme;
    const enabledLangSet = new Set<LanguageCode>(config.enabledLanguages);
    let nextLang: LanguageCode;
    if (request.body?.language !== undefined) {
      const normalized = normalizeLanguageCode(
        typeof request.body.language === 'string' ? request.body.language : '',
      );
      if (!normalized || !enabledLangSet.has(normalized)) {
        return reply.code(400).send({ error: 'Invalid or disabled language' });
      }
      nextLang = normalized;
    } else {
      nextLang = enabledLangSet.has(u.language) ? u.language : config.defaultLanguage;
    }
    const nextGridColumns = request.body?.gridColumns ?? u.gridColumns;
    const nextSidebarCollapsed =
      request.body?.sidebarCollapsed === undefined
        ? u.sidebarCollapsed
        : Boolean(request.body.sidebarCollapsed);
    const nextSidebarWidth =
      request.body?.sidebarWidth === undefined
        ? u.sidebarWidth
        : request.body.sidebarWidth === null
          ? null
          : Math.round(Number(request.body.sidebarWidth));
    const nextShowPeaks =
      request.body?.showPeaks === undefined ? u.showPeaks : Boolean(request.body.showPeaks);
    const nextShowInterpolatedPoints =
      request.body?.showInterpolatedPoints === undefined
        ? u.showInterpolatedPoints
        : Boolean(request.body.showInterpolatedPoints);
    const nextSyncTooltips =
      request.body?.syncTooltips === undefined
        ? u.syncTooltips
        : Boolean(request.body.syncTooltips);

    if (!VALID_THEMES.has(nextTheme)) {
      return reply.code(400).send({ error: 'Invalid theme' });
    }
    if (nextGridColumns !== 1 && nextGridColumns !== 2 && nextGridColumns !== 3) {
      return reply.code(400).send({ error: 'Invalid gridColumns (must be 1, 2, or 3)' });
    }
    if (
      nextSidebarWidth !== null &&
      (!Number.isFinite(nextSidebarWidth) || nextSidebarWidth < 240 || nextSidebarWidth > 2000)
    ) {
      return reply.code(400).send({ error: 'Invalid sidebarWidth (must be between 240 and 2000)' });
    }

    const now = Math.floor(Date.now() / 1000);
    db.prepare(
      `UPDATE users
       SET theme = ?, language = ?, grid_columns = ?, sidebar_collapsed = ?, sidebar_width = ?,
           show_peaks = ?, show_interpolated_points = ?, sync_tooltips = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      nextTheme,
      nextLang,
      nextGridColumns,
      nextSidebarCollapsed ? 1 : 0,
      nextSidebarWidth,
      nextShowPeaks ? 1 : 0,
      nextShowInterpolatedPoints ? 1 : 0,
      nextSyncTooltips ? 1 : 0,
      now,
      u.id,
    );

    const updated = findUserById(db, u.id);
    return reply.code(200).send({
      user: updated ? { ...mapUserDto(updated, now), isRoot: u.isRoot } : null,
    });
  };

  app.patch<{
    Body: {
      theme?: ThemeMode;
      language?: LanguageCode;
      gridColumns?: GridColumns;
      sidebarCollapsed?: boolean;
      sidebarWidth?: number | null;
      showPeaks?: boolean;
      showInterpolatedPoints?: boolean;
      syncTooltips?: boolean;
    };
  }>('/api/me/preferences', { preHandler: guards.requireAuth }, preferencesHandler);

  app.patch<{
    Body: {
      theme?: ThemeMode;
      language?: LanguageCode;
      gridColumns?: GridColumns;
      sidebarCollapsed?: boolean;
      sidebarWidth?: number | null;
      showPeaks?: boolean;
      showInterpolatedPoints?: boolean;
      syncTooltips?: boolean;
    };
  }>('/api/auth/preferences', { preHandler: guards.requireAuth }, preferencesHandler);

  app.post<{ Body: { currentPassword?: string; newPassword?: string; confirmPassword?: string } }>(
    '/api/me/password',
    { preHandler: [guards.requireAuth, guards.blockInDemoMode] },
    async (request, reply) => {
      const u = request.authUser!;
      if (!u.canChangePassword) {
        return reply.code(403).send({ error: 'Password change is locked by an administrator' });
      }
      const currentPassword = request.body?.currentPassword ?? '';
      const newPassword = request.body?.newPassword ?? '';
      const confirmPassword = request.body?.confirmPassword;

      if (!currentPassword) {
        return reply.code(400).send({ error: 'Current password is required' });
      }
      if (newPassword.length > 256) {
        return reply.code(400).send({ error: 'Password cannot exceed 256 characters' });
      }
      if (!newPassword) {
        return reply.code(400).send({ error: 'New password is required' });
      }
      if (!isAsciiPrintablePassword(newPassword)) {
        return reply.code(400).send({
          error: 'Password must contain only printable ASCII (Latin) characters',
        });
      }
      if (!u.isRoot && !validatePasswordPolicy(newPassword).valid) {
        return reply.code(400).send({
          error:
            'Password must be at least 8 characters, contain only Latin/ASCII characters, at least 1 uppercase Latin letter, and at least 1 digit',
        });
      }
      if (confirmPassword !== undefined && confirmPassword !== newPassword) {
        return reply.code(400).send({ error: 'Passwords do not match' });
      }

      const row = findUserById(db, u.id);
      if (!row || !(await verifyPassword(row.password_hash, currentPassword))) {
        return reply.code(401).send({ error: 'Current password is incorrect' });
      }

      const newHash = await hashPassword(newPassword);
      const now = Math.floor(Date.now() / 1000);
      const nextTokenVersion = row.token_version + 1;

      db.prepare(
        'UPDATE users SET password_hash = ?, token_version = ?, updated_at = ? WHERE id = ?',
      ).run(newHash, nextTokenVersion, now, u.id);

      const tokenTtlSec = resolveTokenTtlSec(config.demoMode);
      const newToken = signAuthToken(
        { userId: u.id, tokenVersion: nextTokenVersion },
        config.jwtSecret,
        tokenTtlSec,
      );
      setAuthCookie(reply, newToken, resolveCookieSecure(request, config.cookieSecure), tokenTtlSec);

      return reply.code(200).send({ ok: true });
    },
  );

  app.patch<{ Body: { fullName?: unknown } }>(
    '/api/me/profile',
    { preHandler: [guards.requireAuth, guards.blockInDemoMode] },
    async (request, reply) => {
      const u = request.authUser!;
      if (u.fullNameLocked) {
        return reply.code(403).send({ error: 'Full name editing is locked by an administrator' });
      }
      if (typeof request.body?.fullName !== 'string') {
        return reply.code(400).send({ error: 'fullName must be a string' });
      }
      const fullName = sanitizeControlChars(request.body.fullName).trim();
      if (fullName.length > 120) {
        return reply.code(400).send({ error: 'Full name cannot exceed 120 characters' });
      }

      const now = Math.floor(Date.now() / 1000);
      db.prepare('UPDATE users SET full_name = ?, updated_at = ? WHERE id = ?').run(
        fullName,
        now,
        u.id,
      );

      const updated = findUserById(db, u.id);
      return reply.code(200).send({
        user: updated ? { ...mapUserDto(updated, now), isRoot: u.isRoot } : null,
      });
    },
  );
}
