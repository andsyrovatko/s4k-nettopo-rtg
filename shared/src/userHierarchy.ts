import type { UserRole } from './types.js';

export interface RankedUserLike {
  id?: number;
  username: string;
  role: UserRole;
  isRoot?: boolean;
  isProtected?: boolean;
}

export function getUserRoleRank(
  user: Pick<RankedUserLike, 'role' | 'isRoot' | 'isProtected'>,
): number {
  if (user.isRoot || user.isProtected) {
    return 4;
  }
  if (user.role === 'superadmin') {
    return 3;
  }
  if (user.role === 'admin') {
    return 2;
  }
  return 1;
}

export function compareUsersByHierarchy(a: RankedUserLike, b: RankedUserLike): number {
  const rankDiff = getUserRoleRank(b) - getUserRoleRank(a);
  if (rankDiff !== 0) {
    return rankDiff;
  }
  const ci = a.username.localeCompare(b.username, undefined, { sensitivity: 'base' });
  if (ci !== 0) {
    return ci;
  }
  return a.username.localeCompare(b.username);
}

export function canEditUserFullName(
  actor: { id: number; role: UserRole; isRoot?: boolean; isProtected?: boolean },
  target: {
    id: number;
    role: UserRole;
    isRoot?: boolean;
    isProtected?: boolean;
    fullNameLocked?: boolean;
  },
): boolean {
  if (actor.id === target.id) {
    return !target.fullNameLocked;
  }
  return getUserRoleRank(actor) > getUserRoleRank(target);
}

export function canToggleFullNameLock(
  actor: { id: number; role: UserRole; isRoot?: boolean; isProtected?: boolean },
  target: { id: number; role: UserRole; isRoot?: boolean; isProtected?: boolean },
): boolean {
  if (actor.id === target.id || target.isRoot || target.isProtected) {
    return false;
  }
  return getUserRoleRank(actor) > getUserRoleRank(target);
}

export function canManageStartCharts(
  actor: { id: number; role: UserRole; isRoot?: boolean; isProtected?: boolean },
  target: { id: number; role: UserRole; isRoot?: boolean; isProtected?: boolean },
): boolean {
  if (actor.id === target.id) {
    return true;
  }
  return getUserRoleRank(actor) > getUserRoleRank(target);
}

export function canToggleStartChartsLock(
  actor: { id: number; role: UserRole; isRoot?: boolean; isProtected?: boolean },
  target: { id: number; role: UserRole; isRoot?: boolean; isProtected?: boolean },
): boolean {
  if (actor.id === target.id || target.isRoot || target.isProtected) {
    return false;
  }
  return getUserRoleRank(actor) > getUserRoleRank(target);
}
