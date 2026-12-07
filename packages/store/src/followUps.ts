import {
  FOLLOW_UP_UNCONFIRMED_TEXT,
  cancelStaffFollowUp,
  recordFollowUpAsked,
  settleFollowUpFromCall,
  validateStaffPrompt,
  type FollowUp,
  type FollowUpReview,
  type Turn,
} from '@kopichat/core';
import { SYSTEM_ACTOR, type CaseEvent, type StoredCase } from './model.js';
import type { Store } from './types.js';

export interface FollowUpRef {
  caseId: string;
  followUp: FollowUp;
}

/** Follow-up prompts are permitted on open non-emergency cases (I2–I5). */
export const allowsFollowUpPrompt = (c: Pick<StoredCase, 'status' | 'rule'>) => c.status !== 'closed' && c.rule !== 'I1';

const replaceFollowUp = (all: FollowUp[] | undefined, next: FollowUp) => (all ?? []).map((f) => (f.id === next.id ? next : f));

/** Atomically reserves at most one approved staff follow-up question for an active call. */
export async function reserveNextFollowUp(store: Store, residentId: string, callId: string, now: Date): Promise<FollowUpRef | null> {
  const all = await store.listCasesByResident(residentId);
  for (const c of all) {
    const again = c.followUps?.find((f) => f.askedCallId === callId);
    if (again) return again.status === 'asked' ? { caseId: c.id, followUp: again } : null;
  }
  const candidates = all
    .filter(allowsFollowUpPrompt)
    .flatMap((c) => (c.followUps ?? []).filter((f) => f.status === 'approved').map((followUp) => ({ caseId: c.id, followUp })))
    .filter((x) => validateStaffPrompt(x.followUp.question).ok)
    .sort((a, b) => (a.followUp.approvedAt ?? '').localeCompare(b.followUp.approvedAt ?? '') || a.followUp.id.localeCompare(b.followUp.id));
  for (const candidate of candidates) {
    const won: { followUp?: FollowUp } = {};
    await store.mutateCase(candidate.caseId, (current) => {
      delete won.followUp;
      const f = current.followUps?.find((x) => x.id === candidate.followUp.id);
      if (f?.status === 'asked' && f.askedCallId === callId) {
        won.followUp = f;
        return { case: current, events: [] };
      }
      if (!f || f.status !== 'approved' || !allowsFollowUpPrompt(current)) return { case: current, events: [] };
      won.followUp = recordFollowUpAsked(f, callId, now.toISOString());
      return { case: { ...current, followUps: replaceFollowUp(current.followUps, won.followUp) }, events: [] };
    });
    if (won.followUp) return { caseId: candidate.caseId, followUp: won.followUp };
  }
  return null;
}

/** Finds the staff follow-up question attached to `callId`, even if its case has since closed. */
export async function locateActiveFollowUp(store: Store, residentId: string, callId: string): Promise<FollowUpRef | null> {
  for (const c of await store.listCasesByResident(residentId)) {
    const followUp = c.followUps?.find((f) => f.status === 'asked' && f.askedCallId === callId);
    if (followUp) return { caseId: c.id, followUp };
  }
  return null;
}

function buildSettledEvent(c: StoredCase, f: FollowUp, at: string, id: string): CaseEvent | null {
  if (f.status === 'answered') {
    return {
      id,
      caseId: c.id,
      at,
      actorUid: SYSTEM_ACTOR,
      type: 'follow_up_answered',
      autoUrgency: c.autoUrgency,
      reason: `“${f.question}” ${f.result?.answer ?? ''}`.trim(),
    };
  }
  if (f.status === 'unconfirmed' && f.result && f.result.outcome !== 'answered') {
    return {
      id,
      caseId: c.id,
      at,
      actorUid: SYSTEM_ACTOR,
      type: 'follow_up_unconfirmed',
      autoUrgency: c.autoUrgency,
      reason: `“${f.question}” ${FOLLOW_UP_UNCONFIRMED_TEXT[f.result.outcome]}`,
    };
  }
  return null;
}

export async function completeFollowUpFromCall(
  store: Store,
  ref: FollowUpRef,
  callId: string,
  transcript: Turn[],
  review: FollowUpReview | null | undefined,
  now: Date,
  newId: () => string,
  final = true,
): Promise<FollowUp | null> {
  const at = now.toISOString();
  const done: { followUp?: FollowUp } = {};
  await store.mutateCase(ref.caseId, (current) => {
    delete done.followUp;
    const f = current.followUps?.find((x) => x.id === ref.followUp.id);
    if (!f) return { case: current, events: [] };
    let next = settleFollowUpFromCall(f, callId, transcript, review, at, final);
    if (next === f) return { case: current, events: [] };
    if (next.status === 'approved' && !allowsFollowUpPrompt(current)) next = cancelStaffFollowUp(next, at);
    done.followUp = next;
    const event = buildSettledEvent(current, next, at, newId());
    return { case: { ...current, followUps: replaceFollowUp(current.followUps, next) }, events: event ? [event] : [] };
  });
  return done.followUp ?? null;
}
