export interface WorkerTelemetry {
  startedAt: number;
  lastHeartbeatAt: number;
  lastPingDurationMs: number | null;
  lastSnmpDurationMs: number | null;
  lastSyncAt: number | null;
  lastRollup5mAt: number | null;
  lastRollupHourlyAt: number | null;
  anomaliesDetected: number;
  snmpSuccessRate1h: number | null;
  snmpFailedPolls1h: number;
}

export type MainToWorkerMessage =
  | { type: 'sync-hosts'; requestId?: string }
  | { type: 'discover-host'; hostId: number; requestId?: string }
  | { type: 'discover-all'; requestId?: string }
  | { type: 'get-telemetry'; requestId: string }
  | { type: 'shutdown' };

export type WorkerToMainMessage =
  | { type: 'ready' }
  | { type: 'telemetry'; telemetry: WorkerTelemetry }
  | { type: 'task-result'; requestId: string; ok: boolean; result?: unknown; error?: string };
