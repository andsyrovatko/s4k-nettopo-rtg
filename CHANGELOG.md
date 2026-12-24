# Changelog

## [v0.10.3-beta] - 2026-12-22

### ZTE Switch Interface Description (Alias) Extraction
- [FIX] Updated `resolveInterfaceAlias` in `backend/src/worker/snmpDiscovery.ts` to extract user-configured port descriptions appended to `ifDescr` (`1.3.6.1.2.1.2.2.1.2`) immediately after `ifName` (`1.3.6.1.2.1.31.1.1.1.1`) on ZTE switches (e.g. ZTE 5128E) and similar devices where `ifAlias` (`1.3.6.1.2.1.31.1.1.1.18`) is empty (for example, `xgei_2/2 up_to_sw1_p25` -> `up_to_sw1_p25`).
- [IMPROVEMENT] Preserved existing alias resolution priority (non-empty, non-generic `ifAlias` first, then enterprise vendor fallbacks such as D-Link, then the `ifDescr` suffix after a case-insensitive `ifName` prefix followed by whitespace using `slice`/`toLowerCase()`), passed `rawName` and `rawDescr` from `discoverHostInterfaces`, and extracted a shared `GENERIC_INTERFACE_ALIAS_RE` regex to ignore empty or boilerplate suffixes such as `Ethernet Interface Port ...`.
- [IMPROVEMENT] Added unit tests in `backend/src/worker/verify.ts` covering ZTE-style `ifDescr` suffix extraction (`xgei_2/2`, `gei_1/15`, `smartgroup1`, case-insensitive prefix with multiple spaces), boundary/empty/boilerplate cases returning `null`, and alias precedence rules.

## [v0.10.2-beta] - 2026-12-13

### Per-User Synchronized Chart Tooltips Toggle
- [NEW] Added a per-user **All tooltips: OFF / ON** (`syncTooltips`, defaulting to `false` / `OFF`) toggle button in the top chart control bar (`ZabbixTimeBar.tsx`) right next to **Peaks** and **Int. points**, complete with a descriptive hover tooltip and localized labels across `en.json`, `uk.json`, and `ru.json`.
- [IMPROVEMENT] Updated `UPlotChart.tsx` so synchronized vertical crosshair lines remain active across all charts in both modes, while hover popups appear **only on the currently hovered (active) chart** when `All tooltips` is `OFF` (preventing visual clutter across multi-chart grids) and appear simultaneously on all synchronized charts when toggled `ON`.
- [NEW] Persisted `syncTooltips` per user in SQLite (`017_sync_tooltips.sql` adding `users.sync_tooltips`, exposed via `UserDto`, `/api/auth/me`, and `PATCH /api/auth/preferences` / `PATCH /api/me/preferences`) with optimistic UI updates in `TimeRangeContext.tsx` and graceful local-only fallback in Demo Mode or unauthenticated sessions.
- [FIX] Replaced uPlot's lazy per-chart `cursor.sync` pub/sub in `UPlotChart.tsx` with a deterministic shared hover/sync registry (`activeChartId`, `activeTs`, `allTooltips`) so `All tooltips: ON` immediately renders popups across all mounted charts at the synced timestamp (including untouched charts), `All tooltips: OFF` restricts popups strictly to the actively hovered chart while keeping vertical crosshairs synced, leaving all charts clears every tooltip and crosshair, and toggling ON/OFF immediately updates all charts with zero stale popups.

## [v0.10.1-beta] - 2026-12-08

### Non-Blocking Chunked Hourly Maintenance & WAL-Bounded Retention Pruning
- [FIX] Refactored retention pruning (`pruneTableRetentionAsync` and `purgeStaleInterfacesAsync` in `backend/src/worker/rollupEngine.ts`) to eliminate multi-minute `pollerWorker` event-loop blocks and `1m no data` polling gaps during hourly maintenance: replaced row-value `IN (SELECT ...)` subqueries with index-aligned `PRIMARY KEY (interface_id, ts)` range `DELETE`s bounded to `3,000` rows per transaction (configurable `100–5,000`), fast-skipped non-expired interfaces via O(1) leftmost PK leaf probes without opening write transactions, and yielded `75ms` (`50–100ms` default window) between every delete batch so SNMP/ICMP poll slots execute on schedule.
- [IMPROVEMENT] Added periodic non-blocking `PRAGMA wal_checkpoint(PASSIVE)` inside `rollupEngine.ts` every `25` write batches (or whenever WAL reaches `32 MB`) across retention pruning, cascading rollups, and stale interface purging, keeping the WAL well below the `128 MB` threshold instead of bloating to `440 MB` and triggering 4-second `TRUNCATE` safety valves.
- [IMPROVEMENT] Upgraded `30m`, `2h`, and `1d` cascading rollups (`cascadeAggregateTierAsync` in `backend/src/worker/rollupEngine.ts`) to match `runRollup5mDetailedAsync` with `rollupChunkSize` + `rollupChunkPauseMs` bounded chunks, interface-outer B-tree leaf-page locality for `<= 6` bucket windows, chunked `incremental_vacuum(100)` steps, and merged RAM-buffer reads in `PollerScheduler.runHourlyMaintenance` (`backend/src/worker/scheduler.ts`) with active-work vs pause-time telemetry (`activeMs`, `pausedMs`, `rollupChunks`, `pruneBatches`, `passiveCheckpoints`).

