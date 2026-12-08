import type { BrandingDto } from '@nettopo-rtg/shared';
import { DEFAULT_BRANDING } from '../config.js';
import { escapeHtml } from './sanitize.js';
import { sendSmtpMail } from './smtpClient.js';

export type AlertBranding = Pick<BrandingDto, 'appName' | 'appShortTag'>;

export interface DispatchedAlertRecord {
  channel: 'telegram' | 'smtp';
  subject: string;
  text: string;
  html: string;
  suppressed: boolean;
}

let alertCaptureSink: ((record: DispatchedAlertRecord) => void) | null = null;

export function setAlertCaptureSink(
  sink: ((record: DispatchedAlertRecord) => void) | null,
): void {
  alertCaptureSink = sink;
}

export function isExternalNotificationsDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const disableFlag = (env.DISABLE_EXTERNAL_NOTIFICATIONS ?? '').trim().toLowerCase();
  if (disableFlag === 'true' || disableFlag === '1') {
    return true;
  }
  return (env.NODE_ENV ?? '').trim().toLowerCase() === 'test';
}

function resolveAlertBranding(branding?: Partial<AlertBranding>): AlertBranding {
  return {
    appName: branding?.appName?.trim() || DEFAULT_BRANDING.appName,
    appShortTag: branding?.appShortTag?.trim() || DEFAULT_BRANDING.appShortTag,
  };
}

export interface NotificationRuntimeConfig {
  telegramEnabled: boolean;
  telegramBotToken: string;
  telegramChatId: string;
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  smtpSecure: boolean;
  smtpFrom: string;
  smtpTo: string;
}

