import type { EnqueueRequest, TaskQueue } from './tasks.js';

export const SEND_NOTIFICATION_PATH = '/tasks/send';
export const DELIVERY_STATUS_PATH = '/twilio/delivery-status';

export function buildDeliveryWebhookUrl(baseUrl: string, outboxId: string): string {
  return `${baseUrl}${DELIVERY_STATUS_PATH}?outboxId=${encodeURIComponent(outboxId)}`;
}

export function buildAlertDispatchTask(outboxId: string, attempt = 0): EnqueueRequest {
  return { name: `outbox-${outboxId}-a${attempt}`, path: SEND_NOTIFICATION_PATH, body: { outboxId } };
}

/**
 * Enqueues immediate notification delivery tasks; failures are returned so periodic sweeps retry them.
 */
export async function enqueueAlertDispatches(
  queue: TaskQueue,
  outboxIds: string[],
): Promise<{ queued: number; errors: string[] }> {
  const results = await Promise.allSettled(outboxIds.map((id) => queue.enqueue(buildAlertDispatchTask(id))));
  const errors = results.flatMap((r) => (r.status === 'rejected' ? [String((r.reason as Error)?.message ?? r.reason)] : []));
  return { queued: results.length - errors.length, errors };
}
