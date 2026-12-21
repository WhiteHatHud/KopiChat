import { buildAlertDispatchTask, type TaskQueue } from '@kopichat/cloud';
import { buildMinimalNokEmergencyAlert } from '@kopichat/core';
import {
  attachAlertReceiptToCase,
  isOrgVerifiedForOutreach,
  isSandboxOrg,
  isTargetAddressPermitted,
  NotFoundError,
  type DeliveryFailure,
  type Organization,
  type OutboxEntry,
  type Store,
} from '@kopichat/store';
import { DeliveryError, type Senders } from './channels.js';

/**
 * A push token says nothing about whose phone it is. Tokens are only ever collected from the
 * next-of-kin contact's own account, so a push is allowed when that contact is one of the test destinations.
 */
async function isSandboxTargetReachable(store: Store, org: Organization, entry: OutboxEntry): Promise<boolean> {
  if (entry.channel !== 'push') return isTargetAddressPermitted(org, entry.channel, entry.address);
  const family = (await store.getResident(entry.residentId))?.family;
  if (entry.recipient !== 'family' || !family?.pushTokens?.includes(entry.address)) return false;
  return isTargetAddressPermitted(org, 'sms', family.sms) || isTargetAddressPermitted(org, 'email', family.email);
}

export interface WorkerDeps {
  store: Store;
  senders: Senders;
  queue: TaskQueue;
  now: () => Date;
  config: { maxAttempts: number; leaseSec: number; sweepAgeSec: number; authRecoveryMaxAgeMin?: number };
}

export type DeliveryOutcome =
  | { outcome: 'sent'; providerId?: string }
  | { outcome: 'skipped' | 'failed'; error: DeliveryFailure }
  /** Retryable failure; the caller answers 503 so Cloud Tasks tries again with backoff. */
  | { outcome: 'retry'; error: DeliveryFailure }
  /** Another worker holds the lease. */
  | { outcome: 'busy' }
  /** Already finished earlier (a duplicate task). */
  | { outcome: 'done'; status: OutboxEntry['status'] }
  | { outcome: 'not_found' };

const OUTBOX_ID = /^[a-f0-9]{64}$/;

export function extractOutboxTaskId(body: unknown): string | null {
  const id = (body as { outboxId?: unknown } | null)?.outboxId;
  return typeof id === 'string' && OUTBOX_ID.test(id) ? id : null;
}

function toDeliveryFailure(err: unknown): DeliveryFailure {
  if (err instanceof DeliveryError) return { ...(err.code ? { code: err.code } : {}), message: err.message, retryable: err.retryable };
  return { message: (err as Error)?.message ?? String(err), retryable: true };
}

/**
 * Sends one outbox entry at most once at a time: a lease guards against concurrent duplicate
 * tasks, and finished entries are never sent again. A crash between the provider accepting the
 * message and the status write can still repeat it (at-least-once).
 */
