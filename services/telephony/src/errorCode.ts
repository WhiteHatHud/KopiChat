/**
 * What may be logged about a failure: a gRPC or Firestore code, else the error's class name. Never its
 * message, which can carry a phone number or other personal data.
 */
export function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'number' && Number.isFinite(code)) return String(code);
  if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code)) return code;
  if (err instanceof Error && /^[A-Za-z0-9_.-]{1,40}$/.test(err.name)) return err.name;
  return 'unknown';
}
