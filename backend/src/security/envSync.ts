import fs from 'node:fs';
import path from 'node:path';
import { sanitizeEnvValue } from './sanitize.js';

export const NOTIFICATION_ENV_KEYS = [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_SECURE',
  'SMTP_FROM',
  'SMTP_TO',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
] as const;

export type NotificationEnvKey = (typeof NOTIFICATION_ENV_KEYS)[number];

/**
 * Formats a sanitized value safely for double-quoted .env assignment (prevents newline/quote/command expansion).
 */
export function formatEnvValue(raw: string): string {
  const clean = sanitizeEnvValue(raw);
  const escaped = clean
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
  return `"${escaped}"`;
}

export function syncEnvKeysToFile(
  envFilePath: string,
  updates: Partial<Record<NotificationEnvKey, string>>,
): { synced: boolean; warning?: string } {
  const allowedUpdates = new Map<NotificationEnvKey, string>();
  for (const key of NOTIFICATION_ENV_KEYS) {
    const val = updates[key];
    if (val !== undefined) {
      const clean = sanitizeEnvValue(val);
      allowedUpdates.set(key, clean);
      process.env[key] = clean;
    }
  }

  if (allowedUpdates.size === 0) {
    return { synced: true };
  }

  try {
    let lines: string[] = [];
    if (fs.existsSync(envFilePath)) {
      lines = fs.readFileSync(envFilePath, 'utf8').split(/\r?\n/);
    } else {
      fs.mkdirSync(path.dirname(envFilePath), { recursive: true });
    }

    const handled = new Set<NotificationEnvKey>();
    const updatedLines = lines.map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        return line;
      }
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) {
        return line;
      }
      const key = trimmed.slice(0, eqIdx).trim() as NotificationEnvKey;
      if (!allowedUpdates.has(key)) {
        return line;
      }
      handled.add(key);
      return `${key}=${formatEnvValue(allowedUpdates.get(key)!)}`;
    });

    for (const [key, val] of allowedUpdates.entries()) {
      if (!handled.has(key)) {
        updatedLines.push(`${key}=${formatEnvValue(val)}`);
      }
    }

    // Collapse trailing blank lines while keeping a single trailing newline
    while (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] === '') {
      updatedLines.pop();
    }
    const content = `${updatedLines.join('\n')}\n`;
    fs.writeFileSync(envFilePath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(envFilePath, 0o600);
    } catch {
      // Ignore chmod failures on non-POSIX mounts
    }

    return { synced: true };
  } catch (err) {
    return {
      synced: false,
      warning: err instanceof Error ? err.message : String(err),
    };
  }
}
