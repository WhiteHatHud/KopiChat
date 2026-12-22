import type { Detection } from '@kopichat/core';
import { FieldPath } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';
import { FirestoreStore } from '../../src/firestore.js';
import type { OutboxEntry, SignalClaim, StoredCase } from '../../src/model.js';
import { buildSignalClaimId, changeFromClaim, chooseOpenCase, OPEN_CASE_CANDIDATES, planKeyedSignal, type KeyedSignalInput, type KeyedSignalResult } from '../../src/signalClaims.js';
import { emulatorHost, openEmulatorDb } from './emulatorDb.js';
import { isQuerySnapshot, oneShotGate, withTransactionHooks } from './interleave.js';

/**
 * Races on the Firestore emulator (`npm run test:emulator:store`). The emulator cannot be made to
 * interleave two transactions in a chosen order, so each test races many callers many times and asserts
 * invariants that must hold under every interleaving. Skipped without FIRESTORE_EMULATOR_HOST.
 */
const ROUNDS = 4;

function signal(n: number, overrides: Partial<KeyedSignalInput> = {}, resident = 'res-1'): KeyedSignalInput {
  const claim = { source: 'silence', callId: `call-${n}`, attemptId: `att-${n}` };
  const claimId = buildSignalClaimId({ orgId: 'org-1', residentId: resident, ...claim });
  const detection: Detection = {
    residentId: resident,
    rule: 'I1',
    urgency: 'emergency',
    confidence: 1,
    summary: `signal ${n}`,
    evidence: [],
    detectedAt: `2026-10-01T01:00:${String(n % 60).padStart(2, '0')}.000Z`,
  };
  return {
    ...claim,
    claimId,
    orgId: 'org-1',
    residentId: resident,
    detection,
    newCaseId: `silence-${claimId}`,
    now: '2026-10-01T03:00:00.000Z',
    compose: (change) =>
      ['staff', 'family'].map(
        (who): OutboxEntry => ({
          id: `${claimId.slice(0, 16)}-${who}`,
          idempotencyKey: `alert:${change.caseId}:${who}:${claimId}`,
          caseId: change.caseId,
          residentId: resident,
          orgId: 'org-1',
          urgency: 'emergency',
          recipient: who === 'staff' ? 'staff' : 'family',
          channel: 'sms',
          address: '+6591112222',
          subject: 's',
          body: 'b',
          priority: 'immediate',
          status: 'pending',
          attempts: 0,
          createdAt: '2026-10-01T03:00:00.000Z',
        }),
      ),
    ...overrides,
  };
}

/** The two outbox ids `compose` yields for signal `n`, spelled out from the claim id (not read back from the store). */
function expectedOutboxIds(n: number): string[] {
  const prefix = signal(n).claimId.slice(0, 16);
  return [`${prefix}-family`, `${prefix}-staff`];
}

/** Every signal is in exactly one case, and its claim names that case. */
async function expectEachSignalInOneCase(store: FirestoreStore, signals: number[]) {
  const cases = await store.listCasesByResident('res-1');
  for (const n of signals) {
    const holders = cases.filter((c) => c.detections.some((d) => d.summary === `signal ${n}`));
    expect(holders, `signal ${n}`).toHaveLength(1);
    const claim = await store.getSignalClaim(signal(n).claimId);
    expect(claim?.caseId, `claim of signal ${n}`).toBe(holders[0]!.id);
    expect([...claim!.outboxIds].sort(), `outbox ids of signal ${n}`).toEqual(expectedOutboxIds(n));
    for (const id of expectedOutboxIds(n)) expect(await store.getOutbox(id), `outbox ${id}`).toMatchObject({ id, caseId: holders[0]!.id });
  }
  const total = cases.reduce((sum, c) => sum + c.detections.length, 0);
  expect(total).toBe(signals.length);
  return cases;
}

/**
 * A negative control: the same operation without a transaction. The invariants below must catch it, which
 * shows that the suite can see a race at all and is not passing because the emulator serialises everything.
 */
class UnsafeStore extends FirestoreStore {
  constructor(private readonly raw: import('firebase-admin/firestore').Firestore) {
    super(raw);
  }

  override async applyKeyedSignal(i: KeyedSignalInput): Promise<KeyedSignalResult> {
    const claimRef = this.raw.collection('signalClaims').doc(i.claimId);
    const existing = await claimRef.get();
    if (existing.exists) {
      const claim = existing.data() as SignalClaim;
      return { caseId: claim.caseId, change: changeFromClaim(claim, i.detection), replayed: true, outbox: [] };
    }
    const snap = await this.raw.collection('cases').where('residentId', '==', i.residentId).where('rule', '==', i.detection.rule).where('status', '==', 'open').limit(OPEN_CASE_CANDIDATES).get();
    const open = chooseOpenCase(snap.docs.map((d) => d.data() as StoredCase));
    const plan = planKeyedSignal(open, i);
    await this.raw.collection('cases').doc(plan.next.id).set(plan.next);
    await claimRef.set(plan.claim);
    return { caseId: plan.next.id, change: plan.change, replayed: false, outbox: plan.entries };
  }
}

