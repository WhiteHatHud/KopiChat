import type { Detection } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { hashOutboxKey, persistImpactSignals } from '../src/detections.js';
import { buildSignalClaimId, chooseOpenCase, silenceClaimFor } from '../src/signalClaims.js';
import { MemoryStore } from '../src/memory.js';
import type { Resident, StoredCase } from '../src/model.js';

const NOW = new Date('2026-10-13T01:00:00.000Z');
const resident = {
  id: 'res-1',
  orgId: 'org-1',
  name: 'Mdm Tan',
  staff: { name: 'Wei Ling', phone: '+6591000001', email: 'staff@example.test' },
  family: { name: 'Alice', sms: '+6591000002', email: 'alice@example.test' },
} as unknown as Resident;
const silence = (at = NOW.toISOString()): Detection => ({
  residentId: 'res-1', rule: 'I1', urgency: 'emergency', confidence: 1, noResponse: 'silent_after_greeting',
  summary: 'No response after all check-in prompts.', evidence: [], detectedAt: at,
});
const speechI1: Detection = { ...silence(), noResponse: undefined as never, summary: 'Chest pain', evidence: [{ callId: 'c1', quote: 'My chest hurts' }] };
let n = 0;
const opts = (attemptId?: string, callId = 'call-1', extra: Record<string, unknown> = {}) => ({
  now: NOW,
  appBaseUrl: 'https://app.example',
  newId: () => `plain-${++n}`,
  ...(attemptId ? { signalClaim: silenceClaimFor({ callId, attemptId }) } : {}),
  ...extra,
});
const claimOf = (attemptId: string, callId = 'call-1') => buildSignalClaimId({ orgId: 'org-1', residentId: 'res-1', ...silenceClaimFor({ callId, attemptId }) });
const close = (store: MemoryStore, id: string) => store.mutateCase(id, (c) => ({ case: { ...c, status: 'closed' } as StoredCase, events: [] }));

describe('claim ids', () => {
  it('are a full SHA-256 over org, resident, source, call and attempt, and differ in each', () => {
    const base = { orgId: 'o', residentId: 'r', source: 'silence', callId: 'c', attemptId: 'a' };
    const id = buildSignalClaimId(base);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    for (const k of Object.keys(base) as (keyof typeof base)[]) expect(buildSignalClaimId({ ...base, [k]: 'x' })).not.toBe(id);
  });
  it('are the same for the gateway and the analyzer on a legacy call, which has a stream and no attempt', () => {
    expect(silenceClaimFor({ callId: 'c', stream: 2 })).toEqual(silenceClaimFor({ callId: 'c', attemptId: 's2' }));
    expect(silenceClaimFor({ callId: 'c' })).toMatchObject({ attemptId: 'legacy' });
    expect(silenceClaimFor({ callId: 'c', attemptId: 'att-1', stream: 2 })).toMatchObject({ attemptId: 'att-1' });
  });
});

describe('replay', () => {
  it('writes nothing for a signal already applied and returns the case and the pending entries', async () => {
    const store = new MemoryStore();
    const first = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    const before = await store.listOutboxByCase(first.changes[0]!.caseId);
    const again = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(first.replayed).toBe(false);
    expect(again.replayed).toBe(true);
    expect(again.changes[0]).toMatchObject({ type: 'created', caseId: first.changes[0]!.caseId });
    expect(again.outbox.map((e) => e.id).sort()).toEqual(first.outbox.map((e) => e.id).sort());
    expect(await store.listOutboxByCase(first.changes[0]!.caseId)).toEqual(before);
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
    expect((await store.listCasesByResident('res-1'))[0]!.detections).toHaveLength(1);
  });

  it('answers a signal merged later (k2) after its case closed with that case, not a new one', async () => {
    const store = new MemoryStore();
    const a = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    const b = await persistImpactSignals(store, resident, [silence()], opts('att-2'));
    expect(b.changes[0]).toMatchObject({ caseId: a.changes[0]!.caseId });
    await close(store, a.changes[0]!.caseId);
    const replay = await persistImpactSignals(store, resident, [silence()], opts('att-2'));
    expect(replay.replayed).toBe(true);
    expect(replay.changes[0]!.caseId).toBe(a.changes[0]!.caseId);
    expect(replay.changes[0]!.type).toBe(b.changes[0]!.type); // the transition it first had, not 'created'
    expect(await store.getCase(replay.changes[0]!.caseId)).not.toBeNull();
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
    expect((await store.getCase(a.changes[0]!.caseId))!.detections).toHaveLength(2);
  });

  it('keeps the original alert transition and entries, whatever state the case is in now', async () => {
    const store = new MemoryStore();
    const first = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    const ids = first.outbox.map((e) => e.id).sort();
    expect(ids.every((id, i) => id === hashOutboxKey(first.outbox.find((e) => e.id === id)!.idempotencyKey) && i >= 0)).toBe(true);
    await store.updateOutbox(first.outbox[0]!.id, (e) => ({ ...e, status: 'sent' }));
    const again = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(again.outbox.map((e) => e.id)).not.toContain(first.outbox[0]!.id); // sent: nothing to enqueue
    expect(again.outbox).toHaveLength(first.outbox.length - 1);
    expect(await store.getSignalClaim(claimOf('att-1'))).toMatchObject({ caseId: first.changes[0]!.caseId, outboxIds: expect.arrayContaining(ids) });
  });
});

