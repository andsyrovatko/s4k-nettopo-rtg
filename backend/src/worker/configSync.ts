import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import type { SqliteDatabase } from '../db/connection.js';

export interface ConfigSyncResult {
  aborted: boolean;
  reason?: string;
  groupsScanned: number;
  filesScanned: number;
  included: number;
  skippedDisabled: number;
  skippedInvalid: number;
  archived: number;
  newlyActivatedHostIds: number[];
  configChangedHostIds: number[];
}

interface ParsedHostConfig {
  ip: string;
  snmpCommunity: string;
  snmpVersion: 1 | 2;
  snmpCounterBits: 32 | 64;
  contactGroups: string | null;
  disabledViaSnmp: boolean;
}

const SWITCH_DIR_RE = /^(.+)_switches$/;
const IGNORE_FILE_RE = /^(?:\..*|.*\.(?:bak|swp|tmp)|.*~)$/;

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function parseHostConfigContent(content: string): ParsedHostConfig | null {
  const map = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) {
      continue;
    }
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = line.slice(0, eqIndex).trim();
    const val = stripQuotes(line.slice(eqIndex + 1).trim());

    // Strict key whitelist: ignore HOST_CONFIG_DOWNLOAD_* and other unrelated keys
    switch (key) {
      case 'HOST_IP':
      case 'HOST_SNMP_COMMUNITY':
      case 'HOST_SNMP_VERSION':
      case 'HOST_SNMP_COUNTER_BITS':
      case 'HOST_NAGIOS_CONTACT_GROUPS':
      case 'DISABLE_INTERFACE_INFO_VIA_SNMP':
        map.set(key, val);
        break;
      default:
        break;
    }
  }

  const disableRaw = (map.get('DISABLE_INTERFACE_INFO_VIA_SNMP') ?? '').trim().toLowerCase();
  const disabledViaSnmp = disableRaw === 'yes';

  const ip = (map.get('HOST_IP') ?? '').trim();
  const snmpCommunity = (map.get('HOST_SNMP_COMMUNITY') ?? '').trim();

  if (!disabledViaSnmp && (net.isIP(ip) === 0 || !snmpCommunity)) {
    return null;
  }

  const versionRaw = map.get('HOST_SNMP_VERSION');
  const snmpVersion: 1 | 2 = versionRaw === '1' ? 1 : 2;

  const bitsRaw = map.get('HOST_SNMP_COUNTER_BITS');
  const snmpCounterBits: 32 | 64 = bitsRaw === '64' ? 64 : 32;

  const contactGroups = map.get('HOST_NAGIOS_CONTACT_GROUPS')?.trim() || null;

  return {
    ip,
    snmpCommunity,
    snmpVersion,
    snmpCounterBits,
    contactGroups,
    disabledViaSnmp,
  };
}

/**
 * Strictly read-only scanner for `/app/data/hosts/*_switches/*`.
 * Aborts without modifying the DB if the mount directory is missing or contains 0 `*_switches` directories.
 */
