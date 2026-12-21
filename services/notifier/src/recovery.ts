import { buildAlertDispatchTask } from '@kopichat/cloud';
import type { OutboxEntry } from '@kopichat/store';
import type { WorkerDeps } from './worker.js';

export const DEFAULT_AUTH_RECOVERY_MAX_AGE_MIN = 60;

export interface AuthRecoveryReviewItem {
  id: string;
  channel: OutboxEntry['channel'];
  recipient: OutboxEntry['recipient'];
  urgency: OutboxEntry['urgency'];
  kind?: OutboxEntry['kind'];
  ageMinutes: number;
  caseId: string;
  eligible: boolean;
  requiresEmergencyConfirmation: boolean;
  requiresStaleOverride: boolean;
  reason?: string;
}

export async function reviewAuthFailedOutboxRecovery(
  deps: WorkerDeps,
  maxAgeMinutes = DEFAULT_AUTH_RECOVERY_MAX_AGE_MIN,
): Promise<{ entries: AuthRecoveryReviewItem[]; truncated: boolean }> {
  if (!Number.isInteger(maxAgeMinutes) || maxAgeMinutes < 1 || maxAgeMinutes > 1440) throw new Error('maxAgeMinutes must be between 1 and 1440');
  const now = deps.now().getTime();
  const failed = await deps.store.listFailedOutbox(1000);
  const authFailed = failed.filter((x) => x.lastError?.code === 'provider_auth');
  const entries: AuthRecoveryReviewItem[] = [];
  for (const e of authFailed) {
    const ageMinutes = Math.max(0, Math.floor((now - Date.parse(e.createdAt)) / 60_000));
    const c = await deps.store.getCase(e.caseId);
    const resident = await deps.store.getResident(e.residentId);
    const orgId = e.orgId || resident?.orgId;
    const relevant = !!c && c.orgId === orgId && c.status !== 'closed';
    const stale = ageMinutes > maxAgeMinutes;
    entries.push({
      id: e.id, channel: e.channel, recipient: e.recipient, urgency: e.urgency, ...(e.kind ? { kind: e.kind } : {}),
      ageMinutes, caseId: e.caseId,
      eligible: relevant,
      // Emergency alerts always require a named operator confirmation.
      requiresEmergencyConfirmation: e.urgency === 'emergency',
      requiresStaleOverride: stale,
      ...(!relevant ? { reason: 'case_not_relevant' } : {}),
    });
  }
  return { entries, truncated: failed.length === 1000 };
}

export async function applyAuthFailedOutboxRecovery(
  deps: WorkerDeps,
  confirmedIds: string[],
  options: { maxAgeMinutes?: number; emergencyConfirmedIds?: string[]; staleOverrideIds?: string[] } = {},
): Promise<{ requeued: string[]; skipped: string[]; enqueueFailed: string[] }> {
  const review = await reviewAuthFailedOutboxRecovery(deps, options.maxAgeMinutes);
  const byId = new Map(review.entries.map((x) => [x.id, x]));
  const requeued: string[] = [];
  const skipped: string[] = [];
  const enqueueFailed: string[] = [];
  for (const id of [...new Set(confirmedIds)]) {
    const item = byId.get(id);
    if (!item?.eligible || (item.requiresEmergencyConfirmation && !options.emergencyConfirmedIds?.includes(id)) || (item.requiresStaleOverride && !options.staleOverrideIds?.includes(id))) {
      skipped.push(id); continue;
    }
    let changed = false;
    const entry = await deps.store.updateOutbox(id, (e) => {
      if (e.status !== 'failed' || e.lastError?.code !== 'provider_auth') return null;
      changed = true;
      const { leaseUntil: _lease, sentAt: _sent, providerId: _providerId, ...rest } = e;
      return { ...rest, status: 'pending', updatedAt: deps.now().toISOString() };
    });
    if (!changed) { skipped.push(id); continue; }
    try {
      await deps.queue.enqueue(buildAlertDispatchTask(entry.id, entry.attempts));
      requeued.push(id);
    } catch {
      enqueueFailed.push(id);
    }
  }
  return { requeued, skipped, enqueueFailed };
}
