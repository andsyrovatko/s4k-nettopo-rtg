import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Check, KeyRound, Lock, Pencil, Shield, ShieldCheck, ShieldOff, Star, StarOff, Trash2, Unlock, UserCheck, UserCog, UserX, X } from 'lucide-react';
import {
  canEditUserFullName,
  canToggleFullNameLock,
  canToggleStartChartsLock,
  compareUsersByHierarchy,
  validatePasswordPolicy,
  type UserDto,
  type UserRole,
} from '@nettopo-rtg/shared';
import { adminApi } from '../api/client';
import { useAuth } from '../context/AuthContext';
import { useBranding } from '../context/BrandingContext';
import { useI18n } from '../i18n/I18nContext';
import { formatDateTimeLocal } from '../utils/format';
import { PasswordInput } from '../components/Common/PasswordInput';
import { PasswordChecklist } from '../components/Common/PasswordChecklist';

export function AdminUsersPage() {
  const { user: currentUser, refreshMe } = useAuth();
  const { demoMode } = useBranding();
  const isDemoMode = Boolean(demoMode);
  const { t } = useI18n();
  const [users, setUsers] = useState<UserDto[]>([]);
  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [role, setRole] = useState<UserRole>('operator');
  const [error, setError] = useState<string | null>(null);

  const [resetUser, setResetUser] = useState<UserDto | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirm, setResetConfirm] = useState('');

  const [editingFullNameUserId, setEditingFullNameUserId] = useState<number | null>(null);
  const [editingFullNameDraft, setEditingFullNameDraft] = useState('');

  const loadUsers = useCallback(async () => {
    const res = await adminApi.listUsers();
    setUsers([...res.users].sort(compareUsersByHierarchy));
  }, []);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const isActorRoot = Boolean(currentUser?.isRoot);
  const createPolicy = validatePasswordPolicy(password);
  const canCreate =
    !isDemoMode &&
    username.trim().length >= 2 &&
    (isActorRoot ? password.length > 0 : createPolicy.valid) &&
    password === confirmPassword;

  const resetPolicy = validatePasswordPolicy(resetPassword);
  const canReset =
    !isDemoMode &&
    (isActorRoot ? resetPassword.length > 0 : resetPolicy.valid) &&
    resetPassword === resetConfirm;

  const canManagePasswordPolicyFor = (target: UserDto): boolean => {
    if (target.isProtected) return false;
    if (isActorRoot) return true;
    if (currentUser?.role === 'superadmin') {
      return target.role === 'admin' || target.role === 'operator';
    }
    if (currentUser?.role === 'admin') {
      return target.role === 'operator';
    }
    return false;
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (!canCreate || isDemoMode) return;
    setError(null);
    try {
      await adminApi.createUser({
        username: username.trim(),
        password,
        role,
        fullName: fullName.trim(),
      });
      setUsername('');
      setFullName('');
      setPassword('');
      setConfirmPassword('');
      setRole('operator');
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleStartEditFullName = (target: UserDto) => {
    setError(null);
    setEditingFullNameUserId(target.id);
    setEditingFullNameDraft(target.fullName ?? '');
  };

  const handleSaveFullName = async (target: UserDto) => {
    setError(null);
    try {
      await adminApi.updateUser(target.id, { fullName: editingFullNameDraft.trim() });
      setEditingFullNameUserId(null);
      setEditingFullNameDraft('');
      await loadUsers();
      if (target.id === currentUser?.id) {
        await refreshMe();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleResetSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!resetUser || !canReset) return;
    setError(null);
    try {
      await adminApi.updateUser(resetUser.id, { password: resetPassword });
      setResetUser(null);
      setResetPassword('');
      setResetConfirm('');
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleRoleChange = async (target: UserDto, nextRole: UserRole) => {
    setError(null);
    try {
      await adminApi.updateUser(target.id, { role: nextRole });
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleToggleActive = async (target: UserDto) => {
    setError(null);
    try {
      await adminApi.updateUser(target.id, { isActive: !target.isActive });
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleTogglePasswordLock = async (target: UserDto) => {
    setError(null);
    try {
      await adminApi.setPasswordPolicy(target.id, !target.canChangePassword);
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleToggleStartChartsLock = async (target: UserDto) => {
    setError(null);
    try {
      await adminApi.setStartChartsLock(target.id, !target.startChartsLocked);
      await loadUsers();
      if (target.id === currentUser?.id) {
        await refreshMe();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleToggleFullNameLock = async (target: UserDto) => {
    setError(null);
    try {
      await adminApi.setFullNameLock(target.id, !target.fullNameLocked);
      await loadUsers();
      if (target.id === currentUser?.id) {
        await refreshMe();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleToggleLockoutExempt = async (target: UserDto) => {
    setError(null);
    try {
      await adminApi.setLockoutExempt(target.id, !target.lockoutExempt);
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleUnblockUser = async (target: UserDto) => {
    setError(null);
    try {
      await adminApi.unblockUser(target.id);
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  const handleDelete = async (target: UserDto) => {
    if (!window.confirm(t('adminUsers.confirmDelete', { username: target.username }))) {
      return;
    }
    setError(null);
    try {
      await adminApi.deleteUser(target.id);
      await loadUsers();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.error'));
    }
  };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <h1 className="text-xl font-semibold text-slate-900 dark:text-slate-100">
        {t('adminUsers.title')}
      </h1>

      {isDemoMode && (
        <div className="rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          {t('demo.usersDisabledNotice')}
        </div>
      )}

      {error && (
        <div className="rounded-md bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-900 px-3 py-2 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 space-y-3">
        <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
          {t('adminUsers.createUser')}
        </h2>
        <form onSubmit={(e) => void handleCreate(e)}>
          <fieldset
            disabled={isDemoMode}
            title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
            className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end disabled:opacity-65"
          >
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('adminUsers.username')}</label>
            <input
              type="text"
              required
              minLength={2}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('adminUsers.fullName')}</label>
            <input
              type="text"
              maxLength={120}
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder={t('adminUsers.fullNamePlaceholder')}
              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('adminUsers.password')}</label>
            <PasswordInput
              required
              disabled={isDemoMode}
              value={password}
              onChange={setPassword}
              className="text-xs py-1.5"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">
              {t('adminUsers.confirmPassword')}
            </label>
            <PasswordInput
              required
              disabled={isDemoMode}
              value={confirmPassword}
              onChange={setConfirmPassword}
              className="text-xs py-1.5"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('adminUsers.role')}</label>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as UserRole)}
              className="w-full rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs"
            >
              <option value="operator">{t('roles.operator')}</option>
              <option value="admin">{t('roles.admin')}</option>
              {currentUser?.role === 'superadmin' && (
                <option value="superadmin">{t('roles.superadmin')}</option>
              )}
            </select>
          </div>
          <button
            type="submit"
            disabled={!canCreate}
            title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
            className="rounded bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white px-4 py-1.5 text-xs font-medium"
          >
            {t('adminUsers.create')}
          </button>
          </fieldset>
        </form>

        {!isActorRoot && (password.length > 0 || confirmPassword.length > 0) && (
          <PasswordChecklist password={password} confirmPassword={confirmPassword} />
        )}
      </section>

      {resetUser && (
        <section className="rounded-lg border border-blue-200 dark:border-blue-900 bg-blue-50/40 dark:bg-blue-950/20 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              {t('adminUsers.resetPassword')}: {resetUser.username}
            </h2>
            <button
              type="button"
              onClick={() => setResetUser(null)}
              className="text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
            >
              {t('host.cancel')}
            </button>
          </div>

          <form onSubmit={(e) => void handleResetSubmit(e)} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div>
              <label className="block text-xs text-slate-500 mb-1">{t('settings.newPassword')}</label>
              <PasswordInput required value={resetPassword} onChange={setResetPassword} className="text-xs" />
            </div>
            <div>
              <label className="block text-xs text-slate-500 mb-1">{t('settings.confirmPassword')}</label>
              <PasswordInput required value={resetConfirm} onChange={setResetConfirm} className="text-xs" />
            </div>
            <button
              type="submit"
              disabled={!canReset}
              className="rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white px-4 py-1.5 text-xs font-medium"
            >
              {t('host.save')}
            </button>
          </form>

          {!isActorRoot && (resetPassword.length > 0 || resetConfirm.length > 0) && (
            <PasswordChecklist password={resetPassword} confirmPassword={resetConfirm} />
          )}
        </section>
      )}

      <section className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-slate-800/50 text-slate-500 dark:text-slate-400">
            <tr className="text-left">
              <th className="py-2.5 px-4">{t('adminUsers.username')}</th>
              <th className="py-2.5 px-4">{t('adminUsers.fullName')}</th>
              <th className="py-2.5 px-4">{t('adminUsers.role')}</th>
              <th className="py-2.5 px-4">{t('adminUsers.status')}</th>
              <th className="py-2.5 px-4">{t('adminUsers.lastLogin')}</th>
              <th className="py-2.5 px-4 text-right">{t('adminUsers.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {users.map((u) => {
              const isRoot = Boolean(u.isProtected);
              const adminBlocked = currentUser?.role === 'admin' && u.role === 'superadmin';
              const lockRow = isDemoMode || isRoot || adminBlocked;
              const canEditName = !isDemoMode && (currentUser ? canEditUserFullName(currentUser, u) : false);
              const isEditingName = editingFullNameUserId === u.id;

              return (
                <tr key={u.id}>
                  <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100">
                    <div className="flex items-center gap-1.5">
                      <span>{u.username}</span>
                      {isRoot && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 px-1.5 py-0.5 text-[10px]">
                          <ShieldCheck className="w-3 h-3" />
                          {t('adminUsers.protectedBadge')}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300">
                    {isEditingName ? (
                      <div className="flex items-center gap-1">
                        <input
                          type="text"
                          maxLength={120}
                          autoFocus
                          value={editingFullNameDraft}
                          onChange={(e) => setEditingFullNameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void handleSaveFullName(u);
                            } else if (e.key === 'Escape') {
                              setEditingFullNameUserId(null);
                              setEditingFullNameDraft('');
                            }
                          }}
                          className="w-40 rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs"
                        />
                        <button
                          type="button"
                          onClick={() => void handleSaveFullName(u)}
                          title={t('host.save')}
                          className="p-1 rounded bg-emerald-600 text-white hover:bg-emerald-700"
                        >
                          <Check className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingFullNameUserId(null);
                            setEditingFullNameDraft('');
                          }}
                          title={t('host.cancel')}
                          className="p-1 rounded border border-slate-300 dark:border-slate-700 text-slate-500 hover:text-slate-700 dark:hover:text-slate-200"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <span className={u.fullName ? '' : 'text-slate-400 dark:text-slate-500'}>
                          {u.fullName || '—'}
                        </span>
                        {canEditName && (
                          <button
                            type="button"
                            onClick={() => handleStartEditFullName(u)}
                            title={t('adminUsers.editFullName')}
                            className="p-0.5 rounded text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-4">
                    <select
                      value={u.role}
                      disabled={lockRow}
                      title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                      onChange={(e) => void handleRoleChange(u, e.target.value as UserRole)}
                      className="rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      <option value="operator">{t('roles.operator')}</option>
                      <option value="admin">{t('roles.admin')}</option>
                      {(currentUser?.role === 'superadmin' || u.role === 'superadmin') && (
                        <option value="superadmin">{t('roles.superadmin')}</option>
                      )}
                    </select>
                  </td>
                  <td className="py-2.5 px-4">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        disabled={lockRow}
                        title={isDemoMode ? t('demo.actionDisabledTooltip') : undefined}
                        onClick={() => void handleToggleActive(u)}
                        className={`rounded px-2 py-0.5 text-[11px] font-medium disabled:opacity-60 disabled:cursor-not-allowed ${
                          u.isActive
                            ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                            : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        {u.isActive ? t('adminUsers.active') : t('adminUsers.inactive')}
                      </button>
                      {u.isLocked && (
                        <span className="rounded bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 px-2 py-0.5 text-[11px] font-medium">
                          {t('adminUsers.lockedBadge')}
                        </span>
                      )}
                      {u.lockoutExempt && !isRoot && (
                        <span className="rounded bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 px-1.5 py-0.5 text-[10px] font-medium">
                          {t('adminUsers.exemptBadge')}
                        </span>
                      )}
                      {u.startChartsLocked && !isRoot && (
                        <span className="rounded bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 px-1.5 py-0.5 text-[10px] font-medium">
                          {t('adminUsers.startChartsLockedBadge')}
                        </span>
                      )}
                      {u.fullNameLocked && !isRoot && (
                        <span className="rounded bg-violet-100 dark:bg-violet-950/60 text-violet-700 dark:text-violet-300 px-1.5 py-0.5 text-[10px] font-medium">
                          {t('adminUsers.fullNameLockedBadge')}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-2.5 px-4 font-mono text-slate-500">
                    {u.lastLoginAt ? formatDateTimeLocal(u.lastLoginAt) : t('common.never')}
                  </td>
                  <td className="py-2.5 px-4 text-right space-x-1 whitespace-nowrap">
                    {canManagePasswordPolicyFor(u) && u.isLocked && (
                      <button
                        type="button"
                        disabled={isDemoMode}
                        onClick={() => void handleUnblockUser(u)}
                        title={isDemoMode ? t('demo.actionDisabledTooltip') : t('adminUsers.unblockUser')}
                        className="p-1 rounded text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <UserCheck className="w-4 h-4" />
                      </button>
                    )}
                    {canManagePasswordPolicyFor(u) && (
                      <button
                        type="button"
                        disabled={isDemoMode}
                        onClick={() => void handleToggleLockoutExempt(u)}
                        title={
                          isDemoMode
                            ? t('demo.actionDisabledTooltip')
                            : u.lockoutExempt
                              ? t('adminUsers.enableLockoutProtection')
                              : t('adminUsers.disableLockoutProtection')
                        }
                        className={`p-1 rounded disabled:opacity-40 disabled:cursor-not-allowed ${
                          u.lockoutExempt
                            ? 'text-amber-600 dark:text-amber-400 hover:text-emerald-600 dark:hover:text-emerald-400'
                            : 'text-slate-400 hover:text-amber-600 dark:hover:text-amber-400'
                        }`}
                      >
                        {u.lockoutExempt ? (
                          <ShieldOff className="w-4 h-4" />
                        ) : (
                          <Shield className="w-4 h-4" />
                        )}
                      </button>
                    )}
                    {canManagePasswordPolicyFor(u) && (
                      <button
                        type="button"
                        disabled={isDemoMode}
                        onClick={() => void handleTogglePasswordLock(u)}
                        title={
                          isDemoMode
                            ? t('demo.actionDisabledTooltip')
                            : u.canChangePassword
                              ? t('adminUsers.lockPasswordChange')
                              : t('adminUsers.unlockPasswordChange')
                        }
                        className={`p-1 rounded disabled:opacity-40 disabled:cursor-not-allowed ${
                          u.canChangePassword
                            ? 'text-slate-400 hover:text-amber-600 dark:hover:text-amber-400'
                            : 'text-amber-600 dark:text-amber-400 hover:text-emerald-600 dark:hover:text-emerald-400'
                        }`}
                      >
                        {u.canChangePassword ? (
                          <Unlock className="w-4 h-4" />
                        ) : (
                          <Lock className="w-4 h-4" />
                        )}
                      </button>
                    )}
                    {currentUser && canToggleStartChartsLock(currentUser, u) && (
                      <button
                        type="button"
                        disabled={isDemoMode}
                        onClick={() => void handleToggleStartChartsLock(u)}
                        title={
                          isDemoMode
                            ? t('demo.actionDisabledTooltip')
                            : u.startChartsLocked
                              ? t('adminUsers.unlockStartCharts')
                              : t('adminUsers.lockStartCharts')
                        }
                        className={`p-1 rounded disabled:opacity-40 disabled:cursor-not-allowed ${
                          u.startChartsLocked
                            ? 'text-indigo-600 dark:text-indigo-400 hover:text-emerald-600 dark:hover:text-emerald-400'
                            : 'text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-400'
                        }`}
                      >
                        {u.startChartsLocked ? (
                          <StarOff className="w-4 h-4" />
                        ) : (
                          <Star className="w-4 h-4" />
                        )}
                      </button>
                    )}
                    {currentUser && canToggleFullNameLock(currentUser, u) && (
                      <button
                        type="button"
                        disabled={isDemoMode}
                        onClick={() => void handleToggleFullNameLock(u)}
                        title={
                          isDemoMode
                            ? t('demo.actionDisabledTooltip')
                            : u.fullNameLocked
                              ? t('adminUsers.unlockFullName')
                              : t('adminUsers.lockFullName')
                        }
                        className={`p-1 rounded disabled:opacity-40 disabled:cursor-not-allowed ${
                          u.fullNameLocked
                            ? 'text-violet-600 dark:text-violet-400 hover:text-emerald-600 dark:hover:text-emerald-400'
                            : 'text-slate-400 hover:text-violet-600 dark:hover:text-violet-400'
                        }`}
                      >
                        {u.fullNameLocked ? (
                          <UserX className="w-4 h-4" />
                        ) : (
                          <UserCog className="w-4 h-4" />
                        )}
                      </button>
                    )}
                    {!adminBlocked && (
                      <button
                        type="button"
                        disabled={isDemoMode}
                        onClick={() => {
                          setResetUser(u);
                          setResetPassword('');
                          setResetConfirm('');
                        }}
                        title={isDemoMode ? t('demo.actionDisabledTooltip') : t('adminUsers.resetPassword')}
                        className="p-1 rounded text-slate-400 hover:text-blue-600 dark:hover:text-blue-400 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <KeyRound className="w-4 h-4" />
                      </button>
                    )}
                    {!isRoot && !adminBlocked && u.id !== currentUser?.id && (
                      <button
                        type="button"
                        disabled={isDemoMode}
                        onClick={() => void handleDelete(u)}
                        title={isDemoMode ? t('demo.actionDisabledTooltip') : t('adminUsers.delete')}
                        className="p-1 rounded text-slate-400 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-40 disabled:cursor-not-allowed"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}