## [v0.10.0-beta] - 2026-12-07

### In-Memory Metrics Write Coalescing & Zero-Delay Merged Chart Reads
- [NEW] Added a configurable `10–15` minute in-memory write-coalescing buffer (`PollWriteBuffer` keyed by `interface_id` in `backend/src/worker/writeBuffer.ts`) that accumulates recent 1-minute SNMP samples in RAM and flushes them sorted by `(interface_id, ts)` in a single transaction so consecutive points for the same interface hit the same `WITHOUT ROWID` 4KB B-tree leaf page in one write instead of scattering 10x–15x per-minute page rewrites across disk.
- [NEW] Added IPC buffer snapshot queries (`get-buffered-metrics` / `PollerBridge.getBufferedMetrics`) and race-free merged reads in `backend/src/db/queries/metrics.ts` and `backend/src/routes/metrics.ts` (IPC-first, SQLite-second, deduplicated by `(interface_id, ts)` with live tail aggregation), ensuring `/api/hosts/:id/metrics` and `/api/metrics/batch` serve real-time 0-delay chart data and MRTG `Current` stats seamlessly across SQLite and RAM.
- [IMPROVEMENT] Updated `runRollup5mDetailedAsync` in `backend/src/worker/rollupEngine.ts` to aggregate across both flushed SQLite `metrics_1m` rows and live buffered points in RAM (writing completed multi-bucket `metrics_5m` rows per interface with leaf-page locality), deferred `interface_poll_state` and volatile `hosts` persistence lazily to `5–8` minute batches, and added clean `flushAll` hooks on graceful `SIGTERM`/`SIGINT` shutdown (`stop_grace_period: 25s` in `compose.yaml`) and pre-backup snapshots (`BackupService`).
- [NEW] Exposed `metricsFlushIntervalMinutes` (`1–15` min, default `10`, env `METRICS_FLUSH_INTERVAL_MINUTES`) in **Settings → Storage, Rollup & Poller Tuning** (`RuntimeTuningSettingsDto`) and synchronized Disk I/O profile presets (`Fast NVMe = 1m`, `Balanced SATA = 10m`, `Low I/O = 15m`).

## [v0.9.1-beta] - 2026-12-05

### SQLite3 SATA I/O Optimization & Non-Blocking Chunked 5m Rollups
- [IMPROVEMENT] Hardcoded memory-safe SQLite3 WAL engine PRAGMAs in `backend/src/db/connection.ts` (`journal_mode=WAL`, `synchronous=NORMAL`, `temp_store=MEMORY`, `busy_timeout=15000`, `wal_autocheckpoint=2000`, default `cache_size=-65536` / 64 MB) plus scheduled inter-cycle `wal_checkpoint(PASSIVE)` after `5m` rollups to prevent SATA fsync stalls and `D`-state I/O blocking.
- [FIX] Eliminated full table scans (`SCAN metrics_1m` / `SCAN metrics_5m` and `TEMP B-TREE FOR GROUP BY`) in `rollupEngine.ts` by replacing `SELECT DISTINCT interface_id` with a Recursive Loose Index Skip-Scan CTE (`SEARCH ... USING PRIMARY KEY`), probing `ORDER BY ts ASC LIMIT 1` per interface on initial rollup, and switching to single-bucket `GROUP BY interface_id` queries.
- [IMPROVEMENT] Refactored `runRollup5mDetailedAsync` / `runRollup5mAsync` and cascading rollups in `rollupEngine.ts` to process bounded chunks (default `1,500` rows per transaction) with async inter-chunk pauses (default `50ms`), eliminating 60–154s disk stalls without affecting chart continuity.
- [IMPROVEMENT] Added composite migration indexes (`015_sqlite_indexes.sql`: `idx_hosts_poll_schedule`, `idx_hosts_active_status_discovery`, `idx_interfaces_host_stale_order`, `idx_interface_poll_state_poll_ts`) and eliminated redundant `FTS5` trigram re-indexing in `snmpDiscovery.ts` when port names/descriptions/aliases have not changed.

### Smart SNMP Backoff, Admin Runtime Tuning & Resource Limits
- [NEW] Added consecutive full-timeout SNMP backoff in `snmpPoller.ts` (`snmpBackoffThreshold` default `3`, `snmpBackoffMinutes` default `5`): chronically timing-out hosts returning 0 samples enter a temporary cooldown instead of clogging poller slots every minute, while partial OLT samples collected before timeout continue to be preserved and never trigger backoff.
- [NEW] Added the **Storage, Rollup & Poller Tuning** section in Admin **Settings** (`GET/PUT /api/settings/runtime-tuning` with live worker hot-reload via IPC) exposing Disk I/O profile presets (`Balanced SATA`, `Fast NVMe`, `Low I/O`, `Custom`), `rollupChunkSize`, `rollupChunkPauseMs`, `sqliteCacheSizeMb` (`16–512` MB), `autoRediscoveryIntervalHours` (default `12h`), `autoRediscoveryConcurrency` (default `2`), `snmpBackoffThreshold`, and `snmpBackoffMinutes` in `en`, `uk`, and `ru`.
- [IMPROVEMENT] Increased default container memory limit in `compose.yaml` from `1024M` to `1536M` and `NODE_OPTIONS` heap ceiling in `compose.yaml` and `Dockerfile` from `--max-old-space-size=512` to `--max-old-space-size=768`, and updated RAM sizing guidance in `README.md` and `README_UK.md`.