describe.skipIf(!emulatorHost)('Firestore transactions under contention (emulator)', { timeout: 120_000 }, () => {
  const open = () => openEmulatorDb('demo-kopichat-contention');

  it('processes one silence signal once when 8 callers race for its claim, round after round', async () => {
    const { store, clear } = await open();
    for (let round = 0; round < ROUNDS; round++) {
      await clear();
      const results = await Promise.all(Array.from({ length: 8 }, () => store.applyKeyedSignal(signal(1))));
      expect(results.filter((r) => !r.replayed), `round ${round}`).toHaveLength(1);
      expect(new Set(results.map((r) => r.caseId)).size).toBe(1);
      const cases = await expectEachSignalInOneCase(store, [1]);
      expect(cases).toHaveLength(1);
      const claim = (await store.getSignalClaim(signal(1).claimId))!;
      const entries = await store.listOutboxByCase(cases[0]!.id);
      expect([...claim.outboxIds].sort()).toEqual(expectedOutboxIds(1));
      expect(entries.map((e) => e.id).sort()).toEqual(expectedOutboxIds(1));
      for (const r of results) expect(r.outbox.map((e) => e.id).sort()).toEqual(expectedOutboxIds(1));
    }
  });

  it('keeps every distinct signal when 10 merge into one open case at once', async () => {
    const { store, clear } = await open();
    for (let round = 0; round < ROUNDS; round++) {
      await clear();
      await store.applyKeyedSignal(signal(0));
      const settled = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => store.applyKeyedSignal(signal(i + 1))));
      expect(settled.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason)), `round ${round}`).toEqual([]);
      const cases = await expectEachSignalInOneCase(store, Array.from({ length: 11 }, (_, i) => i));
      expect(cases).toHaveLength(1);
    }
  });

  it('serialises a case close against signals arriving: no signal is lost or left in a closed case without its claim', async () => {
    const { store, clear } = await open();
    let closedAfterMerge = 0;
    let signalsInNewCase = 0;
    for (let round = 0; round < ROUNDS + 2; round++) {
      await clear();
      const seed = await store.applyKeyedSignal(signal(0));
      const signals = [1, 2, 3, 4];
      const [closed, ...applied] = await Promise.allSettled([
        store.mutateCase(seed.caseId, (c) => ({ case: { ...c, status: 'closed' }, events: [] })),
        ...signals.map((n) => store.applyKeyedSignal(signal(n))),
      ]);
      expect(closed!.status, `round ${round} close`).toBe('fulfilled');
      expect(applied.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason)), `round ${round}`).toEqual([]);
      const cases = await expectEachSignalInOneCase(store, [0, ...signals]);
      // The close was never overwritten by a merge that read the case before it closed.
      expect((await store.getCase(seed.caseId))!.status).toBe('closed');
      // A closed case holds exactly the signals whose claims name it; none joined it after it closed.
      for (const c of cases.filter((x) => x.status === 'closed')) {
        for (const d of c.detections) {
          const n = Number(d.summary.replace('signal ', ''));
          expect((await store.getSignalClaim(signal(n).claimId))!.caseId).toBe(c.id);
        }
      }
      // Whatever did not join the closed case is in open cases only.
      for (const c of cases.filter((x) => x.id !== seed.caseId)) expect(c.status).toBe('open');
      const merged = (await store.getCase(seed.caseId))!.detections.length - 1;
      closedAfterMerge += merged;
      signalsInNewCase += signals.length - merged;
    }
    // Not an assertion on scheduling, but the race should have gone both ways at least once for the test to mean much.
    console.info(`[contention] close vs merge: ${closedAfterMerge} signals merged before the close, ${signalsInNewCase} opened a new case`);
  });

  describe('a case close and a signal, in a chosen order (the randomized rounds above are supplementary)', () => {
    /** Starts `applyKeyedSignal(signal 1)` on a store whose transaction stops after the chosen read, and waits until it has stopped there. */
    async function stopTransactionAfter(read: 'claim' | 'cases', db: import('firebase-admin/firestore').Firestore) {
      const gate = oneShotGate();
      const gated = new FirestoreStore(withTransactionHooks(db, { afterGet: async (_t, snap) => { if (isQuerySnapshot(snap) === (read === 'cases')) await gate.pass(); } }));
      const result = gated.applyKeyedSignal(signal(1));
      result.catch(() => {}); // a rejection is asserted where the result is awaited
      await gate.reached;
      return { gate, result };
    }
    const close = (store: FirestoreStore, id: string) => store.mutateCase(id, (c) => ({ case: { ...c, status: 'closed' }, events: [] }));

    it('close committed after the signal read the open case: the merge survives, then the case is closed', async () => {
      const { db, store, clear, second } = await open();
      await clear();
      const seed = await store.applyKeyedSignal(signal(0));
      const other = await second();
      const { gate, result } = await stopTransactionAfter('cases', db); // the transaction has read the open case and not yet written
      const closing = close(other, seed.caseId); // a second client; the emulator holds it behind the transaction's read
      gate.release();
      const applied = await result;
      await closing;
      expect(applied).toMatchObject({ replayed: false, caseId: seed.caseId });
      const stored = (await store.getCase(seed.caseId))!;
      expect(stored.status).toBe('closed');
      expect(stored.detections.map((d) => d.summary).sort()).toEqual(['signal 0', 'signal 1']);
      expect(await store.listCasesByResident('res-1')).toHaveLength(1);
      expect([...(await store.getSignalClaim(signal(1).claimId))!.outboxIds].sort()).toEqual(expectedOutboxIds(1));
    });

    it('close committed before the signal reads the case: the signal opens a new case and the closed one is left alone', async () => {
      const { db, store, clear, second } = await open();
      await clear();
      const seed = await store.applyKeyedSignal(signal(0));
      const other = await second();
      const { gate, result } = await stopTransactionAfter('claim', db); // the transaction has read its claim (absent) and not yet the cases
      await close(other, seed.caseId); // commits at once: nothing is locked yet
      gate.release();
      const applied = await result;
      expect(applied.caseId).not.toBe(seed.caseId);
      expect(applied.change.type).toBe('created');
      const old = (await store.getCase(seed.caseId))!;
      expect(old.status).toBe('closed');
      expect(old.detections.map((d) => d.summary)).toEqual(['signal 0']);
      const fresh = (await store.getCase(applied.caseId))!;
      expect(fresh).toMatchObject({ status: 'open' });
      expect(fresh.detections.map((d) => d.summary)).toEqual(['signal 1']);
      expect(await store.listCasesByResident('res-1')).toHaveLength(2);
    });
  });

  it('puts each of 6 distinct signals in exactly one case when no case exists yet', async () => {
    const { store, clear } = await open();
    const caseCounts: number[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      await clear();
      const settled = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) => store.applyKeyedSignal(signal(n))));
      expect(settled.filter((r) => r.status === 'rejected').map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
      // ADR 0008 does not promise a single case here (it does not rely on phantom-read protection); it promises no signal is lost or doubled.
      caseCounts.push((await expectEachSignalInOneCase(store, [1, 2, 3, 4, 5, 6])).length);
    }
    console.info(`[contention] cases created by 6 racing first signals, per round: ${caseCounts.join(',')}`);
  });

  it('replays a racing claim after its case closed with the stored case, and writes nothing', async () => {
    const { store, clear } = await open();
    await clear();
    const first = await store.applyKeyedSignal(signal(1));
    await store.mutateCase(first.caseId, (c) => ({ case: { ...c, status: 'closed' }, events: [] }));
    const results = await Promise.all(Array.from({ length: 6 }, () => store.applyKeyedSignal(signal(1))));
    expect(results.every((r) => r.replayed && r.caseId === first.caseId)).toBe(true);
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
    expect((await store.listOutboxByCase(first.caseId)).map((e) => e.id).sort()).toEqual(expectedOutboxIds(1));
  });

  it('reads up to five candidates per status in __name__ byte order, as the in-memory store does (query-level check)', async () => {
    const { db, clear } = await open();
    await clear();
    const ids = ['a', 'E', 'F', 'D', 'B', 'A', '9', 'C', 'é', '_x'];
    for (const id of ids) await db.collection('cases').doc(id).set({ id, residentId: 'res-1', rule: 'I1', status: 'open' });
    const snap = await db.collection('cases').where('residentId', '==', 'res-1').where('rule', '==', 'I1').where('status', '==', 'open').limit(OPEN_CASE_CANDIDATES).get();
    // Byte order, spelled out: digits, then capitals, then `_`, then lower case, then the two-byte `é`. Five are read; the limit is not an input here.
    expect(snap.docs.map((d) => d.id)).toEqual(['9', 'A', 'B', 'C', 'D']);
    const all = await db.collection('cases').orderBy(FieldPath.documentId()).get();
    expect(all.docs.map((d) => d.id)).toEqual(['9', 'A', 'B', 'C', 'D', 'E', 'F', '_x', 'a', 'é']);
  });

  describe('negative control: the same operations without a transaction', () => {
    it('the invariants catch lost signals and double processing', async () => {
      const { db, clear } = await open();
      const unsafe = new UnsafeStore(db);
      let violated = 0;
      for (let round = 0; round < 6 && !violated; round++) {
        await clear();
        await unsafe.applyKeyedSignal(signal(0));
        const results = await Promise.all([...Array.from({ length: 10 }, (_, i) => unsafe.applyKeyedSignal(signal(i + 1))), unsafe.applyKeyedSignal(signal(1)), unsafe.applyKeyedSignal(signal(1))]);
        const cases = await unsafe.listCasesByResident('res-1');
        const detections = cases.reduce((n, c) => n + c.detections.length, 0);
        const firstSignalApplied = results.filter((r, i) => !r.replayed && (i === 0 || i === 10 || i === 11)).length;
        if (detections !== 11 || firstSignalApplied !== 1) violated++;
      }
      expect(violated, 'the unsafe store should lose a signal or apply one twice in a few rounds').toBeGreaterThan(0);
    });
  });
});
