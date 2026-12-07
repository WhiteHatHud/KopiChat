import type { EnqueueRequest } from './tasks.js';

export const PLACE_CALL_PATH = '/tasks/place-call';

/**
 * Builds an idempotent Cloud Tasks request for an AAC staff-initiated "Call now" check-in.
 */
export function buildManualDialTask(
  residentId: string,
  localDate: string,
  seq: number,
  requestedBy: string,
  consentRevision = 0,
): EnqueueRequest {
  const safe = residentId.replace(/[^A-Za-z0-9_-]/g, '_');
  return {
    name: `call-${safe}-${localDate}-now-${seq}`,
    path: PLACE_CALL_PATH,
    body: { residentId, localDate, attempt: 0, staff: { seq, requestedBy }, ...(consentRevision ? { consentRevision } : {}) },
  };
}
