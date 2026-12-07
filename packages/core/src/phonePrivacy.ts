const E164_PATTERN = /^\+[1-9]\d{7,14}$/;
const PHONE_SEPARATORS = /[\s\-().]/g;

/** Checks whether `text` represents an international E.164 phone number (with optional spacing). */
export function isInternationalPhone(text: string): boolean {
  return text.startsWith('+') && E164_PATTERN.test(text.replace(PHONE_SEPARATORS, ''));
}

/**
 * Redacts a phone number for demo/sandbox screens while preserving Singapore (+65) prefix
 * and last four digits so staff can distinguish test handsets without exposing dialable PII.
 */
export function redactPhoneNumber(e164: string): string {
  const digits = e164.replace(PHONE_SEPARATORS, '');
  const last = digits.slice(-4);
  return digits.startsWith('+65') ? `+65 •••• ${last}` : `+•••• ${last}`;
}

/** Recursively redacts standalone E.164 phone strings inside plain objects and arrays. */
export function redactPhonesInObject<T>(value: T): T {
  if (typeof value === 'string') return (isInternationalPhone(value) ? redactPhoneNumber(value) : value) as T;
  if (Array.isArray(value)) return value.map(redactPhonesInObject) as T;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactPhonesInObject(v)])) as T;
  }
  return value;
}
