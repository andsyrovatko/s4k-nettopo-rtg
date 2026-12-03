import net from 'node:net';
import tls from 'node:tls';
import { sanitizeEnvValue } from './sanitize.js';

export interface SmtpSendOptions {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  timeoutMs?: number;
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpLineReader {
  private buffer = '';
  private queue: Array<{
    resolve: (res: SmtpResponse) => void;
    reject: (err: Error) => void;
  }> = [];
  private currentLines: string[] = [];
  private closedError: Error | null = null;

  public attach(socket: net.Socket | tls.TLSSocket): void {
    socket.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      this.drain();
    });
    socket.on('error', (err: Error) => {
      this.failAll(err);
    });
    socket.on('close', () => {
      this.failAll(new Error('SMTP connection closed unexpectedly'));
    });
  }

  public detach(socket: net.Socket | tls.TLSSocket): void {
    socket.removeAllListeners('data');
    socket.removeAllListeners('error');
    socket.removeAllListeners('close');
  }

  private failAll(err: Error): void {
    this.closedError = err;
    while (this.queue.length > 0) {
      this.queue.shift()!.reject(err);
    }
  }

  private drain(): void {
    let idx = this.buffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length >= 3 && /^\d{3}/.test(line)) {
        this.currentLines.push(line);
        if (line[3] !== '-') {
          const code = Number.parseInt(line.slice(0, 3), 10);
          const lines = this.currentLines;
          this.currentLines = [];
          const waiter = this.queue.shift();
          if (waiter) {
            waiter.resolve({ code, lines });
          }
        }
      }
      idx = this.buffer.indexOf('\n');
    }
  }

  public nextResponse(): Promise<SmtpResponse> {
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
    });
  }
}

function assertSmtpCode(res: SmtpResponse, expected: number[], step: string): void {
  if (!expected.includes(res.code)) {
    throw new Error(`SMTP ${step} failed (${res.code}): ${res.lines.join(' | ')}`);
  }
}

function extractEmailAddress(raw: string): string {
  const clean = sanitizeEnvValue(raw);
  const angleMatch = /<([^<>]+)>/.exec(clean);
  const addr = (angleMatch?.[1] ?? clean).trim();
  if (!addr || /\s/.test(addr) || !addr.includes('@')) {
    throw new Error(`Invalid email address: "${clean}"`);
  }
  return addr;
}

function parseRecipients(raw: string): string[] {
  return raw
    .split(/[,;]+/)
    .map((part) => sanitizeEnvValue(part))
    .filter(Boolean)
    .map(extractEmailAddress);
}

function encodeBase64Lines(str: string): string {
  const b64 = Buffer.from(str, 'utf8').toString('base64');
  return b64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

function dotStuff(body: string): string {
  return body.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

function writeLine(socket: net.Socket | tls.TLSSocket, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(`${line}\r\n`, 'utf8', (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Sends a MIME multipart/alternative email using native Node net/tls sockets.
 * Supports implicit TLS (port 465), STARTTLS upgrade (port 587), and AUTH PLAIN / LOGIN.
 */
export async function sendSmtpMail(options: SmtpSendOptions): Promise<void> {
  const host = sanitizeEnvValue(options.host);
  const port = options.port;
  const fromRaw = sanitizeEnvValue(options.from);
  const fromAddr = extractEmailAddress(fromRaw);
  const recipients = parseRecipients(options.to);
  const timeoutMs = options.timeoutMs ?? 10_000;

  if (!host) {
    throw new Error('SMTP host is not configured');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid SMTP port');
  }
  if (recipients.length === 0) {
    throw new Error('At least one SMTP recipient is required');
  }

  let socket: net.Socket | tls.TLSSocket = await new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    if (options.secure) {
      const tlsSock = tls.connect({ host, port, servername: host }, () => {
        tlsSock.removeListener('error', onError);
        resolve(tlsSock);
      });
      tlsSock.once('error', onError);
    } else {
      const netSock = net.connect({ host, port }, () => {
        netSock.removeListener('error', onError);
        resolve(netSock);
      });
      netSock.once('error', onError);
    }
  });

  socket.setTimeout(timeoutMs, () => {
    socket.destroy(new Error(`SMTP timeout after ${timeoutMs}ms`));
  });

  let reader = new SmtpLineReader();
  reader.attach(socket);

  const cmd = async (line: string, expectedCodes: number[], step: string): Promise<SmtpResponse> => {
    await writeLine(socket, line);
    const res = await reader.nextResponse();
    assertSmtpCode(res, expectedCodes, step);
    return res;
  };

  try {
    const greeting = await reader.nextResponse();
    assertSmtpCode(greeting, [220], 'greeting');

    let ehlo = await cmd('EHLO nettopo-rtg.local', [250], 'EHLO');
    const caps = ehlo.lines.join(' ').toUpperCase();

    if (!options.secure && caps.includes('STARTTLS')) {
      await cmd('STARTTLS', [220], 'STARTTLS');
      reader.detach(socket);
      const upgraded: tls.TLSSocket = await new Promise((resolve, reject) => {
        const tlsSock = tls.connect(
          { socket, servername: host },
          () => resolve(tlsSock),
        );
        tlsSock.once('error', reject);
      });
      upgraded.setTimeout(timeoutMs, () => {
        upgraded.destroy(new Error(`SMTP TLS timeout after ${timeoutMs}ms`));
      });
      socket = upgraded;
      reader = new SmtpLineReader();
      reader.attach(socket);
      ehlo = await cmd('EHLO nettopo-rtg.local', [250], 'EHLO after STARTTLS');
    }

    const authUser = sanitizeEnvValue(options.user ?? '');
    const authPass = options.pass ?? '';
    if (authUser) {
      const postTlsCaps = ehlo.lines.join(' ').toUpperCase();
      if (postTlsCaps.includes('AUTH') && postTlsCaps.includes('PLAIN')) {
        const token = Buffer.from(`\0${authUser}\0${authPass}`, 'utf8').toString('base64');
        await cmd(`AUTH PLAIN ${token}`, [235], 'AUTH PLAIN');
      } else {
        await cmd('AUTH LOGIN', [334], 'AUTH LOGIN');
        await cmd(Buffer.from(authUser, 'utf8').toString('base64'), [334], 'AUTH LOGIN user');
        await cmd(Buffer.from(authPass, 'utf8').toString('base64'), [235], 'AUTH LOGIN pass');
      }
    }

    await cmd(`MAIL FROM:<${fromAddr}>`, [250], 'MAIL FROM');
    for (const rcpt of recipients) {
      await cmd(`RCPT TO:<${rcpt}>`, [250, 251], 'RCPT TO');
    }

    await cmd('DATA', [354], 'DATA');

    const boundary = `nrtg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const cleanSubject = sanitizeEnvValue(options.subject);
    const encodedSubject = `=?UTF-8?B?${Buffer.from(cleanSubject, 'utf8').toString('base64')}?=`;
    const headerLines = [
      `From: ${fromRaw}`,
      `To: ${recipients.join(', ')}`,
      `Subject: ${encodedSubject}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodeBase64Lines(options.text),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
      '',
      encodeBase64Lines(options.html),
      '',
      `--${boundary}--`,
      '',
    ].join('\r\n');

    await writeLine(socket, `${dotStuff(headerLines)}\r\n.`);
    const dataEnd = await reader.nextResponse();
    assertSmtpCode(dataEnd, [250], 'DATA end');

    try {
      await writeLine(socket, 'QUIT');
    } catch {
      // Ignore QUIT write error after successful 250
    }
  } finally {
    reader.detach(socket);
    socket.destroy();
  }
}
