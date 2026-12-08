<div align="center">

# NetTopo RTG

### Router Traffic Grapher

![Version](https://img.shields.io/badge/NetTopo%20RTG-v0.9.1--beta-emerald?style=for-the-badge)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-003B57?style=for-the-badge&logo=sqlite&logoColor=white)
![Docker Ready](https://img.shields.io/badge/Docker-Ready-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![License](https://img.shields.io/badge/License-Apache--2.0-blue?style=for-the-badge)

**Lightweight, high-performance self-hosted network traffic grapher and ICMP/SNMP monitoring platform.**

[English](./README.md) • [Українська](./README_UK.md) • [Changelog](./CHANGELOG.md)

<br />

![NetTopo RTG Interface](./docs/images/screenshot-main.png)

</div>

> [!IMPORTANT]
> **Public Beta Notice (`v0.9.1-beta`):** NetTopo RTG is under active development. Always keep regular backups of `./data/db` and `./data/hosts` before upgrading across beta releases.

---

## Overview & Live Demo

**NetTopo RTG** (`nettopo-rtg`) is a fast, self-hosted alternative to legacy MRTG/RTG and heavy enterprise pollers. It ingests read-only switch/router host config files, monitors ICMP availability with `fping`, polls SNMP interface traffic counters (`IN`/`OUT`), aggregates long-term time-series metrics in SQLite WAL, and renders responsive multi-port charts in a lightweight React + `uPlot` web interface inside a single memory-bounded Docker container.

- **Live Demo:** [https://rtg.syr4ok.top](https://rtg.syr4ok.top)

| Role | Username | Password | Capabilities |
| --- | --- | --- | --- |
| **SuperAdmin** | `superadmin` | `superadmin` | Full dashboard navigation, graphs, security/system views (destructive actions blocked in demo mode) |
| **Viewer** | `viewer` | `viewer` | Read-only operator view with pinned Start Charts and multi-host traffic exploration |

> [!NOTE]
> The public demo runs with `DEMO_MODE=true` on an isolated database (`nettopo-rtg-demo.sqlite`) seeded with synthetic topology (5 hosts, 20 interfaces, historical traffic metrics, outage spans, and Start Charts). Real ICMP/SNMP polling, user management mutations, password changes, secret reads, and destructive backup/restore actions are strictly disabled in demo mode.

---

## Key Capabilities

### Polling & Counter Engine
- **Isolated Multi-Threaded Poller:** Dedicated `worker_threads` scheduler (`PollerBridge`) with non-overlapping timers so UI/API requests never block polling cycles.
- **Parallel ICMP Reachability:** Uses native `fping` (`CAP_NET_RAW`) every 60 seconds; SNMP polling runs only for reachable (`UP`) hosts.
- **SNMP Discovery & 32/64-Bit Counter Math:** Auto-discovers interfaces across SNMPv1/v2c (`ifName`, `ifAlias`, `ifDescr`, `ifSpeed`, `ifOperStatus`) with `BigInt` 32/64-bit counter wrap-around handling, `sysUpTime` reboot detection, and spike guards.
- **Host Outage & Status Tracking:** Records outage spans (`host_down` / `snmp_down`) and exposes live host availability badges directly in the UI.

### Multi-Tier SQLite Storage & Search
- **Clustered Time-Series Rollups:** Automatic cascading aggregation across `1m`, `5m`, `30m`, `2h`, and `1d` retention tiers stored in `WITHOUT ROWID` clustered B-tree tables with automated pruning and `PRAGMA incremental_vacuum`.
- **Full-Text Port Search:** Fast `FTS5` trigram search across interface descriptions and port aliases (with `LIKE` fallback for short queries and full Cyrillic support).
- **1536 MB Memory Envelope:** Tuned SQLite WAL PRAGMAs (`cache_size=-65536` default / configurable `16–512` MB, `temp_store=MEMORY`, `mmap_size=0`, `synchronous=NORMAL`, `wal_autocheckpoint=0` with managed `2.5m` `PASSIVE` checkpoints + `>128 MB` `TRUNCATE` safety valve, `busy_timeout=15000`), configurable `10–15m` RAM write-coalescing buffer for `metrics_1m` + lazy `5–8m` `interface_poll_state` flushes with zero-delay merged chart reads, and V8 `--max-old-space-size=768`.

### Interactive Graphing & Navigation
- **`uPlot` Canvas Charts:** High-FPS interactive graphs with lazy `IntersectionObserver` mounting, synchronized crosshairs across stacked charts, drag-to-zoom, optional `Max` peak overlays, and classic MRTG IN/OUT legends.
- **Zabbix-Style Time Picker:** Relative time expressions (`now-1h`, `now-6h`, `now-7d`, `now/d`), quick presets, step navigation (`<` / `>`), `2x` zoom-out, zoom history, and auto-refresh.
- **Tree Sidebar, Start Charts & Multi-View:** Expandable **Host → Port** sidebar tree with mixed multi-host port checkboxes, customizable Start Charts home view (`/start`) with JSON export/import, and multi-port comparison grids (`/ports`, `/view`).
- **Mobile & PWA Ready:** Responsive layout with slide-over navigation drawer on small screens and installable web app manifest.

### Security, Alerting & Access Control
- **Strict RBAC:** Three-tier hierarchy (`superadmin` > `admin` > `operator`) protecting system settings, SNMP community strings, and root superadmin integrity.
- **Hardened Auth & Fail2Ban:** Argon2id password hashing, `HttpOnly; SameSite=Lax` JWT cookies with real-time `token_version` revocation, progressive user/IP brute-force lockouts, CIDR IP whitelist/blacklist, and strict HTTP security headers (CSP, `X-Frame-Options: DENY`).
- **Security Notifications:** Configurable Telegram Bot and SMTP email alerts (hot-reloaded from encrypted/database settings) for failed logins and user/IP blocks.

### Backups, Restore & White-Label Customization
- **WAL-Safe SQLite Backups:** Scheduled `sqlite3.backup()` snapshots into `./data/db-backups/` with configurable retention (`BACKUP_RETENTION_COUNT`), one-click **Backup Now**, and **Backup & Download**.
- **Safe Streaming GUI Restore:** Upload `.sqlite`/`.db` backups (streaming directly to disk without buffering in RAM, configurable `BACKUP_MAX_UPLOAD_MB` up to unlimited) or restore from stored snapshots with automatic schema validation, `pre_restore_*.sqlite` safety backups, blocking progress UI, and hot worker reload.
- **White-Label Branding & Localization:** Dynamic instance branding (`APP_NAME`, `APP_SHORT_TAG`, `APP_SUBTITLE`, `APP_AUTHOR`) and `.env`-driven UI localization (`ENABLED_LANGUAGES`, `DEFAULT_LANGUAGE` across `EN`, `UA`, `RU`).

---

## System Architecture & Minimum VM Requirements

NetTopo RTG packages the React static bundle, Fastify REST API, SQLite WAL engine, and `worker_threads` poller inside a single Node.js 22 Docker image (`node:22-bookworm-slim` + `fping`).

| Resource | Minimum | Recommended (50+ switches / 1,000+ ports) |
| --- | --- | --- |
| **OS** | Linux x86_64 / ARM64 (Debian 12, Ubuntu 22.04/24.04) | Linux x86_64 (Debian 12 / Ubuntu 24.04 LTS) |
| **vCPU** | 1 vCPU | 2+ vCPUs |
| **RAM** | 512 MB (up to ~100 hosts) | 1,536 – 2,048 MB (500+ hosts / OLT; default container limit in `compose.yaml` is 1536M) |
| **Storage** | 10 GB SSD | 20+ GB SSD (scales with SQLite DB + backups) |
| **Software** | Docker Engine 24+ & Docker Compose v2 | Docker Engine 26+ & Docker Compose v2 |

---

## Clean Installation Guide (Docker Compose)

### ⚡ Quick Start (Pre-built GHCR Image — No Git Clone Required)

Deploy `ghcr.io/andsyrovatko/s4k-nettopo-rtg:latest` directly into a clean directory without cloning the repository:

```bash
mkdir -p nettopo-rtg && cd nettopo-rtg
mkdir -p data/db data/db-backups data/hosts
curl -fsSLO https://raw.githubusercontent.com/andsyrovatko/s4k-nettopo-rtg/main/compose.yaml
curl -fsSLO https://raw.githubusercontent.com/andsyrovatko/s4k-nettopo-rtg/main/.env.example
cp .env.example .env && chmod 600 .env
```

Edit `.env` to set a strong `ADMIN_PASSWORD` and a random `JWT_SECRET` (`openssl rand -hex 32`), place your host files under `./data/hosts/<group>_switches/<hostname>` (see Step 4 below, or set `DEMO_MODE=true` for synthetic data), then launch:

```bash
docker compose up -d
```

Open `http://<server-ip>:3000` in your browser. To update to the latest image later:

```bash
docker compose pull && docker compose up -d
```

---

### Full Step-by-Step Setup

#### Step 1: Install Docker & Docker Compose

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
docker --version && docker compose version
```

#### Step 2: Clone the Repository (Optional — Source Builds Only)

If you plan to build from source instead of using the pre-built GHCR image:

```bash
git clone https://github.com/andsyrovatko/s4k-nettopo-rtg.git nettopo-rtg
cd nettopo-rtg
```

#### Step 3: Configure `.env`

Copy the sample environment file and customize secrets, branding, localization, and backup policy:

```bash
cp .env.example .env
chmod 600 .env
```

Generate a strong `JWT_SECRET` (at least 32 characters):

```bash
openssl rand -hex 32
```

Key settings in `.env`:

```env
# Instance Branding
APP_NAME="Router Traffic Grapher"
APP_SHORT_TAG="RTG"
APP_SUBTITLE="Network Interface Monitoring"
APP_AUTHOR="by S4K"

# UI Localization (supported: EN, UA, RU; leave empty to enable all)
ENABLED_LANGUAGES="EN,UA,RU"
DEFAULT_LANGUAGE="EN"

# Initial Superadmin & JWT Authentication
ADMIN_USER="superadmin"
ADMIN_PASSWORD="change_me_strong_password"
JWT_SECRET="replace_with_openssl_rand_hex_32_output"

# Paths & Polling
HOSTS_HOST_PATH=./data/hosts
SNMP_CONCURRENCY=20
COOKIE_SECURE=false

# Automated WAL-Safe Backups
BACKUP_ENABLED=true
BACKUP_INTERVAL_HOURS=24
BACKUP_RETENTION_COUNT=7
BACKUP_DIR=/app/data/db-backups
BACKUP_MAX_UPLOAD_MB=4096

# Demo Mode (keep false in production)
DEMO_MODE=false
```

> [!WARNING]
> If `ADMIN_USER` or `ADMIN_PASSWORD` are left empty on initial startup (when the database has no users yet), NetTopo RTG bootstraps default credentials **`superadmin` / `superadmin`**. Always set a strong password in `.env` or change it immediately after your first login in production. Existing user passwords are never overwritten on restart when `DEMO_MODE=false`.

### Step 4: Equipment Host Files (`data/hosts`)

Place Nagios-compatible switch/router host files inside `./data/hosts/<group>_switches/<hostname>` (mounted read-only into `/app/data/hosts`):

```bash
mkdir -p data/hosts/core_switches
cat <<'EOF' > data/hosts/core_switches/sw-core-01
HOST_IP="192.0.2.10"
HOST_SNMP_COMMUNITY="public_ro"
HOST_SNMP_VERSION="2"
HOST_SNMP_COUNTER_BITS="64"
EOF
```

- Directory name `<group>_switches` automatically becomes the sidebar group `<group>`.
- Supported keys: `HOST_IP`, `HOST_SNMP_COMMUNITY`, `HOST_SNMP_VERSION` (`1` or `2`), `HOST_SNMP_COUNTER_BITS` (`32` or `64`), `HOST_NAGIOS_CONTACT_GROUPS`, and `DISABLE_INTERFACE_INFO_VIA_SNMP=yes` (excludes host from polling).
- Hidden/backup files (`.*`, `*.bak`, `*.swp`, `*.tmp`, `*~`) are ignored automatically.

### Step 5: Network Setup

`compose.yaml` runs the `nettopo-rtg` service on bridge network `br-ntr` and publishes port `3000:3000` by default for direct HTTP access (`http://<server-ip>:3000`).

If you run behind **Nginx Proxy Manager** or another reverse proxy on an external Docker network (e.g., `br-npm`), create a gitignored `compose.override.yaml`:

```yaml
services:
  nettopo-rtg:
    ports: !reset []
    networks:
      - br-ntr
      - br-npm

networks:
  br-npm:
    external: true
    name: br-npm
```

Set `COOKIE_SECURE=true` in `.env` once HTTPS is enabled on your reverse proxy.

### Step 6: Launch (Pre-Built GHCR Image — Recommended)

By default, `compose.yaml` pulls the pre-built multi-arch image (`ghcr.io/andsyrovatko/s4k-nettopo-rtg:latest`), so no local compilation is required:

```bash
docker compose up -d
```

#### Alternative: Building from Source

If you prefer to build the image locally instead of pulling from GHCR, add `build:` and a local `image:` tag in `compose.override.yaml`:

```yaml
services:
  nettopo-rtg:
    image: nettopo-rtg:local
    build:
      context: .
      dockerfile: Dockerfile
```

Then build and start the container:

```bash
docker compose up -d --build
```

Verify the container healthcheck and logs:

```bash
docker compose ps
docker exec nettopo-rtg node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(console.log)"
```

Expected status is `"status":"ok"` and `"db":"connected"`.

---

## Backup & Maintenance

### Automated WAL-Safe Backups & GUI Restore

- **Automated Snapshots:** When `BACKUP_ENABLED=true`, NetTopo RTG creates WAL-consistent SQLite snapshots via `sqlite3.backup()` in `./data/db-backups/` every `BACKUP_INTERVAL_HOURS` hours and keeps the latest `BACKUP_RETENTION_COUNT` backups.
- **On-Demand & Download:** In **Settings → Database Backups & Restore** (`superadmin` only), use **Backup Now** to create a server-side snapshot or **Backup & Download** to generate and download a verified `.sqlite` snapshot.
- **Safe GUI Restore:** Uploading a `.sqlite`/`.db` file (streaming upload up to `BACKUP_MAX_UPLOAD_MB` MB; `0` = unlimited) or restoring a stored snapshot automatically validates SQLite integrity and required schema tables, creates a `pre_restore_*.sqlite` safety snapshot of the active DB, atomically swaps the live database, and reloads the polling worker cleanly.

### Cold Archive Backup (Host CLI)

To snapshot configuration and database files together when stopped:

```bash
docker compose down
tar -czf nettopo-rtg-backup-$(date +%F).tar.gz .env compose.override.yaml data/
docker compose up -d
```

### Updating to a Newer Version

**Pre-built GHCR image (default):**

```bash
docker compose pull && docker compose up -d
```

**Source builds (`compose.override.yaml` with `build:`):**

```bash
git pull
docker compose up -d --build
```

### Factory Reset

> [!WARNING]
> Factory reset permanently deletes all collected metrics, user accounts, and stored backups. Back up `.env` and `data/` before running these commands if you need to recover historical data.

```bash
docker compose down
rm -rf data/db/* data/db-backups/*
docker compose up -d
```

---

## License

Licensed under the **Apache License 2.0** — see [LICENSE](./LICENSE) for details.

Copyright 2026 Andrii Syrovatko (S4K)
