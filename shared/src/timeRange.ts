const UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
  M: 2592000,
  y: 31536000,
};

const RELATIVE_REGEX = /^now(?:([+-])((?:\d+[smhdwMy])+))?(?:\/([smhdwMy]))?$/;
const TOKEN_REGEX = /(\d+)([smhdwMy])/g;

function floorToUtcUnit(epochSec: number, unit: string): number {
  const date = new Date(epochSec * 1000);
  switch (unit) {
    case 's':
      return epochSec;
    case 'm':
      return Math.floor(epochSec / 60) * 60;
    case 'h':
      return Math.floor(epochSec / 3600) * 3600;
    case 'd':
      return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / 1000);
    case 'w': {
      const day = date.getUTCDay();
      const diff = (day + 6) % 7; // Monday start
      return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - diff) / 1000);
    }
    case 'M':
      return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000);
    case 'y':
      return Math.floor(Date.UTC(date.getUTCFullYear(), 0, 1) / 1000);
    default:
      return epochSec;
  }
}

/**
 * Parses a Zabbix-style relative time expression (e.g. `now`, `now-7d`, `now-2h6m7s`, `now/d`, `now-1d/d`),
 * a Unix epoch timestamp in seconds (or milliseconds if >= 1e12), or an ISO-8601 date string
 * into UTC Unix epoch seconds. Returns `null` if the input cannot be parsed.
 */
export function parseTimeExpression(input: string, nowSec: number = Math.floor(Date.now() / 1000)): number | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) {
      return null;
    }
    return num >= 1_000_000_000_000 ? Math.floor(num / 1000) : Math.floor(num);
  }

  const relMatch = RELATIVE_REGEX.exec(trimmed);
  if (relMatch) {
    const sign = relMatch[1];
    const compoundExpr = relMatch[2];
    const roundUnit = relMatch[3];

    let ts = nowSec;
    if (sign && compoundExpr) {
      let totalDelta = 0;
      TOKEN_REGEX.lastIndex = 0;
      let token: RegExpExecArray | null;
      while ((token = TOKEN_REGEX.exec(compoundExpr)) !== null) {
        const amount = Number(token[1]);
        const unit = token[2];
        const unitSec = unit ? UNIT_SECONDS[unit] : undefined;
        if (!unitSec || !Number.isFinite(amount)) {
          return null;
        }
        totalDelta += amount * unitSec;
      }
      ts = sign === '-' ? ts - totalDelta : ts + totalDelta;
    }

    if (roundUnit) {
      ts = floorToUtcUnit(ts, roundUnit);
    }

    return Math.max(0, Math.floor(ts));
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedMs)) {
    return Math.max(0, Math.floor(parsedMs / 1000));
  }

  return null;
}

export function resolveTimeRange(
  fromInput: string,
  toInput: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): { from: number; to: number } | null {
  const from = parseTimeExpression(fromInput, nowSec);
  const to = parseTimeExpression(toInput, nowSec);
  if (from === null || to === null || from >= to) {
    return null;
  }
  return { from, to };
}

/**
 * Formats a duration in seconds as a human-readable `now-XXdYYhZZmWWs` expression
 * (e.g. `now-6h6m45s`, `now-1d4h15m`).
 */
export function formatRelativeDuration(durationSec: number): string {
  const total = Math.max(0, Math.floor(durationSec));
  if (total === 0) {
    return 'now';
  }

  let rem = total;
  const days = Math.floor(rem / 86400);
  rem %= 86400;
  const hours = Math.floor(rem / 3600);
  rem %= 3600;
  const minutes = Math.floor(rem / 60);
  const seconds = rem % 60;

  let parts = '';
  if (days > 0) parts += `${days}d`;
  if (hours > 0) parts += `${hours}h`;
  if (minutes > 0) parts += `${minutes}m`;
  if (seconds > 0) parts += `${seconds}s`;

  return parts ? `now-${parts}` : 'now';
}

/**
 * Formats a Unix epoch timestamp (seconds) as a human-readable `now-XhYmZs` expression
 * relative to `nowSec` (e.g. `now`, `now-2h6m7s`, `now-1d4h15m`).
 */
export function formatRelativeOffset(
  targetTs: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const diff = Math.max(0, Math.floor(nowSec - targetTs));
  if (diff <= 2) {
    return 'now';
  }

  return formatRelativeDuration(diff);
}

export const MIN_AUTO_REDISCOVERY_SEC = 30;
export const MAX_AUTO_REDISCOVERY_SEC = 2 * 604800; // 2w

const DURATION_INTERVAL_RE = /^(\d+)\s*([smhdw])$/;

/**
 * Parses a human-readable duration string (e.g. `30s`, `60s`, `30m`, `1h`, `12h`, `1d`, `1w`, `2w`)
 * and enforces the allowed auto-rediscovery range [30s, 2w]. Returns seconds or `null` if invalid.
 */
export function parseDurationIntervalSec(input: string): number | null {
  const match = DURATION_INTERVAL_RE.exec(input.trim());
  if (!match) {
    return null;
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const unitSec = unit ? UNIT_SECONDS[unit] : undefined;
  if (!unitSec || !Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  const totalSec = amount * unitSec;
  if (totalSec < MIN_AUTO_REDISCOVERY_SEC || totalSec > MAX_AUTO_REDISCOVERY_SEC) {
    return null;
  }
  return totalSec;
}