export function syncHostConfigs(db: SqliteDatabase, hostsDir: string): ConfigSyncResult {
  if (!fs.existsSync(hostsDir)) {
    return {
      aborted: true,
      reason: `Hosts directory does not exist: ${hostsDir}`,
      groupsScanned: 0,
      filesScanned: 0,
      included: 0,
      skippedDisabled: 0,
      skippedInvalid: 0,
      archived: 0,
      newlyActivatedHostIds: [],
      configChangedHostIds: [],
    };
  }

  let rootEntries: fs.Dirent[];
  try {
    rootEntries = fs.readdirSync(hostsDir, { withFileTypes: true });
  } catch (err) {
    return {
      aborted: true,
      reason: `Failed to read hosts directory ${hostsDir}: ${err instanceof Error ? err.message : String(err)}`,
      groupsScanned: 0,
      filesScanned: 0,
      included: 0,
      skippedDisabled: 0,
      skippedInvalid: 0,
      archived: 0,
      newlyActivatedHostIds: [],
      configChangedHostIds: [],
    };
  }

  const switchDirs = rootEntries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => {
      const match = SWITCH_DIR_RE.exec(entry.name);
      return match && match[1] ? { dirName: entry.name, groupName: match[1] } : null;
    })
    .filter((item): item is { dirName: string; groupName: string } => item !== null);

  // Mount safety guard: never mass-archive if 0 *_switches directories are visible
  if (switchDirs.length === 0) {
    return {
      aborted: true,
      reason: `Mount safety guard: 0 *_switches subdirectories found in ${hostsDir}`,
      groupsScanned: 0,
      filesScanned: 0,
      included: 0,
      skippedDisabled: 0,
      skippedInvalid: 0,
      archived: 0,
      newlyActivatedHostIds: [],
      configChangedHostIds: [],
    };
  }

  const existingRows = db
    .prepare(
      `SELECT id, hostname, group_name, source_path, ip, snmp_version, snmp_community,
              snmp_counter_bits, contact_groups, is_archived
       FROM hosts`,
    )
    .all() as {
    id: number;
    hostname: string;
    group_name: string;
    source_path: string;
    ip: string;
    snmp_version: 1 | 2;
    snmp_community: string;
    snmp_counter_bits: 32 | 64;
    contact_groups: string | null;
    is_archived: number;
  }[];
  const existingByPath = new Map(existingRows.map((row) => [row.source_path, row]));

  const now = Math.floor(Date.now() / 1000);
  const seenActivePaths = new Set<string>();
  const archivedThisPass = new Set<number>();
  const newlyActivatedHostIds: number[] = [];
  const configChangedHostIds: number[] = [];

  let filesScanned = 0;
  let included = 0;
  let skippedDisabled = 0;
  let skippedInvalid = 0;
  let archived = 0;

  const upsertHost = db.prepare(`
    INSERT INTO hosts (
      hostname, group_name, source_path, ip, snmp_version, snmp_community,
      snmp_counter_bits, contact_groups, is_archived, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(source_path) DO UPDATE SET
      hostname = excluded.hostname,
      group_name = excluded.group_name,
      ip = excluded.ip,
      snmp_version = excluded.snmp_version,
      snmp_community = excluded.snmp_community,
      snmp_counter_bits = excluded.snmp_counter_bits,
      contact_groups = excluded.contact_groups,
      is_archived = 0,
      updated_at = excluded.updated_at
  `);

  const archiveById = db.prepare('UPDATE hosts SET is_archived = 1, updated_at = ? WHERE id = ?');

  const tx = db.transaction(() => {
    for (const { dirName, groupName } of switchDirs) {
      const dirPath = path.join(hostsDir, dirName);
      const entries = fs.readdirSync(dirPath, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isFile() || IGNORE_FILE_RE.test(entry.name)) {
          continue;
        }
        filesScanned += 1;

        const sourcePath = `${dirName}/${entry.name}`;
        const filePath = path.join(dirPath, entry.name);
        const content = fs.readFileSync(filePath, 'utf8');
        const parsed = parseHostConfigContent(content);

        if (!parsed) {
          skippedInvalid += 1;
          continue;
        }

        if (parsed.disabledViaSnmp) {
          skippedDisabled += 1;
          const prev = existingByPath.get(sourcePath);
          if (prev && prev.is_archived === 0) {
            archiveById.run(now, prev.id);
            archivedThisPass.add(prev.id);
            archived += 1;
          }
          continue;
        }

        seenActivePaths.add(sourcePath);
        included += 1;

        const prev = existingByPath.get(sourcePath);
        const unchanged =
          prev !== undefined &&
          prev.is_archived === 0 &&
          prev.hostname === entry.name &&
          prev.group_name === groupName &&
          prev.ip === parsed.ip &&
          prev.snmp_version === parsed.snmpVersion &&
          prev.snmp_community === parsed.snmpCommunity &&
          prev.snmp_counter_bits === parsed.snmpCounterBits &&
          prev.contact_groups === parsed.contactGroups;

        if (!unchanged) {
          const info = upsertHost.run(
            entry.name,
            groupName,
            sourcePath,
            parsed.ip,
            parsed.snmpVersion,
            parsed.snmpCommunity,
            parsed.snmpCounterBits,
            parsed.contactGroups,
            now,
            now,
          );

          if (!prev || prev.is_archived === 1) {
            const hostId = prev ? prev.id : Number(info.lastInsertRowid);
            newlyActivatedHostIds.push(hostId);
          } else if (
            prev.ip !== parsed.ip ||
            prev.snmp_version !== parsed.snmpVersion ||
            prev.snmp_community !== parsed.snmpCommunity ||
            prev.snmp_counter_bits !== parsed.snmpCounterBits
          ) {
            configChangedHostIds.push(prev.id);
          }
        }
      }
    }

    for (const row of existingRows) {
      if (row.is_archived === 0 && !seenActivePaths.has(row.source_path) && !archivedThisPass.has(row.id)) {
        archiveById.run(now, row.id);
        archived += 1;
      }
    }
  });

  tx();

  return {
    aborted: false,
    groupsScanned: switchDirs.length,
    filesScanned,
    included,
    skippedDisabled,
    skippedInvalid,
    archived,
    newlyActivatedHostIds,
    configChangedHostIds,
  };
}

/**
 * Computes a lightweight mtime/size fingerprint across `*_switches/*` config files
 * so the scheduler can detect on-the-fly edits without restarting.
 */
export function getHostsDirSignature(hostsDir: string): string {
  if (!fs.existsSync(hostsDir)) {
    return 'missing';
  }
  try {
    const rootEntries = fs.readdirSync(hostsDir, { withFileTypes: true });
    const parts: string[] = [];
    for (const entry of rootEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !SWITCH_DIR_RE.test(entry.name)) {
        continue;
      }
      const dirPath = path.join(hostsDir, entry.name);
      const files = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const f of files) {
        if (!f.isFile() || IGNORE_FILE_RE.test(f.name)) {
          continue;
        }
        try {
          const st = fs.statSync(path.join(dirPath, f.name));
          parts.push(`${entry.name}/${f.name}:${st.mtimeMs}:${st.size}`);
        } catch {
          // ignore transient file removal
        }
      }
    }
    parts.sort();
    return parts.join('|');
  } catch {
    return 'error';
  }
}
