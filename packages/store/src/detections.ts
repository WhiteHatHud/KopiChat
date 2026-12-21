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
  /**
   * Identifies the source of these signals (for example one call attempt). With it, creating the case is
   * create-if-absent and a signal already applied under the same key is not merged again.
   */
  signalKey?: string;
}

export interface RecordDetectionsResult {
  changes: CaseChange[];
  outbox: OutboxEntry[];
}

export function hashOutboxKey(idempotencyKey: string): string {
  return createHash('sha256').update(idempotencyKey).digest('hex');
}

async function mergeKeyed(
  store: Store,
  resident: Resident,
  d: Detection,
  opts: RecordDetectionsOptions,
  caseId: string,
  key: string,
): Promise<CaseChange> {
  let change: CaseChange | undefined;
  await store.mutateCase(caseId, (current) => {
    const r = mergeSignalsIntoCases([current], [d], opts.newId);
    change = r.changes[0];
    if ((current.signalKeys ?? []).includes(key)) return { case: current, events: [] };
    const merged = r.cases.find((c) => c.id === current.id) ?? r.cases[0]!;
    const next = { ...current, ...merged, signalKeys: [...(current.signalKeys ?? []), key] };
    if (!merged.staffUrgency) delete next.staffUrgency;
    return { case: next, events: [] };
  });
  return change!;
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
    const key = opts.signalKey;
    const open = (await store.listCasesByResident(resident.id)).find((c) => c.rule === d.rule && c.status !== 'closed');
    if (!open) {
      const { cases, changes: [change] } = mergeSignalsIntoCases([], [d], opts.newId);
      if (!key) {
        await store.putCase({ ...cases[0]!, orgId: resident.orgId });
        changes.push(change!);
        continue;
      }
      const fresh = { ...cases[0]!, orgId: resident.orgId, signalKeys: [key] };
      if (await store.createCaseIfAbsent(fresh)) {
        changes.push(change!);
        continue;
      }
      // Lost the race, or this key already made the case: apply to whatever is open now, if anything.
      const now = (await store.listCasesByResident(resident.id)).find((c) => c.rule === d.rule && c.status !== 'closed');
      if (!now) {
        changes.push(change!);
        continue;
      }
      changes.push(await mergeKeyed(store, resident, d, opts, now.id, key));
      continue;
    }
    if (key) {
      changes.push(await mergeKeyed(store, resident, d, opts, open.id, key));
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
