import { enqueueAlertDispatches, type TaskQueue } from '@kopichat/cloud';
import { createSilenceEscalation, type SilencePattern } from '@kopichat/core';
import { persistImpactSignals, type Resident, type Store } from '@kopichat/store';

export interface SilenceEscalationInput {
  resident: Resident;
  kind: SilencePattern;
  at: string;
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
      { now: new Date(input.at), appBaseUrl, newId },
    );
    const caseId = changes[0]!.caseId;
    if (notifications) {
      const pending = outbox.length ? outbox : (await store.listOutboxByCase(caseId)).filter((e) => e.status === 'pending');
      await enqueueAlertDispatches(notifications, pending.map((e) => e.id));
    }
    return caseId;
  }
}
