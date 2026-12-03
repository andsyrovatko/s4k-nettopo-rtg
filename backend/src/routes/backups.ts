import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance } from 'fastify';
import type { BackupConfigDto, BackupsListResponseDto } from '@nettopo-rtg/shared';
import type { AppConfig } from '../config.js';
import type { AuthGuards } from '../auth/rbac.js';
import {
  BackupConflictError,
  BackupNotFoundError,
  BackupService,
  BackupValidationError,
} from '../db/backupService.js';

const ALLOWED_UPLOAD_EXTS = new Set(['.sqlite', '.db']);

function mapBackupErrorStatus(err: unknown): number {
  if (err instanceof BackupValidationError) return 400;
  if (err instanceof BackupNotFoundError) return 404;
  if (err instanceof BackupConflictError) return 409;
  return 500;
}

export function registerBackupRoutes(
  app: FastifyInstance,
  config: AppConfig,
  guards: AuthGuards,
  backupService: BackupService,
): void {
  const superadminOnly = guards.requireRole('superadmin');

  app.get('/api/admin/backups', { preHandler: superadminOnly }, async (_request, reply) => {
    const body: BackupsListResponseDto = {
      config: backupService.getEffectiveConfig(),
      backups: config.demoMode ? [] : backupService.listBackups(),
      demoMode: config.demoMode,
      maxUploadMb: config.backup.maxUploadMb,
    };
    return reply.code(200).send(body);
  });

  app.put<{ Body: Partial<BackupConfigDto> }>(
    '/api/admin/backups/config',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      try {
        const saved = backupService.saveConfig(request.body ?? {}, request.authUser?.username);
        return reply.code(200).send({ config: saved });
      } catch (err) {
        return reply.code(mapBackupErrorStatus(err)).send({
          error: err instanceof Error ? err.message : 'Invalid backup configuration',
        });
      }
    },
  );

  app.post(
    '/api/admin/backups/now',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      try {
        const backup = await backupService.createBackup('nettopo-rtg', request.authUser?.username);
        return reply.code(201).send(backup);
      } catch (err) {
        return reply.code(mapBackupErrorStatus(err)).send({
          error: err instanceof Error ? err.message : 'Failed to create backup',
        });
      }
    },
  );

  app.get<{ Params: { filename: string } }>(
    '/api/admin/backups/:filename',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      let targetPath: string;
      try {
        targetPath = backupService.resolveSafeBackupPath(decodeURIComponent(request.params.filename));
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid backup filename',
        });
      }

      if (!fs.existsSync(targetPath)) {
        return reply.code(404).send({ error: 'Backup file not found' });
      }

      const filename = path.basename(targetPath);
      const stat = fs.statSync(targetPath);
      backupService.recordDownloadEvent(filename, request.authUser?.username);

      reply.header('Content-Type', 'application/x-sqlite3');
      reply.header('Content-Length', String(stat.size));
      reply.header('Content-Disposition', `attachment; filename="${filename}"`);
      return reply.send(fs.createReadStream(targetPath));
    },
  );

  app.delete<{ Params: { filename: string } }>(
    '/api/admin/backups/:filename',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      try {
        const filename = decodeURIComponent(request.params.filename);
        backupService.deleteBackup(filename, request.authUser?.username);
        return reply.code(200).send({ ok: true });
      } catch (err) {
        return reply.code(mapBackupErrorStatus(err)).send({
          error: err instanceof Error ? err.message : 'Failed to delete backup',
        });
      }
    },
  );

  app.post(
    '/api/admin/backups/restore/upload',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      request.raw.socket?.setTimeout?.(0);

      const part = await request.file();
      if (!part) {
        return reply.code(400).send({ error: 'Backup file upload is required' });
      }

      const origName = path.basename(part.filename || 'upload.sqlite');
      const ext = path.extname(origName).toLowerCase();
      if (!ALLOWED_UPLOAD_EXTS.has(ext)) {
        part.file.resume();
        return reply.code(400).send({ error: 'Only .sqlite and .db files are allowed' });
      }

      backupService.ensureBackupDir();
      const tempUploadPath = path.join(
        backupService.getBackupDir(),
        `.upload_${crypto.randomUUID()}.sqlite.tmp`,
      );

      try {
        await pipeline(part.file, fs.createWriteStream(tempUploadPath, { mode: 0o600 }));
        if (part.file.truncated) {
          throw new BackupValidationError(
            `Uploaded file exceeds maximum allowed size (${config.backup.maxUploadMb} MB)`,
          );
        }

        const result = await backupService.restoreDatabaseFromFile(
          tempUploadPath,
          `upload:${origName}`,
          request.authUser?.username,
        );
        return reply.code(200).send({ ok: true, ...result });
      } catch (err) {
        const errCode = (err as { code?: string } | null)?.code;
        if (errCode === 'FST_REQ_FILE_TOO_LARGE') {
          return reply.code(400).send({
            error: `Uploaded file exceeds maximum allowed size (${config.backup.maxUploadMb} MB)`,
          });
        }
        return reply.code(mapBackupErrorStatus(err)).send({
          error: err instanceof Error ? err.message : 'Failed to restore database from upload',
        });
      } finally {
        try {
          if (fs.existsSync(tempUploadPath)) {
            fs.unlinkSync(tempUploadPath);
          }
        } catch {
          // ignore temp cleanup failure
        }
      }
    },
  );

  app.post<{ Params: { filename: string } }>(
    '/api/admin/backups/restore/:filename',
    { preHandler: [superadminOnly, guards.blockInDemoMode] },
    async (request, reply) => {
      request.raw.socket?.setTimeout?.(0);

      let targetPath: string;
      try {
        targetPath = backupService.resolveSafeBackupPath(decodeURIComponent(request.params.filename));
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid backup filename',
        });
      }

      if (!fs.existsSync(targetPath)) {
        return reply.code(404).send({ error: 'Backup file not found' });
      }

      try {
        const filename = path.basename(targetPath);
        const result = await backupService.restoreDatabaseFromFile(
          targetPath,
          filename,
          request.authUser?.username,
        );
        return reply.code(200).send({ ok: true, ...result });
      } catch (err) {
        return reply.code(mapBackupErrorStatus(err)).send({
          error: err instanceof Error ? err.message : 'Failed to restore database',
        });
      }
    },
  );
}
