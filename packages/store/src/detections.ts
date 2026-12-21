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

/**
 * Applies one signal under a key (see `RecordDetectionsOptions.signalKey`). The key is looked for in
 * every case of the resident, closed ones too, so a replay after the case was closed applies nothing.
 * The change returned always names a case that exists: if the case chosen is closed before the
 * transaction reads it, the signal goes to a new case that carries the key, and the closed one is
 * left alone.
 */
async function persistKeyed(store: Store, resident: Resident, d: Detection, opts: RecordDetectionsOptions, key: string): Promise<CaseChange> {
  for (let round = 0; round < 5; round++) {
    const all = await store.listCasesByResident(resident.id);
    const done = all.find((c) => c.signalKeys?.includes(key));
    if (done) {
      // A replay: nothing is written. If this key made the case, say so again so its alerts are composed again.
      const { changes: [replay] } = mergeSignalsIntoCases([], [d], () => done.id);
      if (done.signalKeys![0] === key) return replay!;
      const { changes: [merged] } = mergeSignalsIntoCases([done], [d], opts.newId);
      return merged!;
    }
    const open = all.find((c) => c.rule === d.rule && c.status !== 'closed');
    if (!open) {
      const { cases, changes: [change] } = mergeSignalsIntoCases([], [d], opts.newId);
      if (await store.createCaseIfAbsent({ ...cases[0]!, orgId: resident.orgId, signalKeys: [key] })) return change!;
      continue; // the id or the case was taken meanwhile: look again
    }
    let change: CaseChange | undefined;
    let created: Case | undefined;
    await store.mutateCase(open.id, (current) => {
      change = undefined;
      created = undefined;
      if ((current.signalKeys ?? []).includes(key)) {
        change = mergeSignalsIntoCases([current], [d], opts.newId).changes[0];
        return { case: current, events: [] };
      }
      const r = mergeSignalsIntoCases([current], [d], opts.newId);
      change = r.changes[0];
      created = r.cases.find((c) => c.id !== current.id);
      if (created) return { case: current, events: [] }; // closed under us: it receives nothing
      const merged = r.cases[0]!;
      const next = { ...current, ...merged, signalKeys: [...(current.signalKeys ?? []), key] };
      if (!merged.staffUrgency) delete next.staffUrgency;
      return { case: next, events: [] };
    });
    if (!created) return change!;
    if (await store.createCaseIfAbsent({ ...created, orgId: resident.orgId, signalKeys: [key] })) return change!;
  }
  throw new Error('Could not apply the signal: the cases kept changing');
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
    if (opts.signalKey) {
      changes.push(await persistKeyed(store, resident, d, opts, opts.signalKey));
      continue;
    }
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
