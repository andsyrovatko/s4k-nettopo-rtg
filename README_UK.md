<div align="center">

# NetTopo RTG

### Router Traffic Grapher

![Version](https://img.shields.io/badge/NetTopo%20RTG-v0.9.1--beta-emerald?style=for-the-badge)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![SQLite WAL](https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-003B57?style=for-the-badge&logo=sqlite&logoColor=white)
![Docker Ready](https://img.shields.io/badge/Docker-Ready-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![License](https://img.shields.io/badge/License-Apache--2.0-blue?style=for-the-badge)

**Легковагова, високопродуктивна self-hosted платформа для побудови графіків мережевого трафіку та ICMP/SNMP-моніторингу.**

[English](./README.md) • [Українська](./README_UK.md) • [Зміни](./CHANGELOG.uk.md)

<br />

![Інтерфейс NetTopo RTG](./docs/images/screenshot-main.png)

</div>

> [!IMPORTANT]
> **Повідомлення про публічну бета-версію (`v0.9.1-beta`):** NetTopo RTG активно розвивається. Завжди створюйте резервні копії `./data/db` та `./data/hosts` перед оновленням між бета-релізами.

---

## Огляд та жива демо-версія

**NetTopo RTG** (`nettopo-rtg`) — це швидка self-hosted альтернатива застарілим MRTG/RTG та важким корпоративним системам опитування. Платформа зчитує конфігураційні файли комутаторів і маршрутизаторів у режимі лише для читання, перевіряє доступність вузлів по ICMP через `fping`, збирає лічильники трафіку інтерфейсів (`IN`/`OUT`) по SNMP, агрегує історичні часові ряди в SQLite WAL і будує швидкі інтерактивні графіки у веб-інтерфейсі React + `uPlot` в межах одного контейнера з жорстким лімітом пам'яті.

- **Живе демо:** [https://rtg.syr4ok.top](https://rtg.syr4ok.top)

| Роль | Логін | Пароль | Можливості |
| --- | --- | --- | --- |
| **SuperAdmin** | `superadmin` | `superadmin` | Повна навігація, графіки, перегляд розділів безпеки/системи (деструктивні дії заблоковані в демо-режимі) |
| **Viewer** | `viewer` | `viewer` | Операторський доступ лише для читання з закріпленими стартовими графіками та мультивідом портів |

> [!NOTE]
> Публічне демо працює з `DEMO_MODE=true` в ізольованій базі даних (`nettopo-rtg-demo.sqlite`) на синтетичній топології (5 хостів, 20 інтерфейсів, історичні метрики, інтервали простою та стартові графіки). Реальне ICMP/SNMP-опитування, керування користувачами, зміна паролів, перегляд секретів і деструктивні дії резервного копіювання/відновлення в демо-режимі вимкнені.

---

## Основні можливості

### Рушій опитування та лічильників
- **Ізольований багатопотоковий поллер:** Окремий потік `worker_threads` (`PollerBridge`) з неперекривними таймерами, щоб запити до UI/API ніколи не блокували цикли опитування.
- **Паралельна ICMP-перевірка:** Нативний `fping` (`CAP_NET_RAW`) кожні 60 секунд; SNMP-опитування виконується лише для доступних (`UP`) пристроїв.
- **SNMP Discovery та 32/64-бітна арифметика лічильників:** Автовиявлення інтерфейсів по SNMPv1/v2c (`ifName`, `ifAlias`, `ifDescr`, `ifSpeed`, `ifOperStatus`) з коректною обробкою переповнення 32/64-бітних лічильників (`BigInt`), виявленням перезавантаження через `sysUpTime` та фільтром аномальних сплесків.
- **Облік простоїв і статусів:** Фіксація вікон недоступності (`host_down` / `snmp_down`) та індикатори стану хостів/портів у реальному часі.

### Багаторівневе сховище SQLite WAL і пошук
- **Каскадна агрегація часових рядів:** Автоматичне згортання метрик на рівні `1m`, `5m`, `30m`, `2h` і `1d` у кластеризованих B-деревах `WITHOUT ROWID` з автоочищенням та `PRAGMA incremental_vacuum`.
- **Повнотекстовий пошук портів:** Швидкий індекс `FTS5` (`trigram`) за описами портів і `ifAlias` (із `LIKE`-резервом для коротких запитів і повною підтримкою кирилиці).
- **Оптимізація під 1536 МБ RAM:** Тюнінг SQLite WAL (`cache_size=-65536` типово / налаштовується `16–512` МБ, `temp_store=MEMORY`, `mmap_size=0`, `synchronous=NORMAL`, `wal_autocheckpoint=0` із керованими `PASSIVE`-чекпоїнтами кожні `2.5` хв і запобіжником `TRUNCATE > 128 МБ`, `busy_timeout=15000`), буфер коалесценції записів `metrics_1m` у RAM на `10–15` хв із відкладеним скиданням `interface_poll_state` (`5–8` хв) і живим об'єднаним читанням графіків без затримок, а також ліміт V8 `--max-old-space-size=768`.

### Інтерактивні графіки та навігація
- **Canvas-графіки `uPlot`:** Плавна візуалізація з лінивим монтуванням (`IntersectionObserver`), синхронізованим перехрестям, виділенням діапазону для зуму, перемикачем оверлею піків `Max` і класичною легендою MRTG.
- **Панель часу у стилі Zabbix:** Відносні вирази (`now-1h`, `now-6h`, `now-7d`, `now/d`), швидкі пресети, кроки `<` / `>`, масштабування `2x`, історія зуму та автооновлення.
- **Дерево Хост → Порт, стартові графіки та Multi-View:** Розгортане дерево інтерфейсів у бічній панелі зі змішаним вибором портів різних хостів, налаштовувана стартова панель `/start` (з JSON-експортом/імпортом) і мульти-сітка графіків (`/ports`, `/view`).
- **Адаптивний мобільний інтерфейс і PWA:** Висувна бічна панель на мобільних пристроях, маніфест веб-застосунку та Service Worker.

### Безпека, сповіщення та контроль доступу
- **Сувора ієрархія RBAC:** Три рівні прав (`superadmin` > `admin` > `operator`) із захистом системних налаштувань, SNMP community та кореневого `superadmin`.
- **Захищена автентифікація та Fail2Ban:** Хешування паролів `Argon2id`, `HttpOnly; SameSite=Lax` JWT-cookie з миттєвим відкликанням через `token_version`, прогресивне блокування користувачів/IP від брутфорсу, CIDR білі/чорні списки та HTTP-заголовки безпеки (CSP, `X-Frame-Options: DENY`).
- **Сповіщення безпеки:** Налаштовувані Telegram-бот та SMTP email-сповіщення (з гарячим перезавантаженням із бази) про невдалі входи та блокування.

### Резервне копіювання, відновлення та брендинг
- **WAL-безпечні бекапи SQLite:** Планове створення консистентних знімків `sqlite3.backup()` у `./data/db-backups/` із ротацією (`BACKUP_RETENTION_COUNT`), кнопками **Backup Now** і **Backup & Download**.
- **Безпечне потокове відновлення через GUI:** Завантаження `.sqlite`/`.db` (прямий потік на диск без буферизації в RAM, ліміт `BACKUP_MAX_UPLOAD_MB` аж до необмеженого) або вибір із збережених копій з перевіркою цілісності й схеми, автоматичним страховим знімком `pre_restore_*.sqlite`, блокуючим модальним індикатором і безшовним перезапуском воркера.
- **White-Label брендинг і локалізація:** Повне керування назвою інстансу (`APP_NAME`, `APP_SHORT_TAG`, `APP_SUBTITLE`, `APP_AUTHOR`) та мовами інтерфейсу через `.env` (`ENABLED_LANGUAGES`, `DEFAULT_LANGUAGE` серед `EN`, `UA`, `RU`).

---

## Архітектура та мінімальні вимоги до VM

NetTopo RTG об'єднує статику React, REST API на Fastify, рушій SQLite WAL та потік опитування `worker_threads` в одному Docker-образі на базі `node:22-bookworm-slim` з `fping`.

| Ресурс | Мінімальні вимоги | Рекомендовано (50+ комутаторів / 1 000+ портів) |
| --- | --- | --- |
| **ОС** | Linux x86_64 / ARM64 (Debian 12, Ubuntu 22.04/24.04) | Linux x86_64 (Debian 12 / Ubuntu 24.04 LTS) |
| **vCPU** | 1 vCPU | 2+ vCPU |
| **RAM** | 512 МБ (до 100 хостів) | 1 536 – 2 048 МБ (500+ хостів / OLT; дефолтний ліміт у `compose.yaml` — 1536M) |
| **Диск** | 10 ГБ SSD | 20+ ГБ SSD (залежить від обсягу бази та бекапів) |
| **ПЗ** | Docker Engine 24+ та Docker Compose v2 | Docker Engine 26+ та Docker Compose v2 |

---

## Чиста інсталяція (Docker Compose)

### ⚡ Швидкий старт (готовий образ GHCR — без `git clone`)

Розгорніть `ghcr.io/andsyrovatko/s4k-nettopo-rtg:latest` напряму в чистій директорії без клонування репозиторію:

```bash
mkdir -p nettopo-rtg && cd nettopo-rtg
mkdir -p data/db data/db-backups data/hosts
curl -fsSLO https://raw.githubusercontent.com/andsyrovatko/s4k-nettopo-rtg/main/compose.yaml
curl -fsSLO https://raw.githubusercontent.com/andsyrovatko/s4k-nettopo-rtg/main/.env.example
cp .env.example .env && chmod 600 .env
```

Відредагуйте `.env`, щоб задати надійний `ADMIN_PASSWORD` та випадковий `JWT_SECRET` (`openssl rand -hex 32`), розмістіть файли хостів у `./data/hosts/<group>_switches/<hostname>` (див. Крок 4 нижче або встановіть `DEMO_MODE=true` для синтетичних даних) і запустіть контейнер:

```bash
docker compose up -d
```

Відкрийте `http://<server-ip>:3000` у браузері. Для подальшого оновлення до найновішого образу:

```bash
docker compose pull && docker compose up -d
```

---

### Повна покрокова інсталяція

#### Крок 1: Встановіть Docker та Docker Compose

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
docker --version && docker compose version
```

#### Крок 2: Клонуйте репозиторій (опціонально — лише для збірки з вихідного коду)

Якщо ви плануєте збирати образ із вихідного коду замість використання готового образу GHCR:

```bash
git clone https://github.com/andsyrovatko/s4k-nettopo-rtg.git nettopo-rtg
cd nettopo-rtg
```

#### Крок 3: Налаштуйте `.env`

Скопіюйте шаблон і налаштуйте секрети, брендинг, локалізацію та політику бекапів:

```bash
cp .env.example .env
chmod 600 .env
```

Згенеруйте надійний `JWT_SECRET` (щонайменше 32 символи):

```bash
openssl rand -hex 32
```

Основні параметри в `.env`:

```env
# Брендинг інстансу
APP_NAME="Router Traffic Grapher"
APP_SHORT_TAG="RTG"
APP_SUBTITLE="Network Interface Monitoring"
APP_AUTHOR="by S4K"

# Локалізація інтерфейсу (підтримуються: EN, UA, RU; порожньо = увімкнути всі)
ENABLED_LANGUAGES="EN,UA,RU"
DEFAULT_LANGUAGE="EN"

# Початковий суперадмін і JWT
ADMIN_USER="superadmin"
ADMIN_PASSWORD="change_me_strong_password"
JWT_SECRET="replace_with_openssl_rand_hex_32_output"

# Шляхи та опитування
HOSTS_HOST_PATH=./data/hosts
SNMP_CONCURRENCY=20
COOKIE_SECURE=false

# Автоматичні WAL-безпечні бекапи
BACKUP_ENABLED=true
BACKUP_INTERVAL_HOURS=24
BACKUP_RETENTION_COUNT=7
BACKUP_DIR=/app/data/db-backups
BACKUP_MAX_UPLOAD_MB=4096

# Демо-режим (у продакшені залиште false)
DEMO_MODE=false
```

> [!WARNING]
> Якщо `ADMIN_USER` або `ADMIN_PASSWORD` залишити порожніми при першому запуску (коли в базі ще немає жодного користувача), NetTopo RTG створить початкові облікові дані **`superadmin` / `superadmin`**. Обов'язково вкажіть надійний пароль у `.env` або змініть його одразу після першого входу. При `DEMO_MODE=false` паролі існуючих користувачів ніколи не перезаписуються при перезапуску.

### Крок 4: Конфігураційні файли обладнання (`data/hosts`)

Розмістіть Nagios-сумісні файли комутаторів і маршрутизаторів у `./data/hosts/<group>_switches/<hostname>` (монтуються лише для читання в `/app/data/hosts`):

```bash
mkdir -p data/hosts/core_switches
cat <<'EOF' > data/hosts/core_switches/sw-core-01
HOST_IP="192.0.2.10"
HOST_SNMP_COMMUNITY="public_ro"
HOST_SNMP_VERSION="2"
HOST_SNMP_COUNTER_BITS="64"
EOF
```

- Назва каталогу `<group>_switches` автоматично перетворюється на групу `<group>` у бічній панелі.
- Підтримувані ключі: `HOST_IP`, `HOST_SNMP_COMMUNITY`, `HOST_SNMP_VERSION` (`1` або `2`), `HOST_SNMP_COUNTER_BITS` (`32` або `64`), `HOST_NAGIOS_CONTACT_GROUPS` та `DISABLE_INTERFACE_INFO_VIA_SNMP=yes` (виключає хост з опитування).
- Приховані та тимчасові файли (`.*`, `*.bak`, `*.swp`, `*.tmp`, `*~`) ігноруються.

### Крок 5: Налаштування мережі

За замовчуванням `compose.yaml` запускає сервіс `nettopo-rtg` у bridge-мережі `br-ntr` і публікує порт `3000:3000` для прямого доступу (`http://<server-ip>:3000`).

Якщо сервіс працює за **Nginx Proxy Manager** або іншим reverse proxy у зовнішній Docker-мережі (наприклад, `br-npm`), створіть ігнорований git-ом файл `compose.override.yaml`:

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

Після налаштування HTTPS на reverse proxy встановіть `COOKIE_SECURE=true` у `.env`.

### Крок 6: Запуск (готовий образ GHCR — рекомендовано)

За замовчуванням `compose.yaml` завантажує готовий мультиархітектурний образ (`ghcr.io/andsyrovatko/s4k-nettopo-rtg:latest`), тому локальна збірка не потрібна:

```bash
docker compose up -d
```

#### Альтернатива: збірка з вихідного коду

Якщо ви бажаєте зібрати образ локально замість завантаження з GHCR, додайте секцію `build:` та локальний тег `image:` у `compose.override.yaml`:

```yaml
services:
  nettopo-rtg:
    image: nettopo-rtg:local
    build:
      context: .
      dockerfile: Dockerfile
```

Після цього зберіть та запустіть контейнер:

```bash
docker compose up -d --build
```

Перевірте стан контейнера та healthcheck:

```bash
docker compose ps
docker exec nettopo-rtg node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(console.log)"
```

Очікувана відповідь містить `"status":"ok"` та `"db":"connected"`.

---

## Резервне копіювання та обслуговування

### Автоматичні WAL-бекапи та відновлення через GUI

- **Планові знімки:** Коли `BACKUP_ENABLED=true`, NetTopo RTG створює консистентні знімки бази через `sqlite3.backup()` у `./data/db-backups/` кожні `BACKUP_INTERVAL_HOURS` годин і зберігає останні `BACKUP_RETENTION_COUNT` копій.
- **Ручне створення та завантаження:** У розділі **Налаштування → Резервні копії та відновлення БД** (лише `superadmin`) доступні кнопки **Створити бекап** та **Створити і завантажити**.
- **Безпечне відновлення через GUI:** Завантаження файлу `.sqlite`/`.db` (потоковий запис на диск без буферизації в RAM, обмеження `BACKUP_MAX_UPLOAD_MB` МБ; `0` = без обмежень) або відновлення зі збереженої копії автоматично перевіряє цілісність і схему БД, створює страховий знімок `pre_restore_*.sqlite` поточної бази, атомарно замінює активну БД і перезапускає воркер опитування.

### Холодне архівування (CLI на хості)

Щоб заархівувати конфігурацію та базу даних разом при зупиненому контейнері:

```bash
docker compose down
tar -czf nettopo-rtg-backup-$(date +%F).tar.gz .env compose.override.yaml data/
docker compose up -d
```

### Оновлення до нової версії

**Готовий образ GHCR (за замовчуванням):**

```bash
docker compose pull && docker compose up -d
```

**Збірка з вихідного коду (`compose.override.yaml` із `build:`):**

```bash
git pull
docker compose up -d --build
```

### Скидання до початкового стану (Factory Reset)

> [!WARNING]
> Повне скидання назавжди видаляє всі зібрані метрики, облікові записи користувачів та збережені резервні копії. Перед виконанням зробіть резервну копію `.env` і `data/`, якщо потрібно зберегти історію.

```bash
docker compose down
rm -rf data/db/* data/db-backups/*
docker compose up -d
```

---

## Ліцензія

Поширюється за умовами ліцензії **Apache License 2.0** — див. [LICENSE](./LICENSE).

Copyright 2026 Andrii Syrovatko (S4K)
