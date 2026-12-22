export class DestinationGuardError extends Error {
  constructor(code: string, message: string);
  code: string;
}
export function parseAllowlist(raw: unknown): string[];
export function guardedDial<T>(to: unknown, allowlist: unknown, dial: (checkedTo: string) => T | Promise<T>): Promise<T>;