export async function dispatchOutboxEntry(deps: WorkerDeps, id: string): Promise<DeliveryOutcome> {
  const { store, config } = deps;
  const now = deps.now();
  const nowIso = now.toISOString();
  let claimed = false;
  let entry: OutboxEntry;
  try {
    entry = await store.updateOutbox(id, (e) => {
      claimed = false;
      if (e.status !== 'pending') return null;
      if (e.leaseUntil && e.leaseUntil > nowIso) return null;
      claimed = true;
      return { ...e, attempts: e.attempts + 1, leaseUntil: new Date(now.getTime() + config.leaseSec * 1000).toISOString(), updatedAt: nowIso };
    });
  } catch (err) {
    if (err instanceof NotFoundError) return { outcome: 'not_found' };
    throw err;
  }
  if (!claimed) {
    if (entry.status === 'pending') return { outcome: 'busy' };
    if (entry.status === 'sent') await attachAlertReceiptToCase(store, entry);
    return { outcome: 'done', status: entry.status };
  }

  const finish = (patch: Partial<OutboxEntry>) =>
    store.updateOutbox(id, (e) => {
      const { leaseUntil: _lease, ...rest } = e;
      return { ...rest, ...patch, updatedAt: deps.now().toISOString() };
    });

  // Not held for later: an alert sent days late, once the organisation is verified, would mislead.
  // An entry written by a service from before organisations has none of its own; its resident's decides.
  const orgId = entry.orgId || (await store.getResident(entry.residentId))?.orgId;
  const org = orgId ? await store.getOrganization(orgId) : null;
  if (!isOrgVerifiedForOutreach(org)) {
    const error = {
      code: 'organization_unverified',
      message: 'KopiChat has not verified this organisation yet, so it sends nothing for it',
      retryable: false,
    };
    await finish({ status: 'skipped', lastError: error });
    return { outcome: 'skipped', error };
  }
  if (isSandboxOrg(org) && !(await isSandboxTargetReachable(store, org, entry))) {
    const error = {
      code: 'destination_not_allowed',
      message: 'This is a sandbox organisation, and the address is not one of its registered test destinations',
      retryable: false,
    };
    await finish({ status: 'skipped', lastError: error });
    return { outcome: 'skipped', error };
  }

  const sender = deps.senders[entry.channel];
  if (!sender) {
    const error = { code: 'channel_disabled', message: `${entry.channel} is not configured`, retryable: false };
    await finish({ status: 'skipped', lastError: error });
    return { outcome: 'skipped', error };
  }

  let outgoing = entry;
  if (entry.recipient === 'family' && (entry.kind === 'loneliness' || (!entry.kind && entry.urgency === 'emergency'))) {
    const resident = await store.getResident(entry.residentId);
    if (!resident || resident.orgId !== orgId) {
      const error = { code: 'resident_unavailable', message: 'The resident is no longer available for this notification', retryable: false };
      await finish({ status: 'skipped', lastError: error });
      return { outcome: 'skipped', error };
    }
    const consent = resident.consent;
    const allowed = consent?.shareMood && (consent.lastWithdrawal?.revision ?? 0) === (entry.familySharingRevision ?? 0);
    if (!allowed) {
      if (entry.kind === 'loneliness') {
        const error = { code: 'family_sharing_not_allowed', message: "This update no longer has the senior's sharing approval", retryable: false };
        await finish({ status: 'skipped', lastError: error });
        return { outcome: 'skipped', error };
      }
      outgoing = { ...entry, ...buildMinimalNokEmergencyAlert(resident.name, entry.channel) };
    }
  }

  let providerId: string | undefined;
  try {
    ({ providerId } = await sender.send(outgoing));
  } catch (err) {
    const error = toDeliveryFailure(err);
    if (error.code === 'destination_not_allowed') {
      await finish({ status: 'skipped', lastError: error });
      return { outcome: 'skipped', error };
    }
    if (error.retryable && entry.attempts < config.maxAttempts) {
      await finish({ lastError: error });
      return { outcome: 'retry', error };
    }
    await finish({ status: 'failed', lastError: error });
    return { outcome: 'failed', error };
  }

  const sent = await finish({
    status: 'sent', sentAt: deps.now().toISOString(), ...(providerId ? { providerId } : {}),
    ...(outgoing !== entry ? { subject: outgoing.subject, body: outgoing.body } : {}),
  });
  await attachAlertReceiptToCase(store, sent);
  return { outcome: 'sent', ...(providerId ? { providerId } : {}) };
}

export interface SweepResult {
  queued: number;
  errors: string[];
}

/** Safety net (Cloud Scheduler, every minute): re-queues pending entries whose task was lost. */
export async function requeueStaleOutboxEntries(deps: WorkerDeps, limit = 200): Promise<SweepResult> {
  const now = deps.now();
  const nowIso = now.toISOString();
  const staleBefore = new Date(now.getTime() - deps.config.sweepAgeSec * 1000).toISOString();
  const due = (await deps.store.listPendingOutbox(limit)).filter(
    (e) => (e.updatedAt ?? e.createdAt) <= staleBefore && !(e.leaseUntil && e.leaseUntil > nowIso),
  );
  const results = await Promise.allSettled(due.map((e) => deps.queue.enqueue(buildAlertDispatchTask(e.id, e.attempts))));
  const errors = results.flatMap((r, i) => (r.status === 'rejected' ? [`${due[i]!.id}: ${(r.reason as Error)?.message ?? r.reason}`] : []));
  return { queued: due.length - errors.length, errors };
}
