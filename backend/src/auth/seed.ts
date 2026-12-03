import type { AppConfig } from '../config.js';
import type { SqliteDatabase } from '../db/connection.js';
import { hashPassword } from './password.js';

export interface SeedResult {
  seeded: boolean;
  username?: string;
}

export async function seedInitialSuperadmin(db: SqliteDatabase, config: AppConfig): Promise<SeedResult> {
  if (config.demoMode) {
    const passwordHash = await hashPassword(config.adminPassword);
    const now = Math.floor(Date.now() / 1000);
    const existingSuper = db
      .prepare('SELECT id FROM users WHERE LOWER(username) = ?')
      .get('superadmin') as { id: number } | undefined;

    if (existingSuper) {
      db.prepare(
        `UPDATE users
         SET username = 'superadmin',
             full_name = 'Demo SuperAdmin',
             password_hash = ?,
             role = 'superadmin',
             can_change_password = 0,
             start_charts_locked = 0,
             full_name_locked = 1,
             is_active = 1,
             failed_login_attempts = 0,
             last_failed_login_at = NULL,
             locked_until = NULL,
             updated_at = ?
         WHERE id = ?`,
      ).run(passwordHash, now, existingSuper.id);
      return { seeded: false, username: 'superadmin' };
    }

    db.prepare(
      `INSERT INTO users (
        username, full_name, password_hash, role, theme, language,
        can_change_password, start_charts_locked, full_name_locked,
        token_version, is_active, created_at, updated_at
      ) VALUES ('superadmin', 'Demo SuperAdmin', ?, 'superadmin', 'system', ?, 0, 0, 1, 1, 1, ?, ?)`,
    ).run(passwordHash, config.defaultLanguage, now, now);

    return { seeded: true, username: 'superadmin' };
  }

  const row = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number };
  if (row.count > 0) {
    return { seeded: false };
  }

  if (!config.adminUser || !config.adminPassword) {
    throw new Error(
      'Database has no users and ADMIN_USER / ADMIN_PASSWORD environment variables are not set.',
    );
  }

  const passwordHash = await hashPassword(config.adminPassword);
  const now = Math.floor(Date.now() / 1000);

  db.prepare(
    `INSERT INTO users (username, password_hash, role, theme, language, token_version, is_active, created_at, updated_at)
     VALUES (?, ?, 'superadmin', 'system', ?, 1, 1, ?, ?)`,
  ).run(config.adminUser, passwordHash, config.defaultLanguage, now, now);

  return { seeded: true, username: config.adminUser };
}
