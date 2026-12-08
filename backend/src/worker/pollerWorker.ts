import { parentPort, workerData } from 'node:worker_threads';
import type { RuntimeTuningSettingsDto } from '@nettopo-rtg/shared';
import { closeDb, openDatabase } from '../db/connection.js';
import { PollerScheduler } from './scheduler.js';
import type { MainToWorkerMessage, WorkerToMainMessage } from './ipc.js';

interface WorkerInitData {
  dbPath: string;
  hostsDir: string;
  snmpConcurrency: number;
  demoMode?: boolean;
  runtimeTuning?: Partial<RuntimeTuningSettingsDto>;
}

if (!parentPort) {
  throw new Error('pollerWorker must be started inside a Worker thread.');
}

const port = parentPort;
const initData = workerData as WorkerInitData;
const db = openDatabase(initData.dbPath, initData.runtimeTuning?.sqliteCacheSizeMb ?? 64);

function post(message: WorkerToMainMessage): void {
  port.postMessage(message);
}

const scheduler = new PollerScheduler(
  db,
  {
    hostsDir: initData.hostsDir,
    snmpConcurrency: initData.snmpConcurrency,
    demoMode: Boolean(initData.demoMode),
    runtimeTuning: initData.runtimeTuning,
  },
  (telemetry) => {
    post({ type: 'telemetry', telemetry });
  },
);

port.on('message', (msg: MainToWorkerMessage) => {
  void handleMessage(msg);
});

async function handleMessage(msg: MainToWorkerMessage): Promise<void> {
  switch (msg.type) {
    case 'sync-hosts': {
      try {
        const result = await scheduler.triggerSyncHosts();
        if (msg.requestId) {
          post({ type: 'task-result', requestId: msg.requestId, ok: true, result });
        }
      } catch (err) {
        if (msg.requestId) {
          post({
            type: 'task-result',
            requestId: msg.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      break;
    }
    case 'discover-host': {
      try {
        const result = await scheduler.triggerDiscoverHost(msg.hostId);
        if (msg.requestId) {
          post({ type: 'task-result', requestId: msg.requestId, ok: true, result });
        }
      } catch (err) {
        if (msg.requestId) {
          post({
            type: 'task-result',
            requestId: msg.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      break;
    }
    case 'discover-all': {
      try {
        const result = await scheduler.triggerDiscoverAll();
        if (msg.requestId) {
          post({ type: 'task-result', requestId: msg.requestId, ok: true, result });
        }
      } catch (err) {
        if (msg.requestId) {
          post({
            type: 'task-result',
            requestId: msg.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      break;
    }
    case 'reload-runtime-tuning': {
      try {
        const result = scheduler.reloadRuntimeTuning();
        if (msg.requestId) {
          post({ type: 'task-result', requestId: msg.requestId, ok: true, result });
        }
      } catch (err) {
        if (msg.requestId) {
          post({
            type: 'task-result',
            requestId: msg.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      break;
    }
    case 'get-buffered-metrics': {
      try {
        const result = scheduler.getBufferedMetricsSnapshot(
          msg.interfaceIds,
          msg.fromTs,
          msg.toTs,
        );
        post({ type: 'task-result', requestId: msg.requestId, ok: true, result });
      } catch (err) {
        post({
          type: 'task-result',
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      break;
    }
    case 'flush-buffer': {
      try {
        const result = scheduler.flushAllBufferedWrites();
        if (msg.requestId) {
          post({ type: 'task-result', requestId: msg.requestId, ok: true, result });
        }
      } catch (err) {
        if (msg.requestId) {
          post({
            type: 'task-result',
            requestId: msg.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      break;
    }
    case 'get-telemetry': {
      post({
        type: 'task-result',
        requestId: msg.requestId,
        ok: true,
        result: scheduler.getTelemetry(),
      });
      break;
    }
    case 'shutdown': {
      await scheduler.stop();
      closeDb(db);
      process.exit(0);
    }
  }
}

scheduler
  .start()
  .then(() => {
    post({ type: 'ready' });
  })
  .catch((err: unknown) => {
    console.error('[pollerWorker] Failed to start scheduler:', err);
    closeDb(db);
    process.exit(1);
  });