### Authentication Brute-Force & Lockout Policy
- [NEW] Added `userLockoutEnabled` (`default: true`) to **Settings → Security & Fail2Ban** (`SecuritySettingsDto`, `PUT /api/settings/security`) so administrators can globally disable existing-account lockouts while keeping IP-based Fail2Ban active for login enumeration attempts.
- [IMPROVEMENT] Enforced strict separation in `/api/auth/login`: non-existent usernames track and block only the client IP (unless matched by the IP Whitelist), whereas existing usernames track and lock only the user account (when user lockout is enabled and the user is not exempt) and never block the client IP; updated `system_events` (`blockType`, `userExists`) and failed-login alerts (`targetType` scope label) to distinguish existing-user vs IP-level events clearly.
- [FIX] Hermetically suppressed all outbound Telegram/SMTP network calls in verification suites (`backend/src/testEnv.ts`, `alerts.ts` `DISABLE_EXTERNAL_NOTIFICATIONS=true` / `NODE_ENV=test` safeguard with `setAlertCaptureSink` in-memory spy) so running `verify.ts`, `routes/verify.ts`, `db/verify.ts`, and `worker/verify.ts` alongside a production `.env` never sends real external notifications.

### Steady-State Write Coalescing, WAL Tuning & Slot Watchdog Cancellation
- [IMPROVEMENT] Added `PollWriteBuffer` (`backend/src/worker/writeBuffer.ts`) in `PollerScheduler` to batch raw `metrics_1m` samples (sorted by `(interface_id, ts)`), error state changes, and `host_status_spans` transitions into a single SQLite transaction every `15` seconds, while coalescing `interface_poll_state` counter baselines and volatile `hosts` fields (`last_seen_at`, `latency_ms`, `last_poll_at`, `sys_uptime_ticks`) in memory for lazy `3`-minute batch flushes (preserving full counter continuity and fresh MRTG `Current` stats via `queryMetricsForInterfaces`).
- [IMPROVEMENT] Eliminated steady-state no-op `UPDATE hosts` writes in `icmpChecker.ts`, `snmpPoller.ts`, and `configSync.ts` (skipping redundant host rewrites when config/status/errors are unchanged) and added migration `016_drop_unused_poll_state_index.sql` dropping the unused `idx_interface_poll_state_poll_ts` secondary index.
- [IMPROVEMENT] Replaced frequent synchronous `8–12` MB WAL autocheckpoints (`wal_autocheckpoint=0`) with managed periodic `wal_checkpoint(PASSIVE)` every `2.5` minutes in `scheduler.ts` (`runManagedWalCheckpoint`) plus an automatic `wal_checkpoint(TRUNCATE)` safety valve whenever WAL exceeds `128 MB`.
- [FIX] Wired per-slot `AbortController` / `AbortSignal` from `PollerScheduler.runPollSlotWithWatchdog` through `runIcmpCheck` (`fping` `SIGKILL`), `runWithConcurrency`, and `pollSingleHost` (`transport.close()`) so watchdog timeouts immediately cancel stuck background poll work instead of leaving zombie operations running across slots.

## [v0.9.0-beta] - 2026-12-04

### Security Dependency Remediation
- [SECURITY] Resolved all 12 GitHub Dependabot security alerts (`0` vulnerabilities in `npm audit`): bumped `@fastify/static` in `backend/package.json` from `^8.0.2` to `^11.0.0` (`11.0.0`) to fix path traversal, encoded path separator, directory listing traversal, and non-canonical URL authorization bypass vulnerabilities (8 alerts), and upgraded its transitive dependencies (`glob` `14.0.7`, `minimatch` `11.0.10`, removing `foreground-child` / `cross-spawn`).
- [SECURITY] Added npm `overrides` in root `package.json` (`cross-spawn: ^7.1.2`, `glob: ^14.0.2`, `minimatch: ^11.0.8`) and cleanly regenerated `package-lock.json` with root workspace hoisting verified across the multi-stage `Dockerfile` build and Fastify static/SPA file serving.

## [v0.8.2-beta] - 2026-12-03

### Docker Volume Permissions & Documentation Polish
- [NEW] Added `docker-entrypoint.sh` with `gosu` in `Dockerfile` so the container automatically initializes `/app/data/db` and `/app/data/db-backups` ownership for `node:node` on startup (without touching the read-only `/app/data/hosts` mount) before dropping privileges to `node` while keeping `cap_net_raw+ep` on `/usr/bin/fping`.
- [IMPROVEMENT] Added a **Quick Start (Pre-built GHCR Image — No Git Clone Required)** deployment guide to `README.md` and `README_UK.md`, updated reverse proxy `compose.override.yaml` examples to use `ports: !reset []`, and standardized local image tags to `nettopo-rtg:local`.

## [v0.8.1-beta] - 2026-12-03

