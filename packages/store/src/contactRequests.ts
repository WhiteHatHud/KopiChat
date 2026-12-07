import { prepareCallbackMessage, type ContactRequest } from '@kopichat/core';
import { hashOutboxKey } from './detections.js';
import type { OutboxApproval, OutboxEntry, Resident } from './model.js';
import { NotFoundError, type Store } from './types.js';

/**
 * Persists a senior's callback request to the outbox (holding non-registered numbers for approval).
 */
export async function persistCallbackRequest(
  store: Store,
  resident: Resident,
  callId: string,
  request: ContactRequest,
  now: Date,
): Promise<OutboxEntry | null> {
  const plan = prepareCallbackMessage(request, {
    callId,
    preferredName: resident.preferredName,
    ...(resident.family ? { family: resident.family } : {}),
  });
  if (!plan) return null;
  const entry: OutboxEntry = {
    ...plan.message,
    id: hashOutboxKey(plan.message.idempotencyKey),
    residentId: resident.id,
    orgId: resident.orgId,
    status: plan.needsApproval ? 'awaiting_approval' : 'pending',
    attempts: 0,
    createdAt: now.toISOString(),
    requestedFor: request.who.slice(0, 80),
  };
  const [created] = await store.enqueueOutbox([entry]);
  return created ?? null;
}

export type ApprovalOutcome = 'approved' | 'rejected' | 'already_decided';

export interface ApprovalResult {
  outcome: ApprovalOutcome;
  entry: OutboxEntry;
}

/**
 * Records AAC staff or next-of-kin approval/rejection on a held callback SMS.
 */
export async function resolveCallbackApproval(
  store: Store,
  id: string,
  approval: OutboxApproval,
): Promise<ApprovalResult> {
  let outcome: ApprovalOutcome = 'already_decided';
  const entry = await store.updateOutbox(id, (e) => {
    if (e.status !== 'awaiting_approval') return null;
    outcome = approval.decision;
    return {
      ...e,
      status: approval.decision === 'approved' ? ('pending' as const) : ('rejected' as const),
      approval,
      updatedAt: approval.at,
    };
  });
  if (entry.kind !== 'contact_request') throw new NotFoundError('Contact request');
  return { outcome, entry };
}
