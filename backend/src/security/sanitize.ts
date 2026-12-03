import crypto from 'node:crypto';

const MAX_SQLITE_INT = 2_147_483_647;
const MAX_REGEX_LENGTH = 200;

/**
 * Parses a strictly decimal positive integer within 32-bit signed range.
 */
export function parseStrictPositiveInt(raw: string | undefined): number | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > MAX_SQLITE_INT) {
    return null;
  }
  return parsed;
}

/**
 * Parses a comma-separated list of positive integers with an upper count bound.
 * Returns null when any non-empty token is invalid or the list exceeds maxCount.
 */
export function parseStrictPositiveIntList(
  raw: string | undefined,
  maxCount: number = 200,
): number[] | null {
  if (typeof raw !== 'string') {
    return [];
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  const parts = trimmed.split(',');
  if (parts.length > maxCount) {
    return null;
  }
  const out: number[] = [];
  for (const part of parts) {
    const p = part.trim();
    if (!p) {
      return null;
    }
    const id = parseStrictPositiveInt(p);
    if (id === null) {
      return null;
    }
    out.push(id);
  }
  return out;
}

/**
 * Strips NUL bytes and ASCII control characters from user-provided strings.
 */
export function sanitizeControlChars(value: string): string {
  return value.replace(/[\x00-\x1F\x7F]/g, '');
}

/**
 * Validates regex patterns against syntax errors and common catastrophic backtracking (ReDoS) constructs.
 */
export function validateSafeRegex(pattern: string): void {
  if (pattern.length === 0 || pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`Regex pattern length must be between 1 and ${MAX_REGEX_LENGTH} characters`);
  }

  // Reject backreferences (\1 .. \9)
  if (/\\[1-9]/.test(pattern)) {
    throw new Error(`Regex backreferences are not permitted: "${pattern}"`);
  }

  // Reject huge explicit repetition bounds {n,m}
  const braceMatches = pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g);
  for (const m of braceMatches) {
    const min = Number.parseInt(m[1] ?? '0', 10);
    const max = m[2] ? Number.parseInt(m[2], 10) : min;
    if (min > 100 || max > 100) {
      throw new Error(`Regex repetition bound exceeds 100: "${pattern}"`);
    }
  }

  // Detect nested quantifiers inside capturing/non-capturing groups, e.g. (a+)+, (.*)*, ([a-z]+){2,}
  if (hasNestedQuantifier(pattern)) {
    throw new Error(`Potentially unsafe nested quantifier in regex: "${pattern}"`);
  }

  try {
    new RegExp(pattern);
  } catch (err) {
    throw new Error(
      `Invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function hasNestedQuantifier(pattern: string): boolean {
  const stack: Array<{ hasQuantifier: boolean }> = [];
  let inCharClass = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false });
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      const next = pattern[i + 1];
      const groupQuantified =
        next === '+' || next === '*' || (next === '{' && /^\{\d+,?\d*\}/.test(pattern.slice(i + 1)));
      if (frame?.hasQuantifier && groupQuantified) {
        return true;
      }
      if (stack.length > 0 && (frame?.hasQuantifier || groupQuantified)) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (stack.length > 0) {
      if (ch === '+' || ch === '*') {
        stack[stack.length - 1]!.hasQuantifier = true;
      } else if (ch === '{' && /^\{\d+,\d*\}/.test(pattern.slice(i))) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
    }
  }

  return false;
}

/**
 * Constant-length SHA-256 timing-safe comparison for secrets and privileged identifiers.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Escapes HTML special characters to prevent markup/script injection in HTML emails and tooltips.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strips CR, LF, and NUL bytes to prevent .env or SMTP header injection.
 */
export function sanitizeEnvValue(value: string): string {
  return value.replace(/[\r\n\0]/g, '').trim();
}
