import {
  composeCompanionshipAlerts,
  evaluateCompanionship,
  rotationStartDate,
  shouldNotifyNokCompanionship,
  type CallSignal,
  type LonelinessAssessment,
} from '@kopichat/core';
import { hashOutboxKey } from './detections.js';
import type { CallRecord, OutboxEntry, Resident } from './model.js';
import type { Store } from './types.js';

export function collectCompanionshipSignals(calls: readonly CallRecord[]): CallSignal[] {
  return calls.map((c) => ({
    date: c.localDate ?? c.startedAt.slice(0, 10),
    tagIds: c.wellbeing?.tags.map((t) => t.id) ?? [],
    askedForContact: Boolean(c.analysis?.contactRequest),
  }));
}

export function evaluateSeniorCompanionship(
  resident: Resident,
  calls: readonly CallRecord[],
  asOf: string,
): LonelinessAssessment {
  const answers = calls.flatMap((c) => c.analysis?.answers ?? []);
  return evaluateCompanionship(answers, collectCompanionshipSignals(calls), asOf);
}

export interface LonelinessNoticeOptions {
  asOf: string;
  now: Date;
  appBaseUrl: string;
}

export async function queueCompanionshipNotice(
  store: Store,
  resident: Resident,
  calls: readonly CallRecord[],
  opts: LonelinessNoticeOptions,
): Promise<OutboxEntry[]> {
  if (!resident.consent?.shareMood || !resident.family) return [];
  const assessment = evaluateSeniorCompanionship(resident, calls, opts.asOf);
  if (!shouldNotifyNokCompanionship(assessment)) return [];
  const messages = composeCompanionshipAlerts(
    {
      residentId: resident.id,
      preferredName: resident.preferredName,
      cycleStart: rotationStartDate(resident.serviceStartedAt.slice(0, 10), opts.asOf),
      dashboardUrl: `${opts.appBaseUrl}/family`,
    },
    resident.family,
  );
  const createdAt = opts.now.toISOString();
  return store.enqueueOutbox(
    messages.map((m) => ({
      ...m,
      id: hashOutboxKey(m.idempotencyKey),
      residentId: resident.id,
      orgId: resident.orgId,
      familySharingRevision: resident.consent?.lastWithdrawal?.revision ?? 0,
      status: 'pending' as const,
      attempts: 0,
      createdAt,
    })),
  );
}
