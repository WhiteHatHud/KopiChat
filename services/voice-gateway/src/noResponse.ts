import { enqueueAlertDispatches, type TaskQueue } from '@kopichat/cloud';
import { createSilenceEscalation, type SilencePattern } from '@kopichat/core';
import { createHash } from 'node:crypto';
import { persistImpactSignals, type Resident, type Store } from '@kopichat/store';

export interface SilenceEscalationInput {
  resident: Resident;
  kind: SilencePattern;
  at: string;
  /**
   * One alert per call attempt (ADR 0008): the ids this makes are derived from it, so two callers
   * with the same key write the same case rather than two. Without one, `newId` is used.
   */
  idempotencyKey?: string;
}

export interface SilenceEscalator {
  flag(input: SilenceEscalationInput): Promise<string>;
}

/**
 * Flags unanswered check-in prompts immediately under I1 so AAC staff and next-of-kin are alerted.
 * No live emergency bridge or symptom quote is invented; the call recording and ending reason explain the observation.
 */
export class SilenceEscalationHandler implements SilenceEscalator {
  constructor(private readonly deps: { store: Store; appBaseUrl: string; newId: () => string; notifications?: TaskQueue }) {}

  async flag(input: SilenceEscalationInput): Promise<string> {
    const { store, appBaseUrl, newId, notifications } = this.deps;
    const { changes, outbox } = await persistImpactSignals(
      store,
      input.resident,
      [createSilenceEscalation(input.resident.id, input.kind, input.at)],
      { now: new Date(input.at), appBaseUrl, newId: input.idempotencyKey ? derivedIds(input.idempotencyKey) : newId, ...(input.idempotencyKey ? { signalKey: input.idempotencyKey } : {}) },
    );
    const caseId = changes[0]!.caseId;
    if (notifications) {
      const pending = outbox.length ? outbox : (await store.listOutboxByCase(caseId)).filter((e) => e.status === 'pending');
      await enqueueAlertDispatches(notifications, pending.map((e) => e.id));
    }
    return caseId;
  }
}

/** Ids that are the same for the same key, in the same order, so a repeated call writes the same documents. */
function derivedIds(key: string): () => string {
  const base = createHash('sha256').update(key).digest('hex');
  let n = 0;
  return () => `silence-${base}${n++ ? `-${n - 1}` : ''}`;
}
