import type { GridColumns, LanguageCode, ThemeMode, UserDto, UserRole } from '@nettopo-rtg/shared';
import type { SqliteDatabase } from '../connection.js';

export interface DbUserRow {
  id: number;
  username: string;
  full_name: string;
  password_hash: string;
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
  failed_login_attempts: number;
  last_failed_login_at: number | null;
  locked_until: number | null;
  lockout_exempt: number;
  token_version: number;
  is_active: number;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

export function mapUserDto(
  row: Omit<DbUserRow, 'password_hash' | 'token_version'>,
  nowSec: number = Math.floor(Date.now() / 1000),
): UserDto {
  const lockedUntil = row.locked_until ?? null;
  const lockoutExempt = row.lockout_exempt === 1;
  const isLocked = Boolean(!lockoutExempt && lockedUntil !== null && lockedUntil > nowSec);
  return {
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
    lockoutExempt,
    failedLoginAttempts: row.failed_login_attempts ?? 0,
    lockedUntil,
    isLocked,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastLoginAt: row.last_login_at,
  };
}

export function findUserByUsername(db: SqliteDatabase, username: string): DbUserRow | undefined {
  return db
    .prepare(
      `SELECT id, username, full_name, password_hash, role, theme, language, grid_columns, sidebar_collapsed,
              sidebar_width, show_peaks, show_interpolated_points, sync_tooltips, can_change_password, start_charts_locked, full_name_locked,
              failed_login_attempts, last_failed_login_at, locked_until, lockout_exempt,
              token_version, is_active, created_at, updated_at, last_login_at
       FROM users WHERE username = ?`,
    )
    .get(username) as DbUserRow | undefined;
}

export function findUserById(db: SqliteDatabase, id: number): DbUserRow | undefined {
  return db
    .prepare(
      `SELECT id, username, full_name, password_hash, role, theme, language, grid_columns, sidebar_collapsed,
              sidebar_width, show_peaks, show_interpolated_points, sync_tooltips, can_change_password, start_charts_locked, full_name_locked,
              failed_login_attempts, last_failed_login_at, locked_until, lockout_exempt,
              token_version, is_active, created_at, updated_at, last_login_at
       FROM users WHERE id = ?`,
    )
    .get(id) as DbUserRow | undefined;
}

export function listAllUsers(db: SqliteDatabase): UserDto[] {
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = db
    .prepare(
      `SELECT id, username, full_name, role, theme, language, grid_columns, sidebar_collapsed, sidebar_width, show_peaks,
              show_interpolated_points, sync_tooltips, can_change_password, start_charts_locked, full_name_locked, failed_login_attempts, last_failed_login_at,
              locked_until, lockout_exempt, is_active, created_at, updated_at, last_login_at
       FROM users ORDER BY id ASC`,
    )
    .all() as Array<Omit<DbUserRow, 'password_hash' | 'token_version'>>;
  return rows.map((row) => mapUserDto(row, nowSec));
}

export function countActiveSuperadmins(db: SqliteDatabase): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'superadmin' AND is_active = 1")
    .get() as { count: number };
  return row.count;
}