### Poller Worker Stability & Non-Blocking SQLite Maintenance
- [FIX] Eliminated recurring hourly (`*:42`–`*:43`) 20–30s SNMP polling stalls (`SNMP host poll timed out after 20000ms` / `snmp_collection_missed`) caused by synchronous SQLite rollups, retention deletes, `incremental_vacuum`, and `wal_checkpoint(TRUNCATE)` blocking the Node.js event loop mid-poll.
- [IMPROVEMENT] Added chunked async maintenance in `rollupEngine.ts` (`runRollup5mAsync`, `runHourlyRollupsAndMaintenanceAsync`, `purgeStaleInterfacesAsync`): retention `DELETE`s are bounded to `5,000`-row chunks, rollup aggregations run in `20`-interface batches with `setImmediate` event-loop yields between batches, and hourly WAL checkpointing uses non-blocking `wal_checkpoint(PASSIVE)`.
- [IMPROVEMENT] Decoupled DB maintenance (`5m` rollup, `15m` passive WAL checkpoint, `1h` cascading rollups/retention, `24h` stale interface purge) in `scheduler.ts` so maintenance tasks queue and execute strictly between completed 60s SNMP poll cycles when zero poll slots are active.
- [IMPROVEMENT] Isolated background `Auto-Rediscovery` (`runPacedEmptyHostRediscovery`, `triggerDiscoverAll`, and config-sync rediscovery) to low concurrency (`REDISCOVERY_CONCURRENCY = 2`) in the inter-cycle window outside the poll slot lock so it never delays traffic polling.
- [NEW] Added diagnostic duration warnings (`workerLogger.warn`) in `scheduler.ts` whenever hourly maintenance, `5m` rollup, daily stale purge, WAL checkpoint, or auto-rediscovery exceeds `1000ms`.

## [v0.8.0-beta] - 2026-11-30

### Sidebar Tree Navigation, Mobile Responsive UI & PWA Support
- [NEW] Added active-route host highlighting (`useMatch('/hosts/:id')`) in `HostList.tsx` with a `3px` emerald left accent border, tinted background, automatic group expansion, and centered auto-scroll (`scrollIntoView({ block: 'center', behavior: 'auto' })`) on initial load/reload, plus subtle emerald row tinting for selected or partially selected hosts.
- [NEW] Added an expandable **Host -> Port** tree in `HostList.tsx` and `CollapsibleSidebar.tsx` with 3 click targets per host row (lazy expand chevron `▸`/`▾`, native `indeterminate` host checkbox with selected port count badge e.g. `3/24`, and host name navigation link), scrollable `max-h-72` port sub-lists with an inline filter input for large hosts (`> 30` ports), emerald/muted-gray `Link Up`/`Link Down` status dots, truncated `ifAlias`/`descr` tooltips, and a sticky bottom selection bar (**Show Charts** / **Clear**) supporting mixed multi-host port selections via chunked `MultiViewPage` queries and URL reload (`F5`) persistence.
- [NEW] Added mobile responsive layout (`< 768px`) while keeping desktop (`>= 768px`) unchanged: converted the left sidebar into a slide-over drawer with backdrop and auto-close on navigation, collapsed top navbar links and user actions into a mobile dropdown menu (`TopNavbar.tsx`), forced 1-column charts on mobile while hiding the `1 | 2 | 3` column switcher, and enabled horizontal scrolling (`overflow-x-auto`) on `ZabbixTimeBar.tsx`.
- [NEW] Added Progressive Web App (PWA) support with `manifest.webmanifest`, dynamic branded `/manifest.webmanifest` backend route (`backend/src/routes/health.ts`), generated `192x192`, `512x512`, and `180x180` `apple-touch-icon.png` icons, iOS/mobile meta tags in `index.html`, and a lightweight Service Worker (`sw.js`) caching static assets while keeping `/api/*` strictly network-only (`en`, `uk`, `ru` localization updated).
- [NEW] Added multilingual changelog support (`CHANGELOG.md`, `CHANGELOG.uk.md`) served via `GET /api/changelog?lang=en|uk` and wired to the active UI language in `ChangelogModal.tsx`.
- [FIX] Fixed D-Link `DES-3200-18` (`R1.83`) SNMP discovery in `snmpDiscovery.ts` and `hosts.ts`: fetched `ifName`/`ifAlias` across SNMPv1/v2 with sequential `ifAlias` retry, normalized verbose `D-Link DES-3200-18 R1.83 Port X` names into clean short port identifiers (`1`, `17(F)`, `1/24`), stopped overwriting empty `ifAlias` with `ifDescr`, and auto-hid `802.1Q Encapsulation Tag ...` and `rif0(...)` virtual interfaces (`is_hidden = 1`).

## [v0.7.2-beta] - 2026-11-30

### UI & Chart Card Layout
- [IMPROVEMENT] Promoted interface description (`ifAlias` / `descr`) to the primary bold title in `PortGraphCard.tsx` (falling back to `ifName` only when empty or identical to `ifName`), removed the redundant second-line description row, and kept the title, copy pill, `Link Up/Down`, speed, and `5m poll` badges in a single `flex-wrap` header row with hover tooltip and `truncate` protection for long descriptions.
- [IMPROVEMENT] Moved self-editing of `full_name` from the top-right navbar badge into a dedicated **My Profile** card in **Settings** (`SettingsPage.tsx`), leaving the header badge purely display-only while respecting `full_name_locked`.

## [v0.7.1-beta] - 2026-11-30

