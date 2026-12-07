import type { EnqueueRequest } from './tasks.js';

export const ANALYZE_CALL_PATH = '/tasks/analyze';

/**
 * Builds an idempotent post-call review task; `key` distinguishes separate stream passes.
 */
export function buildReviewTask(residentId: string, callId: string, key: string, scheduleAt?: Date): EnqueueRequest {
  return {
    name: `analyze-${residentId}-${callId}-${key}`,
    path: ANALYZE_CALL_PATH,
    body: { residentId, callId },
    ...(scheduleAt ? { scheduleAt } : {}),
  };
}
