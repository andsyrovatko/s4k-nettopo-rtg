import { loadConfig } from './config.js';
import {
  applyStoredSqliteCacheSize,
  closeDb,
  createLiveDbProxy,
  openDatabase,
} from './db/connection.js';
import { runMigrations } from './db/migrate.js';
import { BackupService } from './db/backupService.js';
import { seedInitialSuperadmin } from './auth/seed.js';
import { seedDemoDataIfEmpty } from './demo/demoData.js';
import { PollerBridge, type BridgeLogger } from './worker/bridge.js';
import { buildApp } from './app.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDatabase(config.dbPath, config.runtimeTuning.sqliteCacheSizeMb);

  const migrationResult = runMigrations(db);
  applyStoredSqliteCacheSize(db, config.runtimeTuning.sqliteCacheSizeMb);
  const seedResult = await seedInitialSuperadmin(db, config);
  const demoSeedResult = config.demoMode
    ? await seedDemoDataIfEmpty(db, config)
    : { seeded: false, hostsCount: 0, interfacesCount: 0 };

  const bridgeLogger: BridgeLogger = {
    info: (obj: unknown, msg?: string) => console.log(JSON.stringify({ level: 30, obj, msg })),
    warn: (obj: unknown, msg?: string) => console.warn(JSON.stringify({ level: 40, obj, msg })),
    error: (obj: unknown, msg?: string) => console.error(JSON.stringify({ level: 50, obj, msg })),
  };

  const pollerBridge = new PollerBridge(config, bridgeLogger);
  const liveDb = createLiveDbProxy(db);
  const backupService = new BackupService(liveDb, config, pollerBridge);
  backupService.rescheduleBackupTimer();

  const app = await buildApp(db, config, {
    logger: true,
    serveStatic: true,
    pollerBridge,
    backupService,
  });

  app.log.info(
    {
      dbPath: config.dbPath,
      demoMode: config.demoMode,
      demoSeeded: demoSeedResult.seeded,
      migrationsApplied: migrationResult.applied,
      totalMigrations: migrationResult.total,
      superadminSeeded: seedResult.seeded,
    },
    'Database initialized',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    app.log.info({ signal }, 'Shutting down server');
    try {
      backupService.stopBackupTimer();
      await pollerBridge.shutdown();
      await app.close();
    } finally {
      closeDb();
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  await app.listen({ host: '0.0.0.0', port: config.port });
}

main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  closeDb();
  process.exit(1);
});
