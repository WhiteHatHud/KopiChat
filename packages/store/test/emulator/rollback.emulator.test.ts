import { describe, expect, it } from 'vitest';
import { FirestoreStore } from '../../src/firestore.js';
import type { OutboxEntry } from '../../src/model.js';
import { buildSignalClaimId, type KeyedSignalInput } from '../../src/signalClaims.js';
import { emulatorHost, openEmulatorDb } from './emulatorDb.js';
import { withTransactionHooks } from './interleave.js';

/**
 * A transaction that fails AFTER it has begun staging writes (the case, the claim, an outbox entry) must leave
 * no case, claim or outbox document behind (ADR 0008). The compose-failure and existing-case contract tests
 * fail before any write is staged; these fail later. Run with `npm run test:emulator:store`.
 */
const claim = { source: 'silence', callId: 'call-1', attemptId: 'att-1' };
const claimId = buildSignalClaimId({ orgId: 'org-1', residentId: 'res-1', ...claim });
const entry = (id: string, who: 'staff' | 'family'): OutboxEntry => ({
  id,
  idempotencyKey: `alert:${who}:${claimId}`,
  caseId: `silence-${claimId}`,
  residentId: 'res-1',
  orgId: 'org-1',
  urgency: 'emergency',
  recipient: who,
  channel: 'sms',
  address: '+6591112222',
  subject: 's',
  body: 'b',
  priority: 'immediate',
  status: 'pending',
  attempts: 0,
  createdAt: '2026-10-01T03:00:00.000Z',
});
const input = (entries: OutboxEntry[]): KeyedSignalInput => ({
  ...claim,
  claimId,
  orgId: 'org-1',
  residentId: 'res-1',
  detection: { residentId: 'res-1', rule: 'I1', urgency: 'emergency', confidence: 1, summary: 'signal', evidence: [], detectedAt: '2026-10-01T01:00:00.000Z' },
  newCaseId: `silence-${claimId}`,
  now: '2026-10-01T03:00:00.000Z',
  compose: () => entries,
});

describe.skipIf(!emulatorHost)('a failure after staging begins leaves nothing behind (emulator)', { timeout: 60_000 }, () => {
  const counts = async (db: import('firebase-admin/firestore').Firestore) => ({
    cases: (await db.collection('cases').get()).size,
    claims: (await db.collection('signalClaims').get()).size,
    outbox: (await db.collection('outbox').get()).size,
  });

  it('writes nothing when the second outbox create fails, after the case, the claim and the first entry were staged', async () => {
    const { db, store, clear } = await openEmulatorDb('demo-kopichat-rollback');
    await clear();
    const created: string[] = [];
    const failing = new FirestoreStore(
      withTransactionHooks(db, {
        onCreate: (ref) => {
          created.push(ref.path);
          if (created.filter((p) => p.startsWith('outbox/')).length === 2) throw new Error('injected failure on the second outbox create');
        },
      }),
    );
    await expect(failing.applyKeyedSignal(input([entry('out-a', 'staff'), entry('out-b', 'family')]))).rejects.toThrow('injected failure');
    // The case, the claim and the first entry had been staged when it failed.
    expect(created.map((p) => p.split('/')[0])).toEqual(['cases', 'signalClaims', 'outbox', 'outbox']);
    expect(await counts(db)).toEqual({ cases: 0, claims: 0, outbox: 0 });
    // The same signal then applies cleanly, with both entries.
    const r = await store.applyKeyedSignal(input([entry('out-a', 'staff'), entry('out-b', 'family')]));
    expect(r).toMatchObject({ replayed: false, change: { type: 'created' } });
    expect(await counts(db)).toEqual({ cases: 1, claims: 1, outbox: 2 });
  });

  it('writes nothing when the commit itself is rejected: two entries with one id, the second create hits the first', async () => {
    const { db, store, clear } = await openEmulatorDb('demo-kopichat-rollback');
    await clear();
    // Every staged write is accepted by the client; the server refuses the second create of `out-a` when it commits.
    await expect(store.applyKeyedSignal(input([entry('out-a', 'staff'), entry('out-a', 'family')]))).rejects.toThrow();
    expect(await counts(db)).toEqual({ cases: 0, claims: 0, outbox: 0 });
    expect(await store.getSignalClaim(claimId)).toBeNull();
    // A well-formed signal then applies cleanly.
    expect(await store.applyKeyedSignal(input([entry('out-a', 'staff'), entry('out-b', 'family')]))).toMatchObject({ replayed: false });
    expect(await counts(db)).toEqual({ cases: 1, claims: 1, outbox: 2 });
  });
});