### Security, User Profile & UX Defaults
- [NEW] Added per-user `full_name_locked` (`014_full_name_lock.sql`, `PATCH /api/users/:id/full-name-lock`) with strict hierarchy enforcement (`rank(actor) > rank(target)` to toggle; self-edit rejected with `403 Forbidden` when locked while higher-ranked admins/superadmins can still update the user's Full Name).
- [NEW] Added **Lock / Unlock Full Name** toggle button and `Name Locked` badge in **User Management** (`AdminUsersPage.tsx`), plus read-only profile modal feedback (`Full name editing is locked by administrator`) in `TopNavbar.tsx` when `fullNameLocked` is enabled.
- [IMPROVEMENT] Changed the initial default chart time range on first load (when no saved range exists in URL or `sessionStorage`) from `24h` to `6h` (`now-6h -> now`) while preserving user-selected ranges across page reloads (`F5`) and route navigation.

## [v0.7.0-beta] - 2026-11-30

### Start Charts Management, Locking & Portability
- [NEW] Added per-user Start Charts locking (`013_start_charts_lock.sql`, `PATCH /api/users/:id/start-charts-lock`) with a **Lock / Unlock Start Charts** toggle and `Charts Locked` status badge in **User Management** (`AdminUsersPage.tsx`), making locked users' own Start Charts read-only (`403 Forbidden` on write/import) with an explanatory banner on `StartChartsPage.tsx`.
- [NEW] Added hierarchy-aware management of lower-ranked users' Start Charts (`?userId=<id>` and `/api/start-charts/user/:userId` enforcing `actor.id === target.id || rank(actor) > rank(target)`), allowing Root/Superadmin/Admin to select and edit strictly lower-ranked users' Start Charts from `StartChartsPage.tsx` (including when locked for the target user) while blocking same-rank or higher-rank access with `403 Forbidden`.
- [NEW] Added portable JSON **Export** (`GET /api/start-charts/export`) and **Import** (`POST /api/start-charts/import`) for Start Charts matching entries by `hostname` + `if_name` (with `hostname` + `if_index` fallback), supporting both **Append missing** and **Replace existing** modes with detailed imported/skipped summaries and localized UI strings (`en`, `uk`, `ru`).

## [v0.6.10-beta] - 2026-11-30

### User Management & Security
- [IMPROVEMENT] Sorted the user list in both `/api/admin/users` and **User Management** (`AdminUsersPage.tsx`) strictly by role hierarchy (`Root > Superadmin > Admin > Operator`) and alphabetically (`A–Z`, case-insensitive) within each tier.
- [SECURITY] Enforced printable ASCII-only (`[\x20-\x7E]`) passwords across all forms (`PasswordInput.tsx` blocks/strips non-ASCII input on keydown, paste, and change with an auto-dismissing localized hint) and backend endpoints (`400 Bad Request` on create, reset, and self password change).
- [NEW] Added `full_name` user profile support (`012_user_full_name.sql`), optional Full Name input on user creation, inline editing in the Users table, and a self-edit **My Profile** modal in the top navbar (`PATCH /api/me/profile`) for all roles, with strict rank-based permissions (`actor.id === target.id` or `rank(actor) > rank(target)`).

### Charts, ONU Polling & SNMP Stability
- [IMPROVEMENT] Backfilled up to `5` intermediate 1-minute `metrics_1m` buckets (`INSERT OR IGNORE`) during 5-minute background ONU walks (`deltaSec > 90`) and enabled `spanGaps: true` for virtual ONU sub-interfaces (`:\d+$`) in `UPlotChart.tsx` so ONU traffic renders as smooth continuous graphs.
- [IMPROVEMENT] Removed static dot clutter on line charts across all ranges (`1h` / `1m` included) by rendering static points only for genuinely isolated points flanked by nulls while keeping `8px` (`4px` radius) hover inspection points.
- [NEW] Added a compact localized `5m poll` badge (`en`, `uk`, `ru`) with explanatory tooltip next to `Link Up/Down` and port speed in interface card headers for 5-minute background-polled ONU sub-interfaces on heavy OLTs (`> 150` visible ports).
- [FIX] Fixed `Cannot read properties of undefined (reading 'startsWith')` in SNMP polling by flattening `net-snmp`'s nested 2D repeater arrays in `snmpSubtree` (`snmpUtils.ts`) and guarding `typeof vb?.oid === 'string'` across `snmpUtils.ts`, `snmpPoller.ts`, and `snmpDiscovery.ts`.

## [v0.6.9-beta] - 2026-11-27

### Bug Fixes & Stability
- **Chart Tooltip Status Badges (`UPlotChart.tsx`):** Fixed tooltip lookup against `statusSpans` to check interval overlap between the hovered bucket `[bucketTs, bucketTs + resolutionSec)` and `[span.from, span.to]` instead of an exact point match, ensuring `Host DOWN (No Ping)` (red) and `Host UP • SNMP No Data` (amber) badges always appear over outage spans across all resolutions.
- **Sequential Single-Flight `GETBULK` for High-Port-Count OLTs (`snmpPoller.ts`, `snmpUtils.ts`):** Replaced concurrent `Promise.allSettled` `GETBULK` walks (`maxRepetitions = 25`) on hosts with `> 24` visible interfaces with strictly sequential single-flight `GETBULK` walks (`maxRepetitions = 10`), and configured `timeout: 2500 ms` / `retries: 2` per PDU (with `35_000 ms` host watchdog) for large OLTs (`> 100` visible interfaces) to prevent UDP drops and SNMP rate-limiting.

## [v0.6.8-beta] - 2026-11-27

### Performance & Reliability
- **Large OLT `GETBULK` Optimization (`snmpPoller.ts`, `snmpUtils.ts`):** Increased `GETBULK` `maxRepetitions` from `20` to `25` while running `ifHCInOctets`/`ifHCOutOctets` (and 32-bit fallback) table walks concurrently, and added a dynamic per-host watchdog timeout (`20s` for `<= 100` visible ports, `35s` for large OLTs with `> 100` visible ports) to prevent 20s timeouts on high-port-count OLTs.

### UI & Observability
- **System Health Grid (`SNMP Success (1h)`):** Added a rolling 1-hour SNMP poll success rate tracker (`snmpSuccessRate1h`, `snmpFailedPolls1h`) to worker telemetry and `/api/system/health`, and added a 12th metric card to `AdminSystemPage` (completing a balanced `4 × 3` grid) with color-coded thresholds (`>= 99%` emerald, `95–98.9%` amber, `< 95%` red) and localized labels in English, Ukrainian, and Russian.

## [v0.6.7-beta] - 2026-11-27

### Read-Only `.env`, Permanent IP Blacklist & Stale Interface Auto-Purge
- [FIX] Stopped writing to `.env` from the GUI (`SettingsPage` / `validateAndSaveNotificationSettings`), treating `.env` strictly as read-only initial bootstrap defaults and eliminating `EACCES` errors in non-root containers
- [NEW] Added permanent `ipBlacklist` (IP/CIDR) to **Settings → Security & Fail2Ban** with immediate `403 Forbidden` login rejection (overridden by `ipWhitelist`), plus a one-click **Move to Blacklist** action on temporarily blocked Fail2Ban IPs
- [FIX] Ensured `BDCOM` PON ONU sub-interfaces (`GPON0/1:x`, `EPON0/1:x`) are never auto-hidden by `ifType` or `speed === 0` during discovery, and reset `is_hidden = 0` / `is_stale = 0` on rediscovery when an interface no longer matches **Ignored Interfaces (Regex)**
- [NEW] Added `stale_since` tracking (`011_stale_interface_cleanup.sql`), configurable `staleInterfaceRetentionDays` (default `30` days) in Settings, and a daily background cleanup job that purges long-stale interfaces and their historical metrics

## [v0.6.6-beta] - 2026-11-27

### OLT GETBULK Polling, D-Link Adaptive Batching & Large-Host UI Pagination
- [IMPROVEMENT] Increased per-host SNMP polling timeout guard from `10_000ms` to `20_000ms` (keeping the `45_000ms` slot watchdog) to accommodate slow legacy switch CPUs (`DES-3200`/`DES-3028`) and multi-hundred-ONU OLT walks
- [NEW] Added SNMPv2c `GETBULK` (`subtree`, `maxRepetitions = 20`) counter polling for hosts with `> 24` visible interfaces (e.g., `BDCOM GP3600` OLTs) with automatic 64-bit -> 32-bit `GETBULK` and `GET` fallbacks
- [IMPROVEMENT] Restored `12-OID` (`6`-port) default `GET` batches for standard switches (`<= 24` visible ports) with per-host `4-OID` fallback on `tooBig`/`genErr`/timeout and capped per-host in-flight `GET` concurrency at `<= 2`
- [NEW] Added client-side pagination (`24` / `48` ports per page) and automatic prefix filter chips (`All`, `Uplinks / Physical`, `GPON0/1`, `EPON0/2`, etc.) in `HostDetailPage` when a host has `> 40` visible interfaces

## [v0.6.5-beta] - 2026-11-27

### Slot Deadlock Elimination & Host Watchdog Timeouts
- [FIX] Replaced the global `isPollRunning` lock in `PollerScheduler` with per-slot locking (`runningSlots`) and a `45_000ms` slot watchdog (`runPollSlotWithWatchdog`) that logs stuck hosts and force-releases wedged slots so slow or stalled hosts in one slot never starve other slots or future 60s cycles
- [FIX] Added hard `10_000ms` per-host wall-clock timeout guards (`Promise.race` + abort signal + explicit `session.close()` cleanup in `finally`) to `pollSingleHost` (`snmpPoller.ts`) and `runFpingBatch` (`icmpChecker.ts`, `SIGKILL` on timeout)
- [FIX] Moved paced background rediscovery of empty `UP` hosts outside the slot lock (`runPacedEmptyHostRediscovery`) so rediscovery never delays subsequent poll slots
- [IMPROVEMENT] Added structured stdout warning logs (`workerLogger.warn`) with `hostname`, `ip`, `slot`, and `phase` (`icmp` vs `snmp`) whenever a host timeout guard or slot watchdog triggers

## [v0.6.4-beta] - 2026-11-27

### 4-OID Counter Batching & Per-Interface 32-Bit Caching
- [FIX] Capped SNMP counter `GET` batches at `4 OIDs` (`2` ports In+Out per PDU) in `snmpPoller.ts` with automatic `2-OID` per-port isolation when a batch fails with `tooBig`, `genErr`, or `noSuchName`
- [FIX] Added per-interface 32-bit fallback caching (`prefer32BitInterfaceIds`) so individual ports returning `NoSuchObject` / `NoSuchInstance` or failing 64-bit `GET`s immediately retry and persist on `ifInOctets`/`ifOutOctets` without affecting other 64-bit ports on the same switch or OLT
- [IMPROVEMENT] Verified `is_hidden = 0` pre-filtering, `snmp_down` span recording, and rate-limited (`1h`) `snmp_zero_samples` event logging with exact SNMP failure diagnostics on zero-sample `UP` host polls

## [v0.6.3-beta] - 2026-11-27

### OLT/Legacy Switch Batching, Per-Port Isolation & Live Chart Auto-Refresh
- [FIX] Reduced default SNMP counter batch size in `snmpPoller.ts` from `24` to `12 OIDs` (`6` ports In/Out per PDU) with automatic fallback to `4 OIDs` (`2` ports) and `2 OIDs` (`1` port) on `tooBig`, `genErr`, or timeout so a single problematic OID (e.g. on `BDCOM GP3600` OLTs, `C2960`, or `DES-3200-10`) never drops metrics for healthy ports
- [FIX] Recorded rate-limited (`1h` per host) `snmp_zero_samples` warnings in `system_events` with the exact SNMP failure reason alongside `snmp_down` spans whenever an `UP` host with discovered interfaces yields `0` samples
- [FIX] Added `15s` auto-refresh interval option, `visibilitychange` wakeup, recalculated `now` epoch bounds on every `HostDetailPage` / `StartChartsPage` / `MultiViewPage` fetch, and non-flickering background chart updates so live `now-* -> now` ranges refresh automatically every `15s` / `30s` / `60s`

## [v0.6.2-beta] - 2026-11-27

### Configurable Branding, Repository Sanitization & Live Chart X-Axis
- [NEW] Externalized all instance branding (`APP_NAME`, `APP_SHORT_TAG`, `APP_SUBTITLE`, `APP_AUTHOR`) to environment variables exposed via `GET /api/branding` and `/api/health`, dynamically updating the navbar, login screen, document `<title>`, changelog modal, and Telegram/SMTP security alert prefixes
- [SECURITY] Sanitized repository source, verification tests, Docker Compose mount paths, and `.env.example` to remove hardcoded organization names, hostnames, internal paths, and non-RFC IP examples
- [FIX] Passed explicit `[fromTs, toTs]` X-axis bounds (`metrics.from` / `metrics.to` and live `resolvedFrom` / `resolvedTo`) into `UPlotChart` so auto-refresh ticks (`30s` / `60s` / `5m`) always extend the chart timeline to the current wall-clock `now` even when recent buckets have no new samples

## [v0.6.1-beta] - 2026-11-27

### Legacy Switch SNMP Fallback & UDP Poll Resilience
- [FIX] Added automatic 64-bit (`ifHCInOctets`/`ifHCOutOctets`) to 32-bit (`ifInOctets`/`ifOutOctets`) counter fallback in `snmpPoller.ts` when switches return `noSuchObject`, `noSuchInstance`, `endOfMibView`, or `noSuchName` (including per-interface hybrid fallback when only specific ports lack 64-bit counters)
- [FIX] Added automatic PDU batch-size downgrade (`24` -> `<= 10 OIDs` sequential PDUs) on `tooBig` / `genErr` or oversized-PDU timeouts for `DES-3200-10` and older switch firmware, caching `prefer32Bit` and `smallBatch` capabilities per host across 60s poll cycles
- [FIX] Hardened `Counter32` wrap-around calculation (`4294967296 - prev + curr` for `prev <= 4294967295`) and cleanly reset baselines when transitioning a host from 64-bit to 32-bit counters
- [FIX] Recorded `snmp_down` in `host_status_spans` (and populated `last_poll_error`) whenever an `UP` host with visible interfaces returns `0` valid port metric samples in a poll cycle so silent SNMP failures are never left blank
- [IMPROVEMENT] Configured SNMP polling sessions with `retries: 2` and `timeout: 1000` (`1s` per try) to recover single-packet UDP drops on busy core switches within the same poll slot

## [v0.6.0-beta] - 2026-11-26

### Cybersecurity Hardening & Fail2Ban Protection
- [SECURITY] Audited all SQLite queries, enforced `0600` database file permissions and `PRAGMA trusted_schema = OFF`, added `256 KiB` body limits, strict parameter/ID bounds, timing-safe secret comparisons (`crypto.timingSafeEqual`), ReDoS regex guards, XSS tooltip escaping, and strict HTTP security headers (`CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`)
- [NEW] Implemented Fail2Ban protection (`010_security_fail2ban.sql`) separating existing-user lockouts from unknown-username IP bans, with configurable thresholds, attempt reset window, CIDR/IP whitelist bypass, and automatic unbanning when whitelisted
- [NEW] Added RBAC-scoped `lockoutExempt` toggles and manual **Unblock User** actions in User Management (`Root > Superadmin > Admin > Operator`) plus **Blocked IPs** management in **Settings → Security & Fail2Ban**
- [NEW] Added asynchronous `[RTG]` Telegram and native TLS/STARTTLS SMTP Email security alerts with test alert buttons, masked secret storage, `.env` bootstrap, and bidirectional `.env` sync (localized in EN/UK/RU)
- [NEW] Added comprehensive security & Fail2Ban verification suite in `backend/src/verify.ts`

## [v0.5.3-beta] - 2026-11-26

### Poller Timing & SNMP Batching
- [FIX] Replaced drifting `setInterval` slot scheduling in `PollerScheduler` with self-correcting clock-aligned scheduling (`0s, 4s, ..., 44s`, leaving a `16s` safety margin before `:00s`) so late slots never spill across minute boundaries
- [FIX] Passed each slot's scheduled nominal minute timestamp (`Math.floor(scheduledSlotMs / 60000) * 60`) directly to `runSnmpPoll` and `metrics_1m` writes, eliminating periodic ~8-minute bucket-boundary drift and false `Interpolated (1m no data)` dots
- [IMPROVEMENT] Dispatched `sysUpTime.0` and chunked (`24 OIDs/PDU`) interface counter `snmpGet` batches concurrently via `Promise.all` so multi-port switches complete in a single round-trip

## [v0.5.2-beta] - 2026-11-26

### System Operations & UI
- [IMPROVEMENT] Added instant styled hover tooltips to **Sync Host Configs** and **Discover All UP Hosts** explaining each operation and expected duration (localized in UK/RU/EN)
- [IMPROVEMENT] Styled **Discover All UP Hosts** with a refined amber accent in both light and dark themes to distinguish it as a resource-intensive action

## [v0.5.1-beta] - 2026-11-26

### System Operations & UI
- [NEW] Added independent backend `TaskState` tracking (`sync` & `discover`) exposed in `GET /api/system/health` (`tasks: { sync, discover }`) and `POST /api/system/sync` / `POST /api/system/discover`
- [FIX] Fixed premature completion status and shared button spinners by tracking true worker completion, polling health every `2s` while active, and preserving running/spinner state across tab navigation
- [IMPROVEMENT] Added auto-dismissing (`10s`) completion/error banner with manual close button on the System page

## [v0.5.0-beta] - 2026-11-26

### Poller Architecture & Stability
- [IMPROVEMENT] Staggered ICMP and SNMP polling across 12 deterministic 5-second slots (`host.id % 12`) to eliminate single-burst CPU, UDP socket, and SQLite write spikes
- [FIX] Anchored 1-minute metric `bucketTs` to each poll slot's start timestamp (`Math.floor(slotStartMs / 60000) * 60`) instead of DB write completion, eliminating periodic bucket drift and phantom orange interpolated dots
- [IMPROVEMENT] Paced background auto-rediscovery of empty `UP` hosts to at most `2` hosts per cycle (oldest `last_discovery_at` first) and added periodic `PRAGMA wal_checkpoint(PASSIVE)` every `15m`

## [v0.4.6-beta] - 2026-11-25

### Security & Access Control
- [SECURITY] Added role-scoped self-password change lock (`canChangePassword`) via migration `009_user_password_lock.sql` and `PATCH /api/users/:id/password-policy`
- [NEW] Added Root Superadmin (`isRoot`) password complexity bypass for user creation, password resets, and self-password changes
- [NEW] Added `DELETE /api/system/events` and a Superadmin **Clear Events** button with confirmation in System view
- [IMPROVEMENT] Extended automatic `system_events` retention pruning to `90 days` in the hourly maintenance loop

## [v0.4.5-beta] - 2026-11-25

### Visualization & Discovery
- [NEW] Added ICMP-gated SNMP polling and `host_status_spans` tracking (`007_host_status_spans.sql`) with crisp `1.5px` `Host DOWN` (red) and `SNMP No Data` (orange) zero-lines
- [NEW] Added resizable sidebar width (`sidebarWidth`, max 1/3 viewport) persisted per user via `008_sidebar_width.sql`
- [FIX] Added D-Link enterprise MIB fallback (`1.3.6.1.4.1.171.10.134.2.1.1.100.2.1.3`) to read fiber (`(F)`) descriptions on disabled combo ports
- [FIX] Enabled free text selection and hover copy buttons in sidebar host/port lists and partial selection on port header badges

## [v0.4.4-beta] - 2026-11-25

### Poller & Dashboard
- [NEW] Added **Hosts Without SNMP Ints.** overview card and collapsible dashboard section with smooth scroll and text selection
- [NEW] Added live host config change detection (`getHostsDirSignature`) and configurable auto-rediscovery interval (`30s`–`2w`) in Settings
- [FIX] Added resilient `Promise.allSettled` MIB subtree walking with `maxRepetitions = 10` and `retries = 2` for D-Link `DGS-3000` switches
- [FIX] Fixed stuck `Loading chart...` state on 0-sample interfaces, short-range X-axis `HH:mm` ticks, and single-point chart rendering (`now-1m` / `now-2m`)

## [v0.4.3-beta] - 2026-11-24

### Time Range & Charts
- [NEW] Added per-user `Int. Points: ON/OFF` toggle (`006_show_interpolated_points.sql`) to show/hide orange interpolated `1m` markers
- [IMPROVEMENT] Preserved active time range across route navigation via `sessionStorage` and formatted `Now` offsets as `now-XXdYYhZZmWWs`
- [FIX] Eliminated false 1-minute bucket drift gaps by aligning `snmpPoller` timestamps to cycle start minute

## [v0.4.0-beta] - 2026-11-23

### Core Platform
- [NEW] Initial Router Traffic Grapher release: Fastify + SQLite WAL + React/uPlot traffic monitor with ICMP/SNMP worker, 5-tier rollups (`1m`–`1d`), Start Charts, MultiView, FTS5 port search, and UK/RU/EN localization