export function formatAlertTimestamp(tsSec: number = Math.floor(Date.now() / 1000)): string {
  return new Date(tsSec * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function buildFailedLoginAlert(params: {
  username: string;
  clientIp: string;
  attempt: number;
  maxAttempts: number;
  targetType?: 'user' | 'ip';
  tsSec?: number;
  branding?: Partial<AlertBranding>;
}): { subject: string; text: string; html: string } {
  const { appName, appShortTag } = resolveAlertBranding(params.branding);
  const timeStr = formatAlertTimestamp(params.tsSec);
  const subject = `[${appShortTag}]: ❌ Unsuccessful login request!`;
  const scopeLabel =
    params.targetType === 'user'
      ? 'Existing user account'
      : params.targetType === 'ip'
        ? 'Non-existent username (IP Fail2Ban)'
        : null;

  const textLines = [
    subject,
    '',
    `👤 Login: ${params.username}`,
    `🕒 Time: ${timeStr}`,
    `🌐 IP: ${params.clientIp}`,
    `⚠️ Attempt: ${params.attempt}/${params.maxAttempts}`,
  ];
  if (scopeLabel) {
    textLines.push(`🛡️ Scope: ${scopeLabel}`);
  }
  const text = textLines.join('\n');

  const htmlRows = [
    { label: 'Login', value: params.username },
    { label: 'Time', value: timeStr },
    { label: 'IP', value: params.clientIp },
    { label: 'Attempt', value: `${params.attempt}/${params.maxAttempts}` },
  ];
  if (scopeLabel) {
    htmlRows.push({ label: 'Scope', value: scopeLabel });
  }

  const html = buildHtmlEmail(subject, '#d97706', htmlRows, appName);

  return { subject, text, html };
}

export function buildUserBlockedAlert(params: {
  username: string;
  clientIp: string;
  maxAttempts: number;
  durationMinutes: number;
  tsSec?: number;
  branding?: Partial<AlertBranding>;
}): { subject: string; text: string; html: string } {
  const { appName, appShortTag } = resolveAlertBranding(params.branding);
  const timeStr = formatAlertTimestamp(params.tsSec);
  const subject = `[${appShortTag}]: 🚫 User Blocked!`;
  const text = [
    subject,
    '',
    `👤 Login: ${params.username}`,
    `⏰ Time: ${timeStr}`,
    `🌐 IP: ${params.clientIp}`,
    `⚠️ Attempt: ${params.maxAttempts}/${params.maxAttempts} (User Blocked)`,
    `⏳ Duration: ${params.durationMinutes} minutes`,
  ].join('\n');

  const html = buildHtmlEmail(
    subject,
    '#dc2626',
    [
      { label: 'Login', value: params.username },
      { label: 'Time', value: timeStr },
      { label: 'IP', value: params.clientIp },
      { label: 'Attempt', value: `${params.maxAttempts}/${params.maxAttempts} (User Blocked)` },
      { label: 'Duration', value: `${params.durationMinutes} minutes` },
    ],
    appName,
  );

  return { subject, text, html };
}

export function buildIpBlockedAlert(params: {
  clientIp: string;
  username: string;
  maxAttempts: number;
  durationMinutes: number;
  tsSec?: number;
  branding?: Partial<AlertBranding>;
}): { subject: string; text: string; html: string } {
  const { appName, appShortTag } = resolveAlertBranding(params.branding);
  const timeStr = formatAlertTimestamp(params.tsSec);
  const subject = `[${appShortTag}]: 🚫 IP Address Blocked!`;
  const text = [
    subject,
    '',
    `🌐 IP: ${params.clientIp}`,
    `👤 Tried Login: ${params.username}`,
    `⏰ Time: ${timeStr}`,
    `⚠️ Reason: ${params.maxAttempts}/${params.maxAttempts} failed attempts (fail2ban)`,
    `⏳ Duration: ${params.durationMinutes} minutes`,
  ].join('\n');

  const html = buildHtmlEmail(
    subject,
    '#dc2626',
    [
      { label: 'IP', value: params.clientIp },
      { label: 'Tried Login', value: params.username },
      { label: 'Time', value: timeStr },
      { label: 'Reason', value: `${params.maxAttempts}/${params.maxAttempts} failed attempts (fail2ban)` },
      { label: 'Duration', value: `${params.durationMinutes} minutes` },
    ],
    appName,
  );

  return { subject, text, html };
}

function buildHtmlEmail(
  title: string,
  accentHex: string,
  rows: Array<{ label: string; value: string }>,
  appName: string = DEFAULT_BRANDING.appName,
): string {
  const tableRows = rows
    .map(
      (r) =>
        `<tr>` +
        `<td style="padding:6px 10px;font-weight:600;color:#475569;border-bottom:1px solid #e2e8f0;">${escapeHtml(r.label)}</td>` +
        `<td style="padding:6px 10px;font-family:monospace;color:#0f172a;border-bottom:1px solid #e2e8f0;">${escapeHtml(r.value)}</td>` +
        `</tr>`,
    )
    .join('');

  return (
    `<!DOCTYPE html><html><body style="font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;padding:16px;">` +
    `<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-top:4px solid ${accentHex};border-radius:8px;padding:16px;">` +
    `<h2 style="margin:0 0 12px 0;font-size:16px;color:#0f172a;">${escapeHtml(title)}</h2>` +
    `<table style="width:100%;border-collapse:collapse;font-size:13px;">${tableRows}</table>` +
    `<p style="margin:12px 0 0 0;font-size:11px;color:#94a3b8;">${escapeHtml(appName)} Security Monitor</p>` +
    `</div></body></html>`
  );
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  text: string,
): Promise<void> {
  const cleanToken = botToken.trim();
  const cleanChatId = chatId.trim();
  if (!cleanToken || !cleanChatId) {
    throw new Error('Telegram Bot Token and Chat ID are required');
  }

  if (isExternalNotificationsDisabled()) {
    alertCaptureSink?.({
      channel: 'telegram',
      subject: text.split('\n')[0] ?? '',
      text,
      html: '',
      suppressed: true,
    });
    return;
  }

  const url = `https://api.telegram.org/bot${encodeURIComponent(cleanToken)}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: cleanChatId,
      text,
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Telegram API returned HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
}

async function dispatchChannels(
  config: NotificationRuntimeConfig,
  payload: { subject: string; text: string; html: string },
): Promise<void> {
  if (isExternalNotificationsDisabled()) {
    if (config.telegramEnabled && config.telegramBotToken && config.telegramChatId) {
      alertCaptureSink?.({
        channel: 'telegram',
        subject: payload.subject,
        text: payload.text,
        html: payload.html,
        suppressed: true,
      });
    }
    if (config.smtpEnabled && config.smtpHost && config.smtpFrom && config.smtpTo) {
      alertCaptureSink?.({
        channel: 'smtp',
        subject: payload.subject,
        text: payload.text,
        html: payload.html,
        suppressed: true,
      });
    }
    return;
  }

  const jobs: Array<Promise<unknown>> = [];

  if (config.telegramEnabled && config.telegramBotToken && config.telegramChatId) {
    jobs.push(
      sendTelegramMessage(config.telegramBotToken, config.telegramChatId, payload.text).catch(
        (err) => {
          console.error('[securityAlert] Telegram delivery failed:', err);
        },
      ),
    );
  }

  if (config.smtpEnabled && config.smtpHost && config.smtpFrom && config.smtpTo) {
    jobs.push(
      sendSmtpMail({
        host: config.smtpHost,
        port: config.smtpPort,
        secure: config.smtpSecure,
        user: config.smtpUser,
        pass: config.smtpPass,
        from: config.smtpFrom,
        to: config.smtpTo,
        subject: payload.subject,
        text: payload.text,
        html: payload.html,
      }).catch((err) => {
        console.error('[securityAlert] SMTP delivery failed:', err);
      }),
    );
  }

  if (jobs.length > 0) {
    await Promise.allSettled(jobs);
  }
}

export function dispatchFailedLoginAlert(
  config: NotificationRuntimeConfig,
  params: {
    username: string;
    clientIp: string;
    attempt: number;
    maxAttempts: number;
    targetType?: 'user' | 'ip';
    tsSec?: number;
    branding?: Partial<AlertBranding>;
  },
): void {
  const payload = buildFailedLoginAlert(params);
  void dispatchChannels(config, payload);
}

export function dispatchUserBlockedAlert(
  config: NotificationRuntimeConfig,
  params: {
    username: string;
    clientIp: string;
    maxAttempts: number;
    durationMinutes: number;
    tsSec?: number;
    branding?: Partial<AlertBranding>;
  },
): void {
  const payload = buildUserBlockedAlert(params);
  void dispatchChannels(config, payload);
}

export function dispatchIpBlockedAlert(
  config: NotificationRuntimeConfig,
  params: {
    clientIp: string;
    username: string;
    maxAttempts: number;
    durationMinutes: number;
    tsSec?: number;
    branding?: Partial<AlertBranding>;
  },
): void {
  const payload = buildIpBlockedAlert(params);
  void dispatchChannels(config, payload);
}

export async function sendTestTelegramAlert(
  config: NotificationRuntimeConfig,
  branding?: Partial<AlertBranding>,
): Promise<void> {
  const { appShortTag } = resolveAlertBranding(branding);
  const text = [
    `[${appShortTag}]: ✅ Test Security Alert (Telegram)`,
    '',
    `🕒 Time: ${formatAlertTimestamp()}`,
    '🔔 Status: Telegram alerting is configured and operational.',
  ].join('\n');
  await sendTelegramMessage(config.telegramBotToken, config.telegramChatId, text);
}

export async function sendTestEmailAlert(
  config: NotificationRuntimeConfig,
  branding?: Partial<AlertBranding>,
): Promise<void> {
  const { appName, appShortTag } = resolveAlertBranding(branding);
  const timeStr = formatAlertTimestamp();
  const subject = `[${appShortTag}]: ✅ Test Security Alert (SMTP)`;
  const text = [
    subject,
    '',
    `🕒 Time: ${timeStr}`,
    '🔔 Status: Email (SMTP) alerting is configured and operational.',
  ].join('\n');
  const html = buildHtmlEmail(
    subject,
    '#059669',
    [
      { label: 'Time', value: timeStr },
      { label: 'Status', value: 'Email (SMTP) alerting is configured and operational.' },
    ],
    appName,
  );

  await sendSmtpMail({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    user: config.smtpUser,
    pass: config.smtpPass,
    from: config.smtpFrom,
    to: config.smtpTo,
    subject,
    text,
    html,
  });
}
