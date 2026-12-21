import { createHash } from 'node:crypto';
import {
  buildMinimalNokEmergencyAlert,
  composeCaseAlerts,
  mergeSignalsIntoCases,
  type Case,
  type CaseChange,
  type ContactChannel,
  type Detection,
} from '@kopichat/core';
import type { OutboxEntry, Resident } from './model.js';
import { buildSignalClaimId, type SignalClaimParts } from './signalClaims.js';
import type { Store } from './types.js';

export interface RecordDetectionsOptions {
  now: Date;
  newId: () => string;
  /** Origin of the KopiChat staff/family web app used for alert links. */
  appBaseUrl: string;
  /** Channels handled elsewhere (e.g. live emergency bridge already dialling staff & NOK). */
  skipChannels?: ContactChannel[];
  /**
   * With it (and exactly one detection) the signal is applied once per claim, atomically with its case
   * and alert entries (ADR 0008, round 8); a repeat returns the stored case and its entries.
   */
  signalClaim?: SignalClaimParts;
}

export interface RecordDetectionsResult {
  changes: CaseChange[];
  /** Unkeyed: the entries created now. Keyed: the claim's entries that are still pending, to be enqueued. */
  outbox: OutboxEntry[];
  /** True when a keyed signal had already been applied. */
  replayed: boolean;
}

export function hashOutboxKey(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey).digest('hex');
}

function composeOutbox(change: CaseChange, resident: Resident, opts: RecordDetectionsOptions): OutboxEntry[] {
  const skip = new Set(opts.skipChannels ?? []);
  const createdAt = opts.now.toISOString();
  return composeCaseAlerts(change, {
    residentName: resident.name,
    staff: resident.staff,
    ...(resident.family ? { family: resident.family } : {}),
    staffPhone: resident.staff.phone,
    caseUrl: `${opts.appBaseUrl}/staff/cases/${change.caseId}`,
    dashboardUrl: `${opts.appBaseUrl}/family`,
  })
    .filter((m) => !skip.has(m.channel))
    .map((m) => ({
      ...m,
      ...(m.recipient === 'family'
        ? {
            familySharingRevision: resident.consent?.lastWithdrawal?.revision ?? 0,
            familyAlertLocale: 'en' as const,
            ...(!resident.consent?.shareMood ? buildMinimalNokEmergencyAlert(resident.name, m.channel) : {}),
          }
        : {}),
      id: hashOutboxKey(m.idempotencyKey),
      residentId: resident.id,
      orgId: resident.orgId,
      status: 'pending' as const,
      attempts: 0,
      createdAt,
    }));
}

/**
 * Persists impact signals (I1–I5) into the senior's open cases and enqueues resulting outbox alerts.
 * With `opts.signalClaim` the one signal is applied atomically and once (see `Store.applyKeyedSignal`).
 */
export async function persistImpactSignals(
  store: Store,
  resident: Resident,
  detections: Detection[],
  opts: RecordDetectionsOptions,
): Promise<RecordDetectionsResult> {
  if (opts.signalClaim) {
    if (detections.length !== 1) throw new Error('A signal claim covers exactly one detection');
    const claim = opts.signalClaim;
    const claimId = buildSignalClaimId({ orgId: resident.orgId, residentId: resident.id, ...claim });
    const r = await store.applyKeyedSignal({
      ...claim,
      claimId,
      orgId: resident.orgId,
      residentId: resident.id,
      detection: detections[0]!,
      newCaseId: `${claim.source}-${claimId}`,
      compose: (change) => composeOutbox(change, resident, opts),
      now: opts.now.toISOString(),
    });
    return { changes: [r.change], outbox: r.outbox.filter((e) => e.status === 'pending'), replayed: r.replayed };
  }

  const changes: CaseChange[] = [];
  for (const d of detections) {
    const open = (await store.listCasesByResident(resident.id)).find((c) => c.rule === d.rule && c.status !== 'closed');
    if (!open) {
      const { cases, changes: [change] } = mergeSignalsIntoCases([], [d], opts.newId);
      await store.putCase({ ...cases[0]!, orgId: resident.orgId });
      changes.push(change!);
      continue;
    }
    let change: CaseChange | undefined;
    let created: Case | undefined;
    await store.mutateCase(open.id, (current) => {
      const r = mergeSignalsIntoCases([current], [d], opts.newId);
      change = r.changes[0];
      created = r.cases.find((c) => c.id !== current.id);
      if (created) return { case: current, events: [] };
      const next = { ...current, ...r.cases[0]! };
      if (!r.cases[0]!.staffUrgency) delete next.staffUrgency;
      return { case: next, events: [] };
    });
    if (created) await store.putCase({ ...created, orgId: resident.orgId });
    changes.push(change!);
  }

  const outbox = await store.enqueueOutbox(changes.flatMap((change) => composeOutbox(change, resident, opts)));
  return { changes, outbox, replayed: false };
}
