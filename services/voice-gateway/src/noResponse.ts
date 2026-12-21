import { buildAlertDispatchTask, type TaskQueue } from '@kopichat/cloud';
import { createSilenceEscalation, type SilencePattern } from '@kopichat/core';
import { persistImpactSignals, silenceClaimFor, type Resident, type Store } from '@kopichat/store';

export interface SilenceEscalationInput {
  resident: Resident;
  kind: SilencePattern;
  at: string;
  /**
   * The call and connection attempt this alert is about (ADR 0008, round 8). One alert is applied per
   * claim, atomically with its case and alert entries, however many callers raise it.
   */
  claim: { callId: string; attemptId?: string; stream?: number };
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
      { now: new Date(input.at), appBaseUrl, newId, signalClaim: silenceClaimFor(input.claim) },
    );
    // Nothing was committed if the store failed (the error reaches the caller). Entries that are
    // already committed but not yet sent come back as pending on a replay, so a failed enqueue is
    // recovered by a repeat or by the notifier's sweep; task names make a repeat harmless.
    // Under each entry's stored attempt count, as the notifier's sweep queues them.
    if (notifications) await Promise.allSettled(outbox.map((e) => notifications.enqueue(buildAlertDispatchTask(e.id, e.attempts))));
    return changes[0]!.caseId;
  }
}
