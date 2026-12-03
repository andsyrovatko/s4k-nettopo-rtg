export interface PasswordValidationResult {
  valid: boolean;
  minLength: boolean;
  noCyrillic: boolean;
  hasUppercase: boolean;
  hasDigit: boolean;
}

export const ASCII_PRINTABLE_PASSWORD_RE = /^[\x20-\x7E]+$/;
export const NON_ASCII_PRINTABLE_RE = /[^\x20-\x7E]/g;
const UPPERCASE_LATIN_RE = /[A-Z]/;
const DIGIT_RE = /[0-9]/;

export function isAsciiPrintablePassword(password: string): boolean {
  return password.length > 0 && ASCII_PRINTABLE_PASSWORD_RE.test(password);
}

export function stripNonAsciiPrintable(value: string): string {
  return value.replace(NON_ASCII_PRINTABLE_RE, '');
}

export function validatePasswordPolicy(password: string): PasswordValidationResult {
  const minLength = password.length >= 8;
  const noCyrillic = !/[^\x20-\x7E]/.test(password);
  const hasUppercase = UPPERCASE_LATIN_RE.test(password);
  const hasDigit = DIGIT_RE.test(password);

  return {
    valid: minLength && noCyrillic && hasUppercase && hasDigit,
    minLength,
    noCyrillic,
    hasUppercase,
    hasDigit,
  };
}
