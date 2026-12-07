/**
 * Per-senior telephone line lock preventing overlapping scheduled and staff-triggered calls.
 */
export interface CallSlot {
  callId: string;
  at: string;
  until: string;
}

export const STAFF_REQUEST_HOLD_MS = 5 * 60_000;

/** Returns true when another active call currently holds this senior's line. */
export function isLineOccupied(slot: CallSlot | null | undefined, now: Date, callId?: string): boolean {
  return !!slot && slot.callId !== callId && Date.parse(slot.until) > now.getTime();
}

/** Acquires or extends the per-senior line lock; returns null if another call holds it. */
export function acquireLineLock(
  slot: CallSlot | null | undefined,
  callId: string,
  now: Date,
  holdMs: number,
): CallSlot | null {
  if (isLineOccupied(slot, now, callId)) return null;
  const at = slot?.callId === callId ? slot.at : now.toISOString();
  return { callId, at, until: new Date(now.getTime() + holdMs).toISOString() };
}

/** Generates a sequential call ID for an ad-hoc AAC staff "Call now" request. */
export function buildManualCallId(localDate: string, seq: number): string {
  return `${localDate}-now-${seq}`;
}

export function nextManualCallNumber(localDate: string, lastCallId: string | undefined): number {
  const m = lastCallId ? /^(\d{4}-\d{2}-\d{2})-now-(\d+)$/.exec(lastCallId) : null;
  return m && m[1] === localDate ? Number(m[2]) + 1 : 1;
}

export function remainingManualCallWaitMs(lastAt: string | undefined, now: Date, cooldownMs: number): number {
  if (!lastAt) return 0;
  return Math.max(0, Date.parse(lastAt) + cooldownMs - now.getTime());
}
