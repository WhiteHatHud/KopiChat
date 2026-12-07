import { enqueueAlertDispatches, type TaskQueue } from '@kopichat/cloud';
import type { AcuteCategory, Detection } from '@kopichat/core';
import { persistImpactSignals, type OutboxEntry, type Resident, type Store } from '@kopichat/store';

export const LIVE_BRIDGE_TASK_PATH = '/tasks/emergency-transfer';

export interface AcuteEscalationInput {
  resident: Resident;
  callId: string;
  quote: string;
  /** From the in-call I1 watcher, or `reported_by_agent` when Gemini called report_emergency. */
  category: AcuteCategory | 'reported_by_agent';
  confidence: number;
  startMs?: number;
  endMs?: number;
  /** Gemini's description when it reported the emergency. */
  symptom?: string;
}

export interface AcuteEscalator {
  raise(input: AcuteEscalationInput): Promise<void>;
}

/**
 * Tracks how many calls on this instance are actively arranging emergency help.
 * Read by the health probe so background checks pause while an active I1 escalation is in progress.
 */
export class ActiveEmergencyTracker {
  private count = 0;

  get active(): boolean {
    return this.count > 0;
  }

  enter(): void {
    this.count++;
  }

  leave(): void {
    if (this.count > 0) this.count--;
  }
}

const ACUTE_SUMMARIES: Record<AcuteCategory, string> = {
  chest_pain: 'Reported chest pain or pressure during the call',
  breathing: 'Reported trouble breathing during the call',
  unable_to_move: 'Reported being unable to move or get up during the call',
  stroke_signs: 'Described possible stroke signs during the call',
  loss_of_consciousness: 'Reported fainting or nearly losing consciousness during the call',
  severe_bleeding: 'Reported heavy bleeding during the call',
  fear_of_dying: 'Said they feel they might be dying during the call',
  calling_for_help: 'Asked for help during the call',
  sudden_headache: 'Described a sudden or worst-ever headache during the call',
  vision_loss: 'Reported losing their sight or seeing double during the call',
  balance_loss: 'Reported suddenly losing their balance during the call',
};

export function formatAcuteSummary(input: Pick<AcuteEscalationInput, 'category' | 'symptom'>): string {
  if (input.category !== 'reported_by_agent') return ACUTE_SUMMARIES[input.category];
  const symptom = input.symptom?.trim().slice(0, 80);
  return symptom ? `Reported a possible emergency during the call (${symptom})` : 'Reported a possible emergency during the call';
}

/**
 * DET-01 / NTF-01: records the I1 emergency case, queues SMS/email/push to AAC staff and next-of-kin,
 * and asks the telephony service to phone them and bridge the live call. Every step is idempotent.
 */
export class AcuteEmergencyHandler implements AcuteEscalator {
  constructor(
    private readonly deps: {
      store: Store;
      queue: TaskQueue;
      /** Notification worker queue; without it the worker's sweep sends within about two minutes. */
      notifications?: TaskQueue;
      appBaseUrl: string;
      now: () => Date;
      newId: () => string;
    },
  ) {}

  async raise(i: AcuteEscalationInput): Promise<void> {
    const { store, queue, now, newId, appBaseUrl } = this.deps;
    // A retry after a later step failed: the detection is on the case already, so it is not added twice.
    const recorded = (await store.getCall(i.resident.id, i.callId))?.emergency;
    let caseId = recorded?.caseId;
    let outbox: OutboxEntry[] = [];
    if (!caseId) {
      const at = now().toISOString();
      const detection: Detection = {
        residentId: i.resident.id,
        rule: 'I1',
        urgency: 'emergency',
        confidence: i.confidence,
        summary: formatAcuteSummary(i),
        evidence: [{ callId: i.callId, quote: i.quote, ...(i.startMs !== undefined ? { startMs: i.startMs } : {}), ...(i.endMs !== undefined ? { endMs: i.endMs } : {}) }],
        detectedAt: at,
      };
      const result = await persistImpactSignals(store, i.resident, [detection], {
        now: now(),
        newId,
        appBaseUrl,
        // The live bridge itself phones next-of-kin and AAC staff.
        skipChannels: ['voice'],
      });
      outbox = result.outbox;
      const newCaseId = result.changes[0]!.caseId;
      caseId = newCaseId;
      await store.updateCall(i.resident.id, i.callId, (c) => (c.emergency ? null : {
        ...c,
        emergency: { at, caseId: newCaseId, ...(c.mediaExpiredAt ? {} : { quote: i.quote }) },
      }));
    }
    await queue.enqueue({
      name: `emergency-${i.resident.id}-${i.callId}`,
      path: LIVE_BRIDGE_TASK_PATH,
      body: { residentId: i.resident.id, callId: i.callId },
    });
    if (this.deps.notifications) {
      // A retried raise creates no new entries, so queue whatever is still pending for the case.
      const pending = outbox.length ? outbox : (await store.listOutboxByCase(caseId)).filter((e) => e.status === 'pending');
      await enqueueAlertDispatches(this.deps.notifications, pending.map((e) => e.id));
    }
  }
}