describe('one signal, one case', () => {
  it('two concurrent writers of one claim create one case, one claim and one set of entries', async () => {
    const store = new MemoryStore();
    const both = await Promise.all([
      persistImpactSignals(store, resident, [silence()], opts('att-1')),
      persistImpactSignals(store, resident, [silence()], opts('att-1')),
    ]);
    expect(both.filter((r) => r.replayed)).toHaveLength(1);
    expect(both[0]!.changes[0]!.caseId).toBe(both[1]!.changes[0]!.caseId);
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections).toHaveLength(1);
    const entries = await store.listOutboxByCase(cases[0]!.id);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it('keeps the signal in one case when writer A has read the claim and is held before it commits', async () => {
    // Writer A reads the claim (absent) and is held; an unkeyed caller opens an I1 case and writer B
    // applies the same claim; then A goes on. (A MemoryStore body is atomic, so the pause is placed
    // around it: A's read is stale by the time it commits. A real interleaving inside Firestore's
    // transaction needs the emulator.)
    const store = new MemoryStore();
    const apply = store.applyKeyedSignal.bind(store);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    store.applyKeyedSignal = async (input) => {
      if (first) {
        first = false;
        expect(await store.getSignalClaim(input.claimId)).toBeNull(); // A's read
        await gate;
      }
      return apply(input);
    };
    const a = persistImpactSignals(store, resident, [silence()], opts('att-1'));
    await persistImpactSignals(store, resident, [speechI1], opts()); // unkeyed I1 case
    const b = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    release();
    const ra = await a;
    expect(b.replayed).toBe(false);
    expect(ra.replayed).toBe(true);
    expect(ra.changes[0]!.caseId).toBe(b.changes[0]!.caseId);
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections.filter((d) => d.noResponse)).toHaveLength(1);
    const entries = await store.listOutboxByCase(cases[0]!.id);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it('prefers an open case to an in-progress one', async () => {
    const store = new MemoryStore();
    const base = (await persistImpactSignals(store, resident, [speechI1], opts())).changes[0]!.caseId;
    await store.mutateCase(base, (c) => ({ case: { ...c, status: 'in_progress' } as StoredCase, events: [] }));
    await store.putCase({ ...(await store.getCase(base))!, id: 'open-one', status: 'open', detections: [] });
    const r = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(r.changes[0]!.caseId).toBe('open-one');
  });
});

describe('atomicity', () => {
  it('writes nothing when composing the alerts fails, and the retry succeeds with the same ids', async () => {
    const store = new MemoryStore();
    const broken = { ...resident, staff: undefined } as unknown as Resident;
    await expect(persistImpactSignals(store, broken, [silence()], opts('att-1'))).rejects.toThrow();
    expect(await store.listCasesByResident('res-1')).toHaveLength(0);
    expect(await store.getSignalClaim(claimOf('att-1'))).toBeNull();
    expect(await store.listPendingOutbox(100)).toHaveLength(0);
    const ok = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(ok.replayed).toBe(false);
    expect(ok.outbox.length).toBeGreaterThan(0);
  });

  it('commits when an entry composed for the signal already exists, without duplicating it', async () => {
    const store = new MemoryStore();
    // Compose once to learn an id, plant it, then apply the claim.
    const probe = new MemoryStore();
    const planted = (await persistImpactSignals(probe, resident, [silence()], opts('att-1'))).outbox[0]!;
    await store.enqueueOutbox([{ ...planted, caseId: 'elsewhere' }]);
    const r = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(r.replayed).toBe(false);
    expect((await store.getOutbox(planted.id))!.caseId).toBe('elsewhere'); // left as it was
    expect(await store.getSignalClaim(claimOf('att-1'))).toMatchObject({ outboxIds: expect.arrayContaining([planted.id]) });
    const all = await store.listPendingOutbox(100);
    expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
  });

  it('leaves entries pending when nothing enqueued them, and a replay hands them back without new entries', async () => {
    const store = new MemoryStore();
    const first = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    const count = (await store.listPendingOutbox(100)).length;
    const again = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    const third = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(again.outbox.map((e) => e.id).sort()).toEqual(first.outbox.map((e) => e.id).sort());
    expect(third.outbox).toHaveLength(again.outbox.length);
    expect((await store.listPendingOutbox(100)).length).toBe(count);
  });
});

describe('distinct signals and callers without a claim', () => {
  it('merges distinct valid signals into an existing open case under their own claims', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [speechI1], opts());
    await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    await persistImpactSignals(store, resident, [silence()], opts('att-2'));
    await persistImpactSignals(store, resident, [silence()], opts('att-1', 'call-2'));
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections).toHaveLength(4);
    expect(await store.getSignalClaim(claimOf('att-2'))).not.toBeNull();
    expect(await store.getSignalClaim(claimOf('att-1', 'call-2'))).not.toBeNull();
  });

  it('refuses a claim for more than one detection, and leaves unkeyed callers as they were', async () => {
    const store = new MemoryStore();
    await expect(persistImpactSignals(store, resident, [silence(), silence()], opts('att-1'))).rejects.toThrow(/one detection/);
    await persistImpactSignals(store, resident, [silence()], opts());
    await persistImpactSignals(store, resident, [silence()], opts());
    const [c] = await store.listCasesByResident('res-1');
    expect(c!.detections).toHaveLength(2);
    expect(c).not.toHaveProperty('signalKeys');
  });
});

