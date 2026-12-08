import './testEnv.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type {
  BlockedIpDto,
  LoginLockoutMetaDto,
  NotificationSettingsDto,
  SecuritySettingsDto,
  StartChartsExportPayloadDto,
  StartChartsImportSummaryDto,
  UserDto,
} from '@nettopo-rtg/shared';
import { loadConfig } from './config.js';
import { closeDb, openDatabase } from './db/connection.js';
import { runMigrations } from './db/migrate.js';
import { seedInitialSuperadmin } from './auth/seed.js';
import { AUTH_COOKIE_NAME } from './auth/jwt.js';
import { buildApp } from './app.js';
import {
  buildFailedLoginAlert,
  buildIpBlockedAlert,
  buildUserBlockedAlert,
  isExternalNotificationsDisabled,
  setAlertCaptureSink,
  type DispatchedAlertRecord,
} from './security/alerts.js';
import { ipMatchesEntry, isValidIpOrCidr } from './security/ipUtils.js';
import { sendSmtpMail } from './security/smtpClient.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const item of list) {
    if (item.startsWith(`${AUTH_COOKIE_NAME}=`)) {
      return item.split(';')[0]!;
    }
  }
  throw new Error('Auth cookie was not set in response');
}

async function runMockSmtpTest(): Promise<void> {
  let receivedData = '';
  const server = net.createServer((socket) => {
    socket.write('220 mock-smtp.local ESMTP\r\n');
    let inData = false;
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (inData) {
        receivedData += chunk.toString('utf8');
        if (buf.includes('\r\n.\r\n')) {
          inData = false;
          buf = '';
          socket.write('250 2.0.0 OK queued\r\n');
        }
        return;
      }
      while (buf.includes('\r\n')) {
        const idx = buf.indexOf('\r\n');
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write('250-mock-smtp.local\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          socket.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM:') || upper.startsWith('RCPT TO:')) {
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          break;
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        }
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;

  try {
    await sendSmtpMail({
      host: '127.0.0.1',
      port: address.port,
      secure: false,
      user: 'alerts@example.com',
      pass: 'super-secret',
      from: 'RTG <alerts@example.com>',
      to: 'soc@example.com',
      subject: '[RTG]: 🚫 User Blocked!',
      text: 'Plain test body',
      html: '<p>HTML test body</p>',
    });
    assert.ok(receivedData.includes('MIME-Version: 1.0'), 'SMTP message must be MIME formatted');
    assert.ok(receivedData.includes('multipart/alternative'), 'SMTP message must contain multipart/alternative');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runSecurityVerification(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-rtg-sec-verify-'));
  const dbPath = path.join(tempDir, 'verify.sqlite');
  const envFilePath = path.join(tempDir, '.env');
  fs.writeFileSync(envFilePath, 'ADMIN_USER="rootadmin"\n', { mode: 0o600 });

  const db = openDatabase(dbPath);
  const config = loadConfig({
    ...process.env,
    DB_PATH: dbPath,
    ENV_FILE_PATH: envFilePath,
    ADMIN_USER: 'rootadmin',
    ADMIN_PASSWORD: 'RootPassword123!',
    JWT_SECRET: 'security-verify-secret-key-at-least-32-chars',
    COOKIE_SECURE: 'false',
  });

  runMigrations(db);
  await seedInitialSuperadmin(db, config);
  const app = await buildApp(db, config, { logger: false, serveStatic: false });

  const capturedAlerts: DispatchedAlertRecord[] = [];
  setAlertCaptureSink((record) => {
    capturedAlerts.push(record);
  });

  try {
    assert.equal(isExternalNotificationsDisabled(), true, 'External notifications must be disabled in test runs');
    const initialNotifRow = db
      .prepare("SELECT value FROM app_settings WHERE key = 'security_notifications'")
      .get() as { value: string } | undefined;
    assert.ok(initialNotifRow, 'Bootstrapped notification settings row should exist');
    const initialNotifParsed = JSON.parse(initialNotifRow.value) as {
      telegramEnabled: boolean;
      smtpEnabled: boolean;
    };
    assert.equal(initialNotifParsed.telegramEnabled, false, 'Test bootstrap must keep telegramEnabled=false');
    assert.equal(initialNotifParsed.smtpEnabled, false, 'Test bootstrap must keep smtpEnabled=false');
    // 1. SQLite DB file permissions (0600)
    const dbStat = fs.statSync(dbPath);
    assert.equal(dbStat.mode & 0o777, 0o600, 'SQLite DB file mode must be 0600');

    // 2. Security HTTP headers & public branding endpoint check
    const healthRes = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(healthRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(healthRes.headers['x-frame-options'], 'DENY');
    assert.equal(healthRes.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    assert.ok(
      typeof healthRes.headers['content-security-policy'] === 'string' &&
        healthRes.headers['content-security-policy'].includes("frame-ancestors 'none'"),
      'CSP header must restrict frame-ancestors',
    );
    const brandingRes = await app.inject({ method: 'GET', url: '/api/branding' });
    assert.equal(brandingRes.statusCode, 200);
    assert.equal((brandingRes.json() as { appShortTag: string }).appShortTag, 'RTG');

    // 3. CIDR & IP utility verification
    assert.equal(isValidIpOrCidr('192.0.2.0/24'), true);
    assert.equal(isValidIpOrCidr('192.168.0.0/16'), true);
    assert.equal(isValidIpOrCidr('999.1.1.1/24'), false);
    assert.equal(ipMatchesEntry('192.0.2.42', '192.0.2.0/24'), true);
    assert.equal(ipMatchesEntry('198.51.100.42', '192.0.2.0/24'), false);

    // 4. Alert template exact verification
    const failedAlert = buildFailedLoginAlert({
      username: 'alice',
      clientIp: '203.0.113.5',
      attempt: 3,
      maxAttempts: 5,
      tsSec: 1700000000,
    });
    assert.equal(failedAlert.subject, '[RTG]: ❌ Unsuccessful login request!');
    assert.ok(failedAlert.text.includes('👤 Login: alice'));
    assert.ok(failedAlert.text.includes('⚠️ Attempt: 3/5'));

    const userBlockedAlert = buildUserBlockedAlert({
      username: 'alice',
      clientIp: '203.0.113.5',
      maxAttempts: 5,
      durationMinutes: 60,
      tsSec: 1700000000,
    });
    assert.equal(userBlockedAlert.subject, '[RTG]: 🚫 User Blocked!');
    assert.ok(userBlockedAlert.text.includes('⚠️ Attempt: 5/5 (User Blocked)'));
    assert.ok(userBlockedAlert.text.includes('⏳ Duration: 60 minutes'));

    const ipBlockedAlert = buildIpBlockedAlert({
      clientIp: '203.0.113.9',
      username: 'ghost',
      maxAttempts: 5,
      durationMinutes: 60,
      tsSec: 1700000000,
    });
    assert.equal(ipBlockedAlert.subject, '[RTG]: 🚫 IP Address Blocked!');
    assert.ok(ipBlockedAlert.text.includes('👤 Tried Login: ghost'));
    assert.ok(ipBlockedAlert.text.includes('⚠️ Reason: 5/5 failed attempts (fail2ban)'));

    await runMockSmtpTest();

    // 5. Authenticate root superadmin and create hierarchy users (super2, adm1, op1, op2)
    const rootLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '127.0.0.1' },
      payload: { username: 'rootadmin', password: 'RootPassword123!' },
    });
    assert.equal(rootLogin.statusCode, 200);
    const rootCookie = extractCookie(rootLogin.headers['set-cookie']);

    const createUser = async (username: string, password: string, role: string): Promise<UserDto> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/users',
        headers: { cookie: rootCookie },
        payload: { username, password, role },
      });
      assert.equal(res.statusCode, 201);
      return (res.json() as { user: UserDto }).user;
    };

    const super2 = await createUser('super2', 'SuperTwo123!', 'superadmin');
    const adm1 = await createUser('adm1', 'AdminOne123!', 'admin');
    const op1 = await createUser('op1', 'OperatorOne123!', 'operator');
    const op2 = await createUser('op2', 'OperatorTwo123!', 'operator');

    const loginAs = async (username: string, password: string, ip = '10.0.0.1') => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': ip },
        payload: { username, password },
      });
      assert.equal(res.statusCode, 200);
      return extractCookie(res.headers['set-cookie']);
    };

    const super2Cookie = await loginAs('super2', 'SuperTwo123!');
    const adm1Cookie = await loginAs('adm1', 'AdminOne123!');
    const op1Cookie = await loginAs('op1', 'OperatorOne123!');

    // 6. SQLi, oversized payload, ReDoS, and strict parameter validation
    const sqliLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.50' },
      payload: { username: "' OR 1=1 --", password: "' OR '1'='1" },
    });
    assert.equal(sqliLogin.statusCode, 401);

    const sqliHostId = await app.inject({
      method: 'GET',
      url: '/api/hosts/1%20OR%201=1',
      headers: { cookie: rootCookie },
    });
    assert.equal(sqliHostId.statusCode, 400);

    const sqliPorts = await app.inject({
      method: 'GET',
      url: '/api/ports?ids=1,2,3%20DROP%20TABLE%20users',
      headers: { cookie: rootCookie },
    });
    assert.equal(sqliPorts.statusCode, 400);

    const sqliSearch = await app.inject({
      method: 'GET',
      url: `/api/search?q=${encodeURIComponent('a" OR 1=1; DROP TABLE hosts;--')}`,
      headers: { cookie: rootCookie },
    });
    assert.equal(sqliSearch.statusCode, 200);

    const oversizedBody = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'op1', password: 'A'.repeat(300 * 1024) },
    });
    assert.equal(oversizedBody.statusCode, 413, 'Oversized payload >256KiB must return 413');

    const redosSave = await app.inject({
      method: 'PUT',
      url: '/api/settings/ignored-interfaces',
      headers: { cookie: rootCookie },
      payload: { patterns: ['(a+)+$'] },
    });
    assert.equal(redosSave.statusCode, 400, 'ReDoS nested quantifier regex must be rejected');

    // 7. RBAC enforcement on security/notification settings & user lockout controls
    for (const cookie of [adm1Cookie, op1Cookie]) {
      const r1 = await app.inject({
        method: 'GET',
        url: '/api/settings/security',
        headers: { cookie },
      });
      assert.equal(r1.statusCode, 403, 'Only superadmin may read security settings');

      const r2 = await app.inject({
        method: 'GET',
        url: '/api/settings/notifications',
        headers: { cookie },
      });
      assert.equal(r2.statusCode, 403, 'Only superadmin may read notification settings');
    }

    // Admin cannot exempt/unblock Admin or Superadmin, but CAN manage Operator
    const admToggleSuper2 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${super2.id}/lockout-exempt`,
      headers: { cookie: adm1Cookie },
      payload: { lockoutExempt: true },
    });
    assert.equal(admToggleSuper2.statusCode, 403);

    const admToggleAdm1 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${adm1.id}/lockout-exempt`,
      headers: { cookie: adm1Cookie },
      payload: { lockoutExempt: true },
    });
    assert.equal(admToggleAdm1.statusCode, 403);

    const admToggleOp2 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${op2.id}/lockout-exempt`,
      headers: { cookie: adm1Cookie },
      payload: { lockoutExempt: true },
    });
    assert.equal(admToggleOp2.statusCode, 200);
    assert.equal((admToggleOp2.json() as { user: UserDto }).user.lockoutExempt, true);

    // Superadmin (non-root) can manage Admin & Operator, NOT another Superadmin or Root
    const super2ToggleAdm1 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${adm1.id}/lockout-exempt`,
      headers: { cookie: super2Cookie },
      payload: { lockoutExempt: true },
    });
    assert.equal(super2ToggleAdm1.statusCode, 200);

    const super2ToggleOp2 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${op2.id}/lockout-exempt`,
      headers: { cookie: super2Cookie },
      payload: { lockoutExempt: false },
    });
    assert.equal(super2ToggleOp2.statusCode, 200);

    // Root Superadmin can toggle Super2
    const rootToggleSuper2 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${super2.id}/lockout-exempt`,
      headers: { cookie: rootCookie },
      payload: { lockoutExempt: true },
    });
    assert.equal(rootToggleSuper2.statusCode, 200);

    // Operator cannot toggle anyone
    const opToggleOp2 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${op2.id}/lockout-exempt`,
      headers: { cookie: op1Cookie },
      payload: { lockoutExempt: true },
    });
    assert.equal(opToggleOp2.statusCode, 403);

    // 8. Configure Fail2Ban settings (max 3 attempts, 60m duration, whitelist 10.10.0.0/24)
    const saveSec = await app.inject({
      method: 'PUT',
      url: '/api/settings/security',
      headers: { cookie: rootCookie },
      payload: {
        maxLoginAttempts: 3,
        lockoutDurationMinutes: 60,
        attemptResetMinutes: 15,
        alertAfterAttempt: 2,
        ipWhitelist: ['10.10.0.0/24'],
        ipBlacklist: [],
      } satisfies SecuritySettingsDto,
    });
    assert.equal(saveSec.statusCode, 200);

    // 9. Root Superadmin is NEVER locked out even after >3 wrong attempts
    for (let i = 0; i < 5; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '198.51.100.10' },
        payload: { username: 'rootadmin', password: 'WrongPassword!' },
      });
      assert.equal(r.statusCode, 401, 'Root must never be locked out');
    }

    // 10. Exempt user (adm1) is NEVER locked out
    for (let i = 0; i < 5; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '198.51.100.11' },
        payload: { username: 'adm1', password: 'WrongPassword!' },
      });
      assert.equal(r.statusCode, 401, 'Lockout-exempt user must never be locked out');
    }

    // 11. Existing non-exempt user (op2) locks after 3 wrong attempts, WITHOUT banning the IP
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const fail = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '198.51.100.20' },
        payload: { username: 'op2', password: 'WrongPassword!' },
      });
      assert.equal(fail.statusCode, 401);
      const meta = (fail.json() as { lockout: LoginLockoutMetaDto }).lockout;
      assert.equal(meta.blocked, false);
      assert.equal(meta.blockType, 'user');
      assert.equal(meta.attemptsUsed, attempt);
      assert.equal(meta.remainingAttempts, 3 - attempt);
    }

    const lockedRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.20' },
      payload: { username: 'op2', password: 'WrongPassword!' },
    });
    assert.equal(lockedRes.statusCode, 423);
    const lockedMeta = (lockedRes.json() as { lockout: LoginLockoutMetaDto }).lockout;
    assert.equal(lockedMeta.blocked, true);
    assert.equal(lockedMeta.blockType, 'user');
    assert.equal(lockedMeta.remainingMinutes, 60);

    // Same IP can still authenticate another user (op1) -> IP was NOT banned!
    const op1StillWorks = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.20' },
      payload: { username: 'op1', password: 'OperatorOne123!' },
    });
    assert.equal(op1StillWorks.statusCode, 200, 'Wrong password for existing user must NOT ban IP');

    // Manual unblock by Admin succeeds for Operator
    const unblockOp2 = await app.inject({
      method: 'POST',
      url: `/api/users/${op2.id}/unblock`,
      headers: { cookie: adm1Cookie },
    });
    assert.equal(unblockOp2.statusCode, 200);
    assert.equal((unblockOp2.json() as { user: UserDto }).user.isLocked, false);

    // 12. Non-existent username guessing bans IP after 3 attempts
    const attackerIp = '203.0.113.77';
    for (let i = 1; i <= 2; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': attackerIp },
        payload: { username: 'nonexistent_user', password: 'guess' },
      });
      assert.equal(r.statusCode, 401);
      const meta = (r.json() as { lockout: LoginLockoutMetaDto }).lockout;
      assert.equal(meta.blockType, 'ip');
      assert.equal(meta.remainingAttempts, 3 - i);
    }

    const ipBanRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': attackerIp },
      payload: { username: 'nonexistent_user', password: 'guess' },
    });
    assert.equal(ipBanRes.statusCode, 429);
    assert.equal((ipBanRes.json() as { lockout: LoginLockoutMetaDto }).lockout.blockType, 'ip');

    // Verify banned IP blocks even valid login until unbanned/whitelisted
    const blockedValidRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': attackerIp },
      payload: { username: 'op1', password: 'OperatorOne123!' },
    });
    assert.equal(blockedValidRes.statusCode, 429);

    // Whitelisting CIDR 203.0.113.0/24 immediately unbans 203.0.113.77!
    const whitelistRes = await app.inject({
      method: 'POST',
      url: '/api/settings/security/whitelist-ip',
      headers: { cookie: rootCookie },
      payload: { entry: '203.0.113.0/24' },
    });
    assert.equal(whitelistRes.statusCode, 200);
    const whitelistBody = whitelistRes.json() as {
      blockedIps: BlockedIpDto[];
      unbannedCount: number;
    };
    assert.equal(whitelistBody.unbannedCount, 1);
    assert.equal(
      whitelistBody.blockedIps.some((b) => b.ip === attackerIp),
      false,
    );

    // Whitelisted IP is never banned even after >3 unknown-username attempts
    for (let i = 0; i < 4; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '10.10.0.55' },
        payload: { username: 'ghost_user', password: 'guess' },
      });
      assert.equal(r.statusCode, 401, 'Whitelisted subnet IP must never be IP-banned');
    }

    // 13. Notification secrets masking, preservation, and .env injection sanitization
    const saveNotif1 = await app.inject({
      method: 'PUT',
      url: '/api/settings/notifications',
      headers: { cookie: rootCookie },
      payload: {
        telegramEnabled: true,
        telegramBotToken: '12345:secret-tg-token\nEVIL=injected',
        telegramChatId: '-100999',
        smtpEnabled: true,
        smtpHost: 'smtp.example.com\r\nBcc:evil@x.com',
        smtpPort: 587,
        smtpUser: 'alerts@example.com',
        smtpPass: 'my-smtp-secret',
        smtpSecure: false,
        smtpFrom: 'alerts@example.com',
        smtpTo: 'soc@example.com',
      },
    });
    assert.equal(saveNotif1.statusCode, 200);
    const notifDto1 = (saveNotif1.json() as { settings: NotificationSettingsDto }).settings;
    assert.equal(notifDto1.hasTelegramBotToken, true);
    assert.equal(notifDto1.hasSmtpPass, true);
    assert.equal((notifDto1 as unknown as Record<string, unknown>).smtpPass, undefined);
    assert.equal((notifDto1 as unknown as Record<string, unknown>).telegramBotToken, undefined);

    // Re-saving with blank secrets preserves existing stored secrets
    const saveNotif2 = await app.inject({
      method: 'PUT',
      url: '/api/settings/notifications',
      headers: { cookie: rootCookie },
      payload: {
        telegramEnabled: true,
        telegramBotToken: '',
        telegramChatId: '-100999',
        smtpEnabled: true,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        smtpUser: 'alerts@example.com',
        smtpPass: '',
        smtpSecure: false,
        smtpFrom: 'alerts@example.com',
        smtpTo: 'soc@example.com',
      },
    });
    assert.equal(saveNotif2.statusCode, 200);
    const notifDto2 = (saveNotif2.json() as { settings: NotificationSettingsDto }).settings;
    assert.equal(notifDto2.hasTelegramBotToken, true);
    assert.equal(notifDto2.hasSmtpPass, true);

    const envContent = fs.readFileSync(envFilePath, 'utf8');
    assert.equal(
      envContent,
      'ADMIN_USER="rootadmin"\n',
      'GUI notification saves must never write to or modify .env',
    );

    // 14. Permanent IP/CIDR Blacklist & Whitelist priority
    const blacklistRes = await app.inject({
      method: 'POST',
      url: '/api/settings/security/blacklist-ip',
      headers: { cookie: rootCookie },
      payload: { entry: '198.51.100.88' },
    });
    assert.equal(blacklistRes.statusCode, 200);
    assert.ok(
      (blacklistRes.json() as { settings: SecuritySettingsDto }).settings.ipBlacklist.includes('198.51.100.88'),
    );

    const blacklistedLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': '198.51.100.88' },
      payload: { username: 'rootadmin', password: 'RootPassword123!' },
    });
    assert.equal(blacklistedLogin.statusCode, 403, 'Blacklisted IP must receive 403 Forbidden');

    // Whitelisting the IP removes exact match from ipBlacklist and allows login
    const overrideWhitelist = await app.inject({
      method: 'POST',
      url: '/api/settings/security/whitelist-ip',
      headers: { cookie: rootCookie },
      payload: { entry: '198.51.100.88' },
    });
    assert.equal(overrideWhitelist.statusCode, 200);
    assert.equal(
      (overrideWhitelist.json() as { settings: SecuritySettingsDto }).settings.ipBlacklist.includes('198.51.100.88'),
      false,
    );

    // 15. User hierarchy sorting, ASCII-only passwords, and full_name strict rank permissions
    assert.equal(adm1.fullName, '', 'Existing users must default to empty fullName');

    const cyrillicCreateByRoot = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: rootCookie },
      payload: { username: 'bad_cyr', password: 'Пароль123', role: 'operator' },
    });
    assert.equal(cyrillicCreateByRoot.statusCode, 400, 'Even root must be blocked from creating Cyrillic password');

    const cyrillicReset = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${op2.id}`,
      headers: { cookie: rootCookie },
      payload: { password: 'Пароль123' },
    });
    assert.equal(cyrillicReset.statusCode, 400, 'Reset password must reject non-ASCII characters');

    const cyrillicSelf = await app.inject({
      method: 'POST',
      url: '/api/me/password',
      headers: { cookie: rootCookie },
      payload: { currentPassword: 'RootPassword123!', newPassword: 'Пароль123' },
    });
    assert.equal(cyrillicSelf.statusCode, 400, 'Self password change must reject non-ASCII characters');

    const createFullNameUser = async (
      uname: string,
      pw: string,
      uRole: string,
      fName: string,
    ): Promise<UserDto> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/admin/users',
        headers: { cookie: rootCookie },
        payload: { username: uname, password: pw, role: uRole, fullName: fName },
      });
      assert.equal(res.statusCode, 201);
      return (res.json() as { user: UserDto }).user;
    };

    const super0 = await createFullNameUser('super0', 'SuperZero123!', 'superadmin', 'Super Zero');
    const admZ = await createFullNameUser('admz', 'AdminZeta123!', 'admin', 'Admin Zeta');
    const opA = await createFullNameUser('opA', 'OperatorA123!', 'operator', 'Alice Operator');
    const opB = await createFullNameUser('opb', 'OperatorB123!', 'operator', 'Bob Operator');
    assert.equal(opA.fullName, 'Alice Operator');
    assert.equal(opB.fullName, 'Bob Operator');

    const listSortedRes = await app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { cookie: rootCookie },
    });
    assert.equal(listSortedRes.statusCode, 200);
    const listedUsernames = (listSortedRes.json() as { users: UserDto[] }).users.map((u) => u.username);
    assert.deepEqual(listedUsernames, [
      'rootadmin',
      'super0',
      'super2',
      'adm1',
      'admz',
      'op1',
      'op2',
      'opA',
      'opb',
    ]);

    // Any user (including operator) can edit their own fullName via /api/me/profile
    const opSelfProfile = await app.inject({
      method: 'PATCH',
      url: '/api/me/profile',
      headers: { cookie: op1Cookie },
      payload: { fullName: 'Operator One Updated' },
    });
    assert.equal(opSelfProfile.statusCode, 200);
    assert.equal((opSelfProfile.json() as { user: UserDto }).user.fullName, 'Operator One Updated');

    // Strict rank permissions for editing fullName
    const super2EditSuper0 = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${super0.id}`,
      headers: { cookie: super2Cookie },
      payload: { fullName: 'Blocked' },
    });
    assert.equal(super2EditSuper0.statusCode, 403, 'Same-rank superadmin must not edit peer fullName');

    const super2EditRoot = await app.inject({
      method: 'PATCH',
      url: `/api/users/${super2.id - 1}/full-name`,
      headers: { cookie: super2Cookie },
      payload: { fullName: 'Blocked' },
    });
    // Also verify explicitly against rootadmin id via /api/auth/me
    const rootMe = (
      await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: rootCookie } })
    ).json() as { user: UserDto };
    const super2EditRootExact = await app.inject({
      method: 'PATCH',
      url: `/api/users/${rootMe.user.id}/full-name`,
      headers: { cookie: super2Cookie },
      payload: { fullName: 'Blocked' },
    });
    assert.equal(super2EditRootExact.statusCode, 403, 'Superadmin must not edit root fullName');
    assert.ok(super2EditRoot.statusCode === 403 || super2EditRoot.statusCode === 404);

    const adm1EditAdmZ = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${admZ.id}`,
      headers: { cookie: adm1Cookie },
      payload: { fullName: 'Blocked' },
    });
    assert.equal(adm1EditAdmZ.statusCode, 403, 'Admin must not edit peer admin fullName');

    const op1EditOp2 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${op2.id}/full-name`,
      headers: { cookie: op1Cookie },
      payload: { fullName: 'Blocked' },
    });
    assert.equal(op1EditOp2.statusCode, 403, 'Operator must not edit another operator fullName');

    const rootEditSuper2 = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${super2.id}`,
      headers: { cookie: rootCookie },
      payload: { fullName: 'Super Two' },
    });
    assert.equal(rootEditSuper2.statusCode, 200);
    assert.equal((rootEditSuper2.json() as { user: UserDto }).user.fullName, 'Super Two');

    const super2EditAdm1 = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${adm1.id}`,
      headers: { cookie: super2Cookie },
      payload: { fullName: 'Admin One' },
    });
    assert.equal(super2EditAdm1.statusCode, 200);
    assert.equal((super2EditAdm1.json() as { user: UserDto }).user.fullName, 'Admin One');

    const adm1EditOp2 = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${op2.id}`,
      headers: { cookie: adm1Cookie },
      payload: { fullName: 'Operator Two' },
    });
    assert.equal(adm1EditOp2.statusCode, 200);
    assert.equal((adm1EditOp2.json() as { user: UserDto }).user.fullName, 'Operator Two');

    // 16. Start Charts lock, hierarchy delegation, and portable JSON export/import
    const nowSec = Math.floor(Date.now() / 1000);
    const scHostId = Number(
      db
        .prepare(
          `INSERT INTO hosts (hostname, group_name, source_path, ip, snmp_community, status, created_at, updated_at)
           VALUES ('sw-export-01', 'access', 'access/sw-export-01', '192.0.2.99', 'publicro', 'UP', ?, ?)`,
        )
        .run(nowSec, nowSec).lastInsertRowid,
    );
    const scIf1Id = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, speed_bps, is_hidden, is_stale, updated_at)
           VALUES (?, 1, 'GigabitEthernet0/1', 'Gi0/1', 1000000000, 0, 0, ?)`,
        )
        .run(scHostId, nowSec).lastInsertRowid,
    );
    const scIf2Id = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, speed_bps, is_hidden, is_stale, updated_at)
           VALUES (?, 2, 'GigabitEthernet0/2', 'Gi0/2', 1000000000, 0, 0, ?)`,
        )
        .run(scHostId, nowSec).lastInsertRowid,
    );

    // Lock permissions: Adm1 locks Op1; Adm1 cannot lock AdmZ; Super2 cannot lock Super0/Root; Op1 cannot lock self
    const adm1LockOp1 = await app.inject({
      method: 'PATCH',
      url: `/api/users/${op1.id}/start-charts-lock`,
      headers: { cookie: adm1Cookie },
      payload: { startChartsLocked: true },
    });
    assert.equal(adm1LockOp1.statusCode, 200);
    assert.equal((adm1LockOp1.json() as { user: UserDto }).user.startChartsLocked, true);

    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${admZ.id}/start-charts-lock`,
          headers: { cookie: adm1Cookie },
          payload: { startChartsLocked: true },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${super0.id}/start-charts-lock`,
          headers: { cookie: super2Cookie },
          payload: { startChartsLocked: true },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${rootMe.user.id}/start-charts-lock`,
          headers: { cookie: super2Cookie },
          payload: { startChartsLocked: true },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${op1.id}/start-charts-lock`,
          headers: { cookie: op1Cookie },
          payload: { startChartsLocked: false },
        })
      ).statusCode,
      403,
    );

    // Higher-ranked Adm1 CAN manage locked Op1's Start Charts (including ?userId and /user/:userId)
    const admAddForOp1 = await app.inject({
      method: 'POST',
      url: `/api/start-charts?userId=${op1.id}`,
      headers: { cookie: adm1Cookie },
      payload: { interfaceId: scIf1Id, customTitle: 'Core Uplink' },
    });
    assert.equal(admAddForOp1.statusCode, 201);

    const admAddForOp1Alt = await app.inject({
      method: 'POST',
      url: `/api/start-charts/user/${op1.id}`,
      headers: { cookie: adm1Cookie },
      payload: { interfaceId: scIf2Id },
    });
    assert.equal(admAddForOp1Alt.statusCode, 201);

    // Locked Op1 can still read & export own charts, but write/import must return 403
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/start-charts', headers: { cookie: op1Cookie } })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: '/api/start-charts/export', headers: { cookie: op1Cookie } })).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/start-charts',
          headers: { cookie: op1Cookie },
          payload: { interfaceId: scIf1Id },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/start-charts/${scIf1Id}`,
          headers: { cookie: op1Cookie },
          payload: { customTitle: 'Denied' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/start-charts/${scIf1Id}`,
          headers: { cookie: op1Cookie },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/start-charts/import',
          headers: { cookie: op1Cookie },
          payload: { mode: 'append', charts: [] },
        })
      ).statusCode,
      403,
    );

    // Same/higher-rank delegation must return 403
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/start-charts?userId=${admZ.id}`, headers: { cookie: adm1Cookie } })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/start-charts?userId=${super2.id}`, headers: { cookie: adm1Cookie } })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/start-charts?userId=${super0.id}`, headers: { cookie: super2Cookie } })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/start-charts?userId=${rootMe.user.id}`, headers: { cookie: super2Cookie } })).statusCode,
      403,
    );
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/start-charts?userId=${adm1.id}`, headers: { cookie: super2Cookie } })).statusCode,
      200,
    );

    // Portable JSON Export & Import (hostname+if_name match, hostname+if_index fallback, skip missing/dup, append vs replace)
    const exportRes = await app.inject({
      method: 'GET',
      url: `/api/start-charts/export?userId=${op1.id}`,
      headers: { cookie: adm1Cookie },
    });
    assert.equal(exportRes.statusCode, 200);
    assert.ok(
      String(exportRes.headers['content-disposition'] ?? '').includes('start-charts-op1-'),
      'Export must provide Content-Disposition filename',
    );
    const exported = exportRes.json() as StartChartsExportPayloadDto;
    assert.equal(exported.username, 'op1');
    assert.equal(exported.charts.length, 2);
    assert.equal(exported.charts[0]?.hostname, 'sw-export-01');
    assert.equal(exported.charts[0]?.if_name, 'Gi0/1');
    assert.equal(exported.charts[0]?.if_index, 1);
    assert.equal(exported.charts[0]?.display_order, 0);
    assert.equal(exported.charts[0]?.custom_title, 'Core Uplink');

    const op2Cookie = await loginAs('op2', 'OperatorTwo123!');
    const appendImportRes = await app.inject({
      method: 'POST',
      url: '/api/start-charts/import',
      headers: { cookie: op2Cookie },
      payload: {
        mode: 'append',
        charts: [
          { hostname: 'sw-export-01', if_name: 'Gi0/1', if_index: 999, display_order: 0, custom_title: 'Imported Uplink' },
          { hostname: 'sw-export-01', if_name: 'RenamedPort', if_index: 2, display_order: 1 },
          { hostname: 'missing-host', if_name: 'Gi0/1', if_index: 1, display_order: 2 },
          { hostname: 'sw-export-01', if_name: 'Gi0/1', if_index: 1, display_order: 3 },
        ],
      },
    });
    assert.equal(appendImportRes.statusCode, 200);
    const appendSummary = appendImportRes.json() as StartChartsImportSummaryDto;
    assert.equal(appendSummary.imported, 2);
    assert.equal(appendSummary.skipped, 2);
    assert.deepEqual(
      appendSummary.charts.map((c) => c.interfaceId),
      [scIf1Id, scIf2Id],
    );

    const replaceImportRes = await app.inject({
      method: 'POST',
      url: '/api/start-charts/import',
      headers: { cookie: op2Cookie },
      payload: {
        mode: 'replace',
        charts: [{ hostname: 'sw-export-01', if_name: 'Gi0/2', if_index: 2, display_order: 0 }],
      },
    });
    assert.equal(replaceImportRes.statusCode, 200);
    const replaceSummary = replaceImportRes.json() as StartChartsImportSummaryDto;
    assert.equal(replaceSummary.imported, 1);
    assert.equal(replaceSummary.skipped, 0);
    assert.deepEqual(
      replaceSummary.charts.map((c) => c.interfaceId),
      [scIf2Id],
    );

    // 17. full_name_locked permissions: rank(actor) > rank(target) to toggle; self-edit blocked with 403; higher rank can still edit
    const adm1LockOp1Name = await app.inject({
      method: 'PATCH',
      url: `/api/users/${op1.id}/full-name-lock`,
      headers: { cookie: adm1Cookie },
      payload: { fullNameLocked: true },
    });
    assert.equal(adm1LockOp1Name.statusCode, 200);
    assert.equal((adm1LockOp1Name.json() as { user: UserDto }).user.fullNameLocked, true);

    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${admZ.id}/full-name-lock`,
          headers: { cookie: adm1Cookie },
          payload: { fullNameLocked: true },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${super0.id}/full-name-lock`,
          headers: { cookie: super2Cookie },
          payload: { fullNameLocked: true },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/users/${op1.id}/full-name-lock`,
          headers: { cookie: op1Cookie },
          payload: { fullNameLocked: false },
        })
      ).statusCode,
      403,
    );

    const lockedOp1SelfProfile = await app.inject({
      method: 'PATCH',
      url: '/api/me/profile',
      headers: { cookie: op1Cookie },
      payload: { fullName: 'Blocked Self Edit' },
    });
    assert.equal(lockedOp1SelfProfile.statusCode, 403, 'Locked user cannot self-edit fullName');

    const lockedOp1SelfViaUsers = await app.inject({
      method: 'PATCH',
      url: `/api/users/${op1.id}/full-name`,
      headers: { cookie: op1Cookie },
      payload: { fullName: 'Blocked Self Edit' },
    });
    assert.equal(lockedOp1SelfViaUsers.statusCode, 403);

    const adm1EditLockedOp1Name = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${op1.id}`,
      headers: { cookie: adm1Cookie },
      payload: { fullName: 'Admin Override Name' },
    });
    assert.equal(adm1EditLockedOp1Name.statusCode, 200, 'Higher-ranked actor can still edit locked lower user fullName');
    assert.equal((adm1EditLockedOp1Name.json() as { user: UserDto }).user.fullName, 'Admin Override Name');

    // 18. userLockoutEnabled toggle + alert targetType scope + system_events blockType/userExists audit
    const failedUserScopeAlert = buildFailedLoginAlert({
      username: 'op2',
      clientIp: '203.0.113.5',
      attempt: 2,
      maxAttempts: 3,
      targetType: 'user',
      tsSec: 1700000000,
    });
    assert.ok(failedUserScopeAlert.text.includes('Existing user account'));
    const failedIpScopeAlert = buildFailedLoginAlert({
      username: 'ghost_login',
      clientIp: '203.0.113.5',
      attempt: 2,
      maxAttempts: 3,
      targetType: 'ip',
      tsSec: 1700000000,
    });
    assert.ok(failedIpScopeAlert.text.includes('Non-existent username (IP Fail2Ban)'));

    const secGetBefore = await app.inject({
      method: 'GET',
      url: '/api/settings/security',
      headers: { cookie: rootCookie },
    });
    assert.equal(secGetBefore.statusCode, 200);
    assert.equal((secGetBefore.json() as { settings: SecuritySettingsDto }).settings.userLockoutEnabled, true);

    const disableUserLockoutRes = await app.inject({
      method: 'PUT',
      url: '/api/settings/security',
      headers: { cookie: rootCookie },
      payload: {
        maxLoginAttempts: 3,
        lockoutDurationMinutes: 60,
        attemptResetMinutes: 15,
        alertAfterAttempt: 2,
        userLockoutEnabled: false,
        ipWhitelist: ['10.10.0.0/24'],
        ipBlacklist: [],
      } satisfies SecuritySettingsDto,
    });
    assert.equal(disableUserLockoutRes.statusCode, 200);
    assert.equal(
      (disableUserLockoutRes.json() as { settings: SecuritySettingsDto }).settings.userLockoutEnabled,
      false,
    );

    const existingUserNoLockIp = '198.51.100.210';
    for (let i = 0; i < 5; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': existingUserNoLockIp },
        payload: { username: 'op2', password: 'WrongPassword!' },
      });
      assert.equal(r.statusCode, 401, 'When userLockoutEnabled=false, existing user must not lock (never 423/429)');
    }
    const op2DbRow = db
      .prepare('SELECT locked_until FROM users WHERE id = ?')
      .get(op2.id) as { locked_until: number | null };
    assert.equal(op2DbRow.locked_until, null);
    const noIpBlockRow = db
      .prepare('SELECT ip FROM ip_login_blocks WHERE ip = ?')
      .get(existingUserNoLockIp);
    assert.equal(noIpBlockRow, undefined, 'Existing username wrong passwords must never create ip_login_blocks row');

    // Non-existent username still blocks IP when userLockoutEnabled=false
    const nonExistentIp = '198.51.100.211';
    for (let i = 0; i < 2; i += 1) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': nonExistentIp },
        payload: { username: 'does_not_exist_99', password: 'guess' },
      });
      assert.equal(r.statusCode, 401);
    }
    const nonExistentBlocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-for': nonExistentIp },
      payload: { username: 'does_not_exist_99', password: 'guess' },
    });
    assert.equal(nonExistentBlocked.statusCode, 429, 'Non-existent username brute force must still block IP');

    const ipBlockedEvt = db
      .prepare("SELECT details_json FROM system_events WHERE event_type = 'ip_blocked' ORDER BY id DESC LIMIT 1")
      .get() as { details_json: string } | undefined;
    assert.ok(ipBlockedEvt);
    const ipBlockedDetails = JSON.parse(ipBlockedEvt.details_json) as { blockType?: string; userExists?: boolean };
    assert.equal(ipBlockedDetails.blockType, 'ip');
    assert.equal(ipBlockedDetails.userExists, false);

    const userLockedEvt = db
      .prepare("SELECT details_json FROM system_events WHERE event_type = 'user_locked' ORDER BY id DESC LIMIT 1")
      .get() as { details_json: string } | undefined;
    assert.ok(userLockedEvt);
    const userLockedDetails = JSON.parse(userLockedEvt.details_json) as { blockType?: string; userExists?: boolean };
    assert.equal(userLockedDetails.blockType, 'user');
    assert.equal(userLockedDetails.userExists, true);

    assert.ok(
      capturedAlerts.some((a) => a.suppressed && a.channel === 'telegram' && a.subject.includes('IP Address Blocked')),
      'Captured suppressed Telegram IP-blocked alert in memory',
    );
    assert.ok(
      capturedAlerts.some((a) => a.suppressed && a.channel === 'smtp' && a.subject.includes('IP Address Blocked')),
      'Captured suppressed SMTP IP-blocked alert in memory',
    );
    assert.ok(
      capturedAlerts.some((a) => a.suppressed && a.text.includes('Existing user account')),
      'Captured suppressed failed-login alert for existing user scope in memory',
    );

    console.log('Security & Fail2Ban verification PASSED:', {
      dbPermissions0600: 'ok',
      securityHeaders: 'ok',
      sqliAndOversizedGuards: 'ok',
      redosProtection: 'ok',
      rbacHierarchy: 'ok',
      fail2banUserVsIp: 'ok',
      cidrWhitelistAutoUnban: 'ok',
      ipBlacklistAnd403: 'ok',
      alertTemplatesAndSmtp: 'ok',
      readOnlyEnvAndSecretMasking: 'ok',
      capturedSuppressedAlerts: capturedAlerts.length,
    });
  } finally {
    setAlertCaptureSink(null);
    await app.close();
    closeDb(db);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runSecurityVerification().catch((err) => {
  console.error('Security & Fail2Ban verification FAILED:', err);
  process.exit(1);
});
