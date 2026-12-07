import { advanceDeliveryState, type DeliveryReport, type NotificationRecord } from '@kopichat/core';
import type { OutboxEntry } from './model.js';
import { NotFoundError, type Store } from './types.js';

export type DeliveryUpdateResult = 'updated' | 'stale' | 'mismatch' | 'not_found';

/**
 * Records a dispatched alert on its triage case or merges a newer delivery callback report.
 */
export async function attachAlertReceiptToCase(store: Store, e: OutboxEntry): Promise<void> {
  if (!e.sentAt) return;
  if (e.kind || e.recipient === 'contact') return;
  const recipient = e.recipient;
  const sentAt = e.sentAt;
  const same = (n: NotificationRecord) => n.channel === e.channel && n.address === e.address && n.sentAt === sentAt;
  try {
    await store.mutateCase(e.caseId, (c) => {
      const existing = c.notifications.find(same);
      if (!existing) {
        const record: NotificationRecord = {
          recipient,
          channel: e.channel,
          address: e.address,
          sentAt,
          ...(e.delivery ? { delivery: e.delivery } : {}),
        };
        return { case: { ...c, notifications: [...c.notifications, record] }, events: [] };
      }
      if (!e.delivery) return { case: c, events: [] };
      const delivery = advanceDeliveryState(existing.delivery, e.delivery);
      if (delivery === existing.delivery) return { case: c, events: [] };
      return { case: { ...c, notifications: c.notifications.map((n) => (n === existing ? { ...n, delivery } : n)) }, events: [] };
    });
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
}

/**
 * Applies a carrier delivery report to both the outbox entry and its triage case receipt.
 */
export async function applyDeliveryStatusUpdate(
  store: Store,
  outboxId: string,
  providerId: string,
  report: DeliveryReport,
): Promise<DeliveryUpdateResult> {
  let result = 'stale' as DeliveryUpdateResult;
  let entry: OutboxEntry;
  try {
    entry = await store.updateOutbox(outboxId, (e) => {
      if (e.providerId && e.providerId !== providerId) {
        result = 'mismatch';
        return null;
      }
      const delivery = advanceDeliveryState(e.delivery, report);
      if (delivery === e.delivery) return null;
      result = 'updated';
      return { ...e, delivery };
    });
  } catch (err) {
    if (err instanceof NotFoundError) return 'not_found';
    throw err;
  }
  if (result === 'updated') await attachAlertReceiptToCase(store, entry);
  return result;
}
