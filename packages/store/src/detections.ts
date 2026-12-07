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
import type { Store } from './types.js';

export interface RecordDetectionsOptions {
  now: Date;
  newId: () => string;
  /** Origin of the KopiChat staff/family web app used for alert links. */
  appBaseUrl: string;
  /** Channels handled elsewhere (e.g. live emergency bridge already dialling staff & NOK). */
  skipChannels?: ContactChannel[];
}

export interface RecordDetectionsResult {
  changes: CaseChange[];
  outbox: OutboxEntry[];
}

export function hashOutboxKey(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey).digest('hex');
}

/**
 * Persists impact signals (I1–I5) into the senior's open cases and enqueues resulting outbox alerts.
 */
export async function persistImpactSignals(
  store: Store,
  resident: Resident,
  detections: Detection[],
  opts: RecordDetectionsOptions,
): Promise<RecordDetectionsResult> {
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

  const skip = new Set(opts.skipChannels ?? []);
  const createdAt = opts.now.toISOString();
  const entries: OutboxEntry[] = changes.flatMap((change) =>
    composeCaseAlerts(change, {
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
      })),
  );
  const outbox = await store.enqueueOutbox(entries);
  return { changes, outbox };
}