describe('which open case a claim joins', () => {
  const mk = (id: string, firstDetectedAt: string, status: StoredCase['status'] = 'open'): StoredCase =>
    ({ id, residentId: 'res-1', orgId: 'org-1', rule: 'I1', autoUrgency: 'emergency', status, detections: [], firstDetectedAt, updatedAt: firstDetectedAt, notifications: [] }) as unknown as StoredCase;

  it('chooses the earliest first detection, then the lowest id, whatever order the cases arrive in', () => {
    const a = mk('case-a', '2026-10-01T00:00:00.000Z');
    const b = mk('case-b', '2026-10-01T00:00:00.000Z');
    const c = mk('case-c', '2026-09-01T00:00:00.000Z');
    expect(chooseOpenCase([b, a])!.id).toBe('case-a');
    expect(chooseOpenCase([b, a, c])!.id).toBe('case-c');
    expect(chooseOpenCase([])).toBeNull();
  });

  it('joins the same case in the store, however the cases were inserted, and prefers open to in progress', async () => {
    for (const order of [['case-b', 'case-a'], ['case-a', 'case-b']]) {
      const store = new MemoryStore();
      const when = { 'case-a': '2026-10-01T00:00:00.000Z', 'case-b': '2026-10-02T00:00:00.000Z' } as Record<string, string>;
      for (const id of order) await store.putCase(mk(id, when[id]!));
      await store.putCase(mk('case-0', '2026-01-01T00:00:00.000Z', 'in_progress'));
      const r = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
      expect(r.changes[0]!.caseId).toBe('case-a');
    }
  });

  it('looks only at the first five open cases by id, as the Firestore query does, so both stores agree', async () => {
    const store = new MemoryStore();
    for (let i = 1; i <= 6; i++) await store.putCase(mk(`case-${i}`, i === 6 ? '2020-01-01T00:00:00.000Z' : `2026-10-0${i}T00:00:00.000Z`));
    const r = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(r.changes[0]!.caseId).toBe('case-1');
  });

  it('orders candidates by document id bytes, as Firestore does, so upper-case ids come before lower-case ones', async () => {
    const store = new MemoryStore();
    const first = (id: string) => ({ A: '2026-10-01', B: '2026-10-01', C: '2026-10-01', D: '2026-10-01', E: '2025-01-01', a: '2020-01-01' }[id]! + 'T00:00:00.000Z');
    for (const id of ['a', 'E', 'D', 'C', 'B', 'A']) await store.putCase(mk(id, first(id)));
    // Byte order: A B C D E a. The first five are A to E, and the oldest of those is E. A locale order
    // (a A B C D E) would consider a to D and pick `a`.
    const r = await persistImpactSignals(store, resident, [silence()], opts('att-1'));
    expect(r.changes[0]!.caseId).toBe('E');
  });
});
