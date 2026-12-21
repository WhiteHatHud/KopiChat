/**
 * What may be logged about a failure. A closed allow-list: a gRPC status name (from its number 0 to 16 or
 * as an exact string), an exact known system error code, or the name of a built-in error class decided
 * with `instanceof`. Nothing the error itself supplies (its message, `name`, or an arbitrary `code`) is
 * ever returned, because those can carry a phone number or an address. Anything else is `unknown`.
 *
 * Kept identical in services/voice-gateway/src/errorCode.ts; both are tested with the same table.
 */
const GRPC = [
  'OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS', 'PERMISSION_DENIED',
  'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS',
  'UNAUTHENTICATED',
] as const;
const KNOWN_STRING_CODES: ReadonlySet<string> = new Set<string>([...GRPC, 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND']);

export function errorCode(err: unknown): string {
  // Inspecting an error can itself throw (a getter, a Proxy trap, a revoked Proxy); a formatter must not.
  try {
    const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
    if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code < GRPC.length) return GRPC[code]!;
    if (typeof code === 'string' && KNOWN_STRING_CODES.has(code)) return code;
    if (err instanceof TypeError) return 'TypeError';
    if (err instanceof RangeError) return 'RangeError';
    if (err instanceof SyntaxError) return 'SyntaxError';
    if (err instanceof ReferenceError) return 'ReferenceError';
    if (err instanceof Error) return 'Error';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
