import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MetricsResponseDto, SearchMatchDto, SystemHealthDto, UserDto } from '@nettopo-rtg/shared';
import { loadConfig } from '../config.js';
import { closeDb, openDatabase } from '../db/connection.js';
import { runMigrations } from '../db/migrate.js';
import { seedInitialSuperadmin } from '../auth/seed.js';
import { buildApp } from '../app.js';
import { AUTH_COOKIE_NAME } from '../auth/jwt.js';

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const item of list) {
    if (item.startsWith(`${AUTH_COOKIE_NAME}=`)) {
      return item.split(';')[0]!;
    }
  }
  throw new Error('Auth cookie was not set in response');
}

async function runApiVerification(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nettopo-rtg-api-verify-'));
  const dbPath = path.join(tempDir, 'verify.sqlite');
  const db = openDatabase(dbPath);

  const config = loadConfig({
    ...process.env,
    DB_PATH: dbPath,
    ADMIN_USER: 'super1',
    ADMIN_PASSWORD: 'SuperPassword123!',
    JWT_SECRET: 'verify-secret-key-at-least-32-chars',
    COOKIE_SECURE: 'false',
  });

  runMigrations(db);
  await seedInitialSuperadmin(db, config);

  const app = await buildApp(db, config, { logger: false, serveStatic: false });

  try {
    // 1. Seed test host, interfaces (one visible, one hidden), and multi-tier metrics
    const now = Math.floor(Date.now() / 1000);
    const hostId = Number(
      db
        .prepare(
          `INSERT INTO hosts (hostname, group_name, source_path, ip, snmp_community, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'UP', ?, ?)`,
        )
        .run('core-sw-01', 'corporate', 'corporate_switches/core-sw-01', '192.0.2.50', 'secret_comm', now, now)
        .lastInsertRowid,
    );

    const ifVisibleId = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, if_alias, speed_bps, is_hidden, updated_at)
           VALUES (?, 1, 'GigabitEthernet0/1', 'Gi0/1', 'Аплинк 4-й корпус', 1000000000, 0, ?)`,
        )
        .run(hostId, now).lastInsertRowid,
    );

    db.prepare(
      `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, if_alias, speed_bps, is_hidden, updated_at)
       VALUES (?, 2, 'Null0', 'Nu0', 'Hidden interface', 0, 1, ?)`,
    ).run(hostId, now);

    // Insert 1m metrics with a 300s gap (> 2 * 60s) to verify null gap insertion
    const m1 = db.prepare('INSERT INTO metrics_1m (interface_id, ts, in_bps, out_bps) VALUES (?, ?, ?, ?)');
    m1.run(ifVisibleId, now - 600, 10_000_000, 5_000_000);
    m1.run(ifVisibleId, now - 540, 12_000_000, 6_000_000);
    m1.run(ifVisibleId, now - 180, 15_000_000, 7_000_000);

    db.prepare(
      `INSERT INTO interface_poll_state (interface_id, last_poll_ts_ms, last_in_octets, last_out_octets, last_in_bps, last_out_bps)
       VALUES (?, ?, '100', '50', 15000000, 7000000)`,
    ).run(ifVisibleId, now * 1000);

    // 2. Unauthenticated check
    const unauth = await app.inject({ method: 'GET', url: '/api/hosts' });
    assert.equal(unauth.statusCode, 401);

    // 3. Superadmin login & user creation
    const loginSuper = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'super1', password: 'SuperPassword123!' },
    });
    assert.equal(loginSuper.statusCode, 200);
    const superCookie = extractCookie(loginSuper.headers['set-cookie']);

    const createOp = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: superCookie },
      payload: { username: 'op1', password: 'OperatorPass123!', role: 'operator' },
    });
    assert.equal(createOp.statusCode, 201);
    const opUser = (createOp.json() as { user: UserDto }).user;

    const createAdm = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: superCookie },
      payload: { username: 'adm1', password: 'AdminPass123!', role: 'admin' },
    });
    assert.equal(createAdm.statusCode, 201);

    // Root superadmin protection & password policy checks
    const meSuper = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: superCookie },
    });
    const superId = (meSuper.json() as { user: UserDto }).user.id;
    const demoteRoot = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${superId}`,
      headers: { cookie: superCookie },
      payload: { role: 'operator' },
    });
    assert.equal(demoteRoot.statusCode, 403);

    const deactivateRoot = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${superId}`,
      headers: { cookie: superCookie },
      payload: { isActive: false },
    });
    assert.equal(deactivateRoot.statusCode, 403);

    const selfDelete = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${superId}`,
      headers: { cookie: superCookie },
    });
    assert.equal(selfDelete.statusCode, 400);

    // Root superadmin bypasses password complexity rules
    const rootSimplePw = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: superCookie },
      payload: { username: 'root_created_simple', password: 'simple', role: 'admin' },
    });
    assert.equal(rootSimplePw.statusCode, 201);
    const simpleAdminId = (rootSimplePw.json() as { user: UserDto }).user.id;

    const loginAdmin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'root_created_simple', password: 'simple' },
    });
    assert.equal(loginAdmin.statusCode, 200);
    const adminCookie = extractCookie(loginAdmin.headers['set-cookie']);

    // Non-root users still enforce password complexity rules (Cyrillic / missing uppercase / missing digit)
    const badPwCyrillic = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: adminCookie },
      payload: { username: 'baduser', password: 'Пароль123', role: 'operator' },
    });
    assert.equal(badPwCyrillic.statusCode, 400);

    const badPwNoUpper = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: adminCookie },
      payload: { username: 'baduser', password: 'lowercase1', role: 'operator' },
    });
    assert.equal(badPwNoUpper.statusCode, 400);

    // Clean up temporary admin
    await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${simpleAdminId}`,
      headers: { cookie: superCookie },
    });

    // Batch ports + batch metrics check
    const batchPorts = await app.inject({
      method: 'GET',
      url: `/api/ports?ids=${ifVisibleId}`,
      headers: { cookie: superCookie },
    });
    assert.equal(batchPorts.statusCode, 200);
    assert.equal((batchPorts.json() as { ports: unknown[] }).ports.length, 1);

    const batchMetrics = await app.inject({
      method: 'GET',
      url: `/api/metrics/batch?interfaceIds=${ifVisibleId}&from=now-6h&to=now`,
      headers: { cookie: superCookie },
    });
    assert.equal(batchMetrics.statusCode, 200);
    assert.equal((batchMetrics.json() as MetricsResponseDto).resolution, '1m');

    // 4. Operator RBAC & snmp_community redaction
    const loginOp = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'op1', password: 'OperatorPass123!' },
    });
    assert.equal(loginOp.statusCode, 200);
    const opCookie = extractCookie(loginOp.headers['set-cookie']);

    const opHosts = await app.inject({
      method: 'GET',
      url: '/api/hosts',
      headers: { cookie: opCookie },
    });
    assert.equal(opHosts.statusCode, 200);
    const opHostsBody = opHosts.json() as { hosts: Array<{ snmpCommunity?: string }> };
    assert.equal(opHostsBody.hosts[0]?.snmpCommunity, undefined, 'Operator must not see snmpCommunity');

    const opDetail = await app.inject({
      method: 'GET',
      url: `/api/hosts/${hostId}?includeHidden=true`,
      headers: { cookie: opCookie },
    });
    assert.equal(opDetail.statusCode, 200);
    const opDetailBody = opDetail.json() as {
      host: { snmpCommunity?: string; interfaces: Array<{ id: number }> };
    };
    assert.equal(opDetailBody.host.snmpCommunity, undefined);
    assert.equal(opDetailBody.host.interfaces.length, 1, 'Operator must not see hidden interfaces');

    const opPatchIf = await app.inject({
      method: 'PATCH',
      url: `/api/interfaces/${ifVisibleId}`,
      headers: { cookie: opCookie },
      payload: { customAlias: 'Hacked' },
    });
    assert.equal(opPatchIf.statusCode, 403);

    const opPref = await app.inject({
      method: 'PATCH',
      url: '/api/auth/preferences',
      headers: { cookie: opCookie },
      payload: {
        theme: 'dark',
        language: 'en',
        gridColumns: 3,
        sidebarCollapsed: true,
        sidebarWidth: 320,
        showPeaks: false,
        showInterpolatedPoints: false,
      },
    });
    assert.equal(opPref.statusCode, 200);
    const opPrefUser = (opPref.json() as { user: UserDto }).user;
    assert.equal(opPrefUser.theme, 'dark');
    assert.equal(opPrefUser.gridColumns, 3);
    assert.equal(opPrefUser.sidebarCollapsed, true);
    assert.equal(opPrefUser.sidebarWidth, 320);
    assert.equal(opPrefUser.showPeaks, false);
    assert.equal(opPrefUser.showInterpolatedPoints, false);

    // Password change lock + DELETE /api/system/events checks
    const opMe = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: opCookie },
    });
    const opId = (opMe.json() as { user: UserDto }).user.id;
    const lockOp = await app.inject({
      method: 'PATCH',
      url: `/api/users/${opId}/password-policy`,
      headers: { cookie: superCookie },
      payload: { canChangePassword: false },
    });
    assert.equal(lockOp.statusCode, 200);
    assert.equal((lockOp.json() as { user: UserDto }).user.canChangePassword, false);

    const lockedSelfPw = await app.inject({
      method: 'POST',
      url: '/api/me/password',
      headers: { cookie: opCookie },
      payload: { currentPassword: 'OperatorPass123!', newPassword: 'NewPass123!', confirmPassword: 'NewPass123!' },
    });
    assert.equal(lockedSelfPw.statusCode, 403);

    const opClearEvents = await app.inject({
      method: 'DELETE',
      url: '/api/system/events',
      headers: { cookie: opCookie },
    });
    assert.equal(opClearEvents.statusCode, 403);

    const superClearEvents = await app.inject({
      method: 'DELETE',
      url: '/api/system/events',
      headers: { cookie: superCookie },
    });
    assert.equal(superClearEvents.statusCode, 200);

    // Start charts CRUD check
    const addStart = await app.inject({
      method: 'POST',
      url: '/api/start-charts',
      headers: { cookie: superCookie },
      payload: { interfaceId: ifVisibleId, customTitle: 'Main Uplink' },
    });
    assert.equal(addStart.statusCode, 201);
    const listStart = await app.inject({
      method: 'GET',
      url: '/api/start-charts',
      headers: { cookie: superCookie },
    });
    assert.equal(listStart.statusCode, 200);
    assert.equal((listStart.json() as { charts: Array<{ customTitle: string | null }> }).charts[0]?.customTitle, 'Main Uplink');

    const patchStart = await app.inject({
      method: 'PATCH',
      url: `/api/start-charts/${ifVisibleId}`,
      headers: { cookie: superCookie },
      payload: { customTitle: 'Core Uplink' },
    });
    assert.equal(patchStart.statusCode, 200);

    const delStart = await app.inject({
      method: 'DELETE',
      url: `/api/start-charts/${ifVisibleId}`,
      headers: { cookie: superCookie },
    });
    assert.equal(delStart.statusCode, 200);

    // Multi-user start-charts isolation check (two distinct users)
    const userARes = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: superCookie },
      payload: { username: 'userA', password: 'UserAPass123!', role: 'operator' },
    });
    assert.equal(userARes.statusCode, 201);
    const userBRes = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: superCookie },
      payload: { username: 'userB', password: 'UserBPass123!', role: 'operator' },
    });
    assert.equal(userBRes.statusCode, 201);

    const loginA = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'userA', password: 'UserAPass123!' },
    });
    const cookieA = extractCookie(loginA.headers['set-cookie']);

    const loginB = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'userB', password: 'UserBPass123!' },
    });
    const cookieB = extractCookie(loginB.headers['set-cookie']);

    const ifSecondId = Number(
      db
        .prepare(
          `INSERT INTO interfaces (host_id, if_index, if_descr, if_name, if_alias, speed_bps, is_hidden, updated_at)
           VALUES (?, 3, 'GigabitEthernet0/3', 'Gi0/3', 'Second port', 1000000000, 0, ?)`,
        )
        .run(hostId, now).lastInsertRowid,
    );

    await app.inject({
      method: 'POST',
      url: '/api/start-charts',
      headers: { cookie: cookieA },
      payload: { interfaceId: ifVisibleId, customTitle: 'User A Chart' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/start-charts',
      headers: { cookie: cookieB },
      payload: { interfaceId: ifSecondId, customTitle: 'User B Chart' },
    });

    const listA = (
      await app.inject({ method: 'GET', url: '/api/start-charts', headers: { cookie: cookieA } })
    ).json() as { charts: Array<{ interfaceId: number; customTitle: string | null }> };
    const listB = (
      await app.inject({ method: 'GET', url: '/api/start-charts', headers: { cookie: cookieB } })
    ).json() as { charts: Array<{ interfaceId: number; customTitle: string | null }> };

    assert.equal(listA.charts.length, 1);
    assert.equal(listA.charts[0]?.interfaceId, ifVisibleId);
    assert.equal(listA.charts[0]?.customTitle, 'User A Chart');
    assert.equal(listB.charts.length, 1);
    assert.equal(listB.charts[0]?.interfaceId, ifSecondId);
    assert.equal(listB.charts[0]?.customTitle, 'User B Chart');

    const crossPatch = await app.inject({
      method: 'PATCH',
      url: `/api/start-charts/${ifVisibleId}`,
      headers: { cookie: cookieB },
      payload: { customTitle: 'Tampered' },
    });
    assert.equal(crossPatch.statusCode, 404, 'User B must not be able to modify User A start chart');

    // 5. Admin permissions
    const loginAdm = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'adm1', password: 'AdminPass123!' },
    });
    const admCookie = extractCookie(loginAdm.headers['set-cookie']);

    const admHosts = await app.inject({
      method: 'GET',
      url: '/api/hosts',
      headers: { cookie: admCookie },
    });
    assert.equal((admHosts.json() as { hosts: Array<{ snmpCommunity?: string }> }).hosts[0]?.snmpCommunity, 'secret_comm');

    const admPatchIf = await app.inject({
      method: 'PATCH',
      url: `/api/interfaces/${ifVisibleId}`,
      headers: { cookie: admCookie },
      payload: { customAlias: 'Магістраль' },
    });
    assert.equal(admPatchIf.statusCode, 200);

    const admUsers = await app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { cookie: admCookie },
    });
    assert.equal(admUsers.statusCode, 200, 'Admin should be able to list users');

    // Admin cannot create, modify, or delete superadmin
    const admCreateSuper = await app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: { cookie: admCookie },
      payload: { username: 'rogue_super', password: 'SuperPass123!', role: 'superadmin' },
    });
    assert.equal(admCreateSuper.statusCode, 403);

    const admDeleteSuper = await app.inject({
      method: 'DELETE',
      url: `/api/admin/users/${superId}`,
      headers: { cookie: admCookie },
    });
    assert.equal(admDeleteSuper.statusCode, 403);

    // Operator cannot access /api/admin/users or /api/settings/ignored-interfaces
    const opUsers = await app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { cookie: opCookie },
    });
    assert.equal(opUsers.statusCode, 403);

    const opIgnored = await app.inject({
      method: 'GET',
      url: '/api/settings/ignored-interfaces',
      headers: { cookie: opCookie },
    });
    assert.equal(opIgnored.statusCode, 403);

    // Admin can manage ignored-interfaces regex rules (valid + invalid check)
    const getIgnored = await app.inject({
      method: 'GET',
      url: '/api/settings/ignored-interfaces',
      headers: { cookie: admCookie },
    });
    assert.equal(getIgnored.statusCode, 200);
    assert.ok((getIgnored.json() as { patterns: string[] }).patterns.includes('^System'));

    const badRegex = await app.inject({
      method: 'PUT',
      url: '/api/settings/ignored-interfaces',
      headers: { cookie: admCookie },
      payload: { patterns: ['[unclosed'] },
    });
    assert.equal(badRegex.statusCode, 400);

    const saveRegex = await app.inject({
      method: 'PUT',
      url: '/api/settings/ignored-interfaces',
      headers: { cookie: admCookie },
      payload: { patterns: ['^System', '^Loopback'] },
    });
    assert.equal(saveRegex.statusCode, 200);

    // 6. Immediate token_version revocation when deactivated
    const deactivateOp = await app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${opUser.id}`,
      headers: { cookie: superCookie },
      payload: { isActive: false },
    });
    assert.equal(deactivateOp.statusCode, 200);

    const opAfterDeactivate = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: opCookie },
    });
    assert.equal(opAfterDeactivate.statusCode, 401);

    // 7. FTS5 Cyrillic search + LIKE fallback (live if_alias)
    const searchFts = await app.inject({
      method: 'GET',
      url: `/api/search?q=${encodeURIComponent('корпус')}`,
      headers: { cookie: admCookie },
    });
    assert.equal(searchFts.statusCode, 200);
    const ftsMatches = (searchFts.json() as { matches: SearchMatchDto[] }).matches;
    assert.equal(ftsMatches.length, 1);
    assert.equal(ftsMatches[0]?.interfaceId, ifVisibleId);

    const searchShort = await app.inject({
      method: 'GET',
      url: '/api/search?q=Gi',
      headers: { cookie: admCookie },
    });
    assert.equal((searchShort.json() as { matches: SearchMatchDto[] }).matches.length, 2);

    // 8. Resolution router & gap insertion
    const m1m = await app.inject({
      method: 'GET',
      url: `/api/hosts/${hostId}/metrics?from=now-6h&to=now`,
      headers: { cookie: admCookie },
    });
    assert.equal(m1m.statusCode, 200);
    const m1mBody = m1m.json() as MetricsResponseDto;
    assert.equal(m1mBody.resolution, '1m');
    assert.equal(m1mBody.stepSec, 60);
    const s = m1mBody.series[String(ifVisibleId)]!;
    assert.ok(s.inAvg.includes(null), 'Gap > 2*stepSec must insert null point');
    assert.equal(s.stats.inMax, 15_000_000);
    assert.equal(s.stats.inCurrent, 15_000_000);

    // Auto-clamp check: when only recent 10m of data exists, now-6M clamps to earliestTs and picks 1m
    const clampedRes = await app.inject({
      method: 'GET',
      url: `/api/hosts/${hostId}/metrics?from=now-6M&to=now`,
      headers: { cookie: admCookie },
    });
    assert.equal(clampedRes.statusCode, 200);
    const clampedBody = clampedRes.json() as MetricsResponseDto;
    assert.ok(clampedBody.clampedFrom !== undefined, 'now-6M should auto-clamp to earliest metric');
    assert.equal(clampedBody.resolution, '1m');

    const expectedTiers: Array<[string, string, number]> = [
      ['now-7d', '5m', 300],
      ['now-30d', '30m', 1800],
      ['now-90d', '2h', 7200],
      ['now-1y', '1d', 86400],
    ];
    for (const [fromExpr, expectedRes, expectedStep] of expectedTiers) {
      const targetTs = Math.floor(Date.now() / 1000) - (fromExpr === 'now-7d' ? 6 * 86400 : fromExpr === 'now-30d' ? 29 * 86400 : fromExpr === 'now-90d' ? 89 * 86400 : 360 * 86400);
      const table = expectedRes === '5m' ? 'metrics_5m' : expectedRes === '30m' ? 'metrics_30m' : expectedRes === '2h' ? 'metrics_2h' : 'metrics_1d';
      db.prepare(`INSERT OR IGNORE INTO ${table} (interface_id, ts, in_avg, in_max, out_avg, out_max, samples) VALUES (?, ?, 1000, 2000, 500, 1000, 1)`).run(ifVisibleId, targetTs);

      const resExact = await app.inject({
        method: 'GET',
        url: `/api/hosts/${hostId}/metrics?from=${fromExpr}&to=now`,
        headers: { cookie: admCookie },
      });
      assert.equal(resExact.statusCode, 200);
      const exactBody = resExact.json() as MetricsResponseDto;
      assert.equal(exactBody.resolution, expectedRes);
      assert.equal(exactBody.stepSec, expectedStep);
    }

    // System events endpoint check
    const sysEvents = await app.inject({
      method: 'GET',
      url: '/api/system/events',
      headers: { cookie: superCookie },
    });
    assert.equal(sysEvents.statusCode, 200);

    // 9. System health endpoint
    const sysHealth = await app.inject({
      method: 'GET',
      url: '/api/admin/system-health',
      headers: { cookie: superCookie },
    });
    assert.equal(sysHealth.statusCode, 200);
    const sysBody = sysHealth.json() as SystemHealthDto;
    assert.equal(sysBody.activeHosts, 1);
    assert.equal(sysBody.activeInterfaces, 2);

    console.log('Phase 3 API verification PASSED:', {
      authAndRbac: 'ok',
      communityRedaction: 'ok',
      tokenRevocation: 'ok',
      fts5AndLikeSearch: 'ok',
      resolutionRouting: ['1m', '5m', '30m', '2h', '1d'],
      gapInsertion: 'ok',
      systemHealth: { activeHosts: sysBody.activeHosts, activeInterfaces: sysBody.activeInterfaces },
    });
  } finally {
    await app.close();
    closeDb(db);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runApiVerification().catch((err: unknown) => {
  console.error('Phase 3 API verification FAILED:', err);
  process.exit(1);
});
