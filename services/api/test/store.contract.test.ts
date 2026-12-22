import {
  createAuditEntryId,
  MemoryStore,
  NotFoundError,
  type AccountStore,
  type AuditEntry,
  type CaseEvent,
  type Invitation,
  type OutboxEntry,
  type Store,
} from '@kopichat/store';
import { buildSignalClaimId, type KeyedSignalInput } from '@kopichat/store';
import type { Detection } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { applyCaseReviewUpdate } from '../src/caseUpdate.js';
import { call, idGen, makeResident, membership, NOW, organization, storedCase } from './helpers.js';

function heldEntry(id: string, orgId: string): OutboxEntry {
  return {
    id,
    idempotencyKey: `contact:${id}`,
    caseId: `call-${id}`,
    kind: 'contact_request',
    residentId: orgId === 'org-1' ? 'res-1' : 'r-2',
    orgId,
    urgency: 'watch',
    recipient: 'contact',
    channel: 'sms',
    address: '+6591112222',
    subject: 's',
    body: 'b',
    priority: 'normal',
    status: 'awaiting_approval',
    attempts: 0,
    createdAt: '2026-10-01T03:00:00.000Z',
  };
}

function invitation(id: string, overrides: Partial<Invitation> = {}): Invitation {
  return {
    id,
    orgId: 'org-1',
    orgName: 'Toa Payoh AAC',
    email: 'nurul@example.org',
    role: 'member',
    status: 'pending',
    invitedBy: { uid: 'staff-1' },
    createdAt: '2026-10-01T00:00:00.000Z',
    expiresAt: '2026-10-15T00:00:00.000Z',
    ...overrides,
  };
}

function auditAt(at: string, unique: string, orgId = 'org-1'): AuditEntry {
  return { id: createAuditEntryId(at, unique), orgId, at, actor: { uid: 'staff-1' }, action: 'resident.updated' };
}


/** A silence signal for one claim. `n` makes the detection, and so the claim, unique. */
function keyedSignal(n: number, overrides: Partial<KeyedSignalInput> = {}, compose?: KeyedSignalInput['compose']): KeyedSignalInput {
  const claim = { source: 'silence', callId: `call-${n}`, attemptId: `att-${n}` };
  const claimId = buildSignalClaimId({ orgId: 'org-1', residentId: 'res-1', ...claim });
  const detection: Detection = {
    residentId: 'res-1',
    rule: 'I1',
    urgency: 'emergency',
    confidence: 1,
    summary: `No response, signal ${n}`,
    evidence: [],
    detectedAt: `2026-10-01T01:00:${String(n % 60).padStart(2, '0')}.000Z`,
  };
  return {
    ...claim,
    claimId,
    orgId: 'org-1',
    residentId: 'res-1',
    detection,
    newCaseId: `silence-${claimId}`,
    now: '2026-10-01T03:00:00.000Z',
    compose:
      compose ??
      ((change) =>
        ['staff', 'family'].map((who) => ({
          ...heldEntry(`${claimId.slice(0, 12)}-${who}`, 'org-1'),
          idempotencyKey: `alert:${change.caseId}:${who}:${claimId}`,
          caseId: change.caseId,
          status: 'pending' as const,
        }))),
    ...overrides,
  };
}

/** The case ids a store holds for res-1, and how many detections they hold in all. */
async function holdings(s: Store) {
  const cases = await s.listCasesByResident('res-1');
  return { cases, detections: cases.flatMap((c) => c.detections) };
}

/**
 * The same behavioural contract for every Store implementation. The Firestore variant runs
 * only when FIRESTORE_EMULATOR_HOST is set (`npm run test:emulator`).
 */
function contract(name: string, make: () => Promise<Store & AccountStore>) {
  describe(`Store contract: ${name}`, () => {
    it('creates, reads, updates and lists residents', async () => {
      const s = await make();
      await s.createResident(makeResident('r-b', { name: 'Mr Tan Boon Huat' }));
      await s.createResident(makeResident('r-a', { name: 'Mdm Ong Ah Moi' }));
      expect((await s.getResident('r-a'))?.name).toBe('Mdm Ong Ah Moi');
      expect(await s.getResident('missing')).toBeNull();
      const updated = await s.updateResident('r-a', (r) => ({ ...r, preferredName: 'Auntie Moi' }));
      expect(updated.preferredName).toBe('Auntie Moi');
      expect((await s.getResident('r-a'))?.preferredName).toBe('Auntie Moi');
      expect((await s.listResidents('org-1')).map((r) => r.id)).toEqual(['r-a', 'r-b']);
    });

    it('lists residents, open cases and held messages of one organization only', async () => {
      const s = await make();
      await s.createResident(makeResident('r-1'));
      await s.createResident({ ...makeResident('r-2'), orgId: 'org-2' });
      expect((await s.listResidents('org-1')).map((r) => r.id)).toEqual(['r-1']);
      expect((await s.listResidents('org-2')).map((r) => r.id)).toEqual(['r-2']);
      expect(await s.listResidents('org-3')).toEqual([]);
      expect((await s.listActiveResidents()).map((r) => r.id).sort()).toEqual(['r-1', 'r-2']);

      await s.putCase(storedCase({ id: 'a' }));
      await s.putCase(storedCase({ id: 'b', orgId: 'org-2', residentId: 'r-2' }));
      expect((await s.listOpenCases('org-1')).map((c) => c.id)).toEqual(['a']);
      expect((await s.listOpenCases('org-2')).map((c) => c.id)).toEqual(['b']);

      await s.enqueueOutbox([heldEntry('h1', 'org-1'), heldEntry('h2', 'org-2')]);
      expect((await s.listOutboxAwaitingApproval('org-1', 10)).map((e) => e.id)).toEqual(['h1']);
      expect((await s.listOutboxAwaitingApproval('org-2', 10)).map((e) => e.id)).toEqual(['h2']);
    });

    it('rejects duplicate resident ids and updates of missing residents', async () => {
      const s = await make();
      await s.createResident(makeResident('r-1'));
      await expect(s.createResident(makeResident('r-1'))).rejects.toThrow();
      await expect(s.updateResident('missing', (r) => r)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('finds residents by normalized family contact', async () => {
      const s = await make();
      await s.createResident(makeResident('r-1'));
      await s.createResident(makeResident('r-2', { family: undefined }));
      expect((await s.findResidentsByFamilyContact('+6591000002')).map((r) => r.id)).toEqual(['r-1']);
      expect((await s.findResidentsByFamilyContact('alice@example.org')).map((r) => r.id)).toEqual(['r-1']);
      expect(await s.findResidentsByFamilyContact('+6599999999')).toEqual([]);
    });

    it('stores calls and lists them newest first with since/limit', async () => {
      const s = await make();
      await s.createResident(makeResident('res-1'));
      await s.addCalls([
        call({ id: 'c1', startedAt: '2026-09-01T01:00:00.000Z' }),
        call({ id: 'c3', startedAt: '2026-09-03T01:00:00.000Z' }),
        call({ id: 'c2', startedAt: '2026-09-02T01:00:00.000Z' }),
        call({ id: 'other', residentId: 'res-2' }),
      ]);
      expect((await s.listCalls('res-1')).map((c) => c.id)).toEqual(['c3', 'c2', 'c1']);
      expect((await s.listCalls('res-1', { since: '2026-09-02T00:00:00.000Z' })).map((c) => c.id)).toEqual(['c3', 'c2']);
      expect((await s.listCalls('res-1', { limit: 1 })).map((c) => c.id)).toEqual(['c3']);
    });

    it('walks the retention cutoff across tied timestamps and detects a backdated import', async () => {
      const s = await make();
      await s.createResident(makeResident('res-1'));
      const at = '2026-09-01T00:00:00.000Z';
      const through = '2026-09-02T00:00:00.000Z';
      await s.addCalls([call({ id: 'a', startedAt: at }), call({ id: 'b', startedAt: at }), call({ id: 'future' })]);
      const [first] = await s.listCallsForMediaExpiry('res-1', through, undefined, 1);
      expect(first).toEqual({ id: 'a', startedAt: at });
      const [second] = await s.listCallsForMediaExpiry('res-1', through, first, 1);
      expect(second).toEqual({ id: 'b', startedAt: at });
      await s.updateResident('res-1', (r) => ({ ...r, mediaScan: { importRevision: 0, after: second! } }));
      await s.addCalls([call({ id: 'backdated', source: 'imported', startedAt: '2026-08-31T23:00:00.000Z' })]);
      expect((await s.getResident('res-1'))?.mediaScan).toEqual({ importRevision: 1 });
      expect((await s.listCallsForMediaExpiry('res-1', through, undefined, 1))[0]?.id).toBe('backdated');
      await s.updateCall('res-1', 'a', (c) => ({ ...c, mediaExpiredAt: at, mediaPurgeDueAt: through }));
      await s.updateCall('res-1', 'b', (c) => ({ ...c, mediaExpiredAt: at, mediaPurgeDueAt: '2026-09-02T01:00:00.000Z' }));
      expect((await s.listDueMediaPurges('res-1', through, 3)).map((c) => c.id)).toEqual(['a']);
    });

    it('stores cases and lists open ones and by resident', async () => {
      const s = await make();
      await s.putCase(storedCase({ id: 'a' }));
      await s.putCase(storedCase({ id: 'b', status: 'in_progress' }));
      await s.putCase(storedCase({ id: 'c', status: 'closed' }));
      await s.putCase(storedCase({ id: 'd', residentId: 'res-2' }));
      expect((await s.listOpenCases('org-1')).map((c) => c.id).sort()).toEqual(['a', 'b', 'd']);
      expect((await s.listCasesByResident('res-1')).map((c) => c.id).sort()).toEqual(['a', 'b', 'c']);
      expect((await s.getCase('a'))?.id).toBe('a');
      expect(await s.getCase('zzz')).toBeNull();
    });

    it('mutates a case and records events atomically', async () => {
      const s = await make();
      await s.putCase(storedCase({ id: 'a' }));
      const ev = (id: string, at: string): CaseEvent => ({
        id,
        caseId: 'a',
        at,
        actorUid: 'staff-1',
        type: 'status_changed',
        from: 'open',
        to: 'in_progress',
        autoUrgency: 'watch',
      });
      const next = await s.mutateCase('a', (c) => ({
        case: { ...c, status: 'in_progress' },
        events: [ev('e2', '2026-10-01T02:00:00.000Z'), ev('e1', '2026-10-01T01:00:00.000Z')],
      }));
      expect(next.status).toBe('in_progress');
      expect((await s.getCase('a'))?.status).toBe('in_progress');
      expect((await s.listCaseEvents('a')).map((e) => e.id)).toEqual(['e1', 'e2']);
      await expect(s.mutateCase('missing', (c) => ({ case: c, events: [] }))).rejects.toBeInstanceOf(NotFoundError);
    });

    it('keeps one assignee and one event when two staff take a case at once', async () => {
      const s = await make();
      await s.putCase(storedCase({ id: 'ready' }));
      const newId = idGen();
      const results = await Promise.allSettled(
        ['Faizal', 'Priya'].map((name) =>
          s.mutateCase('ready', (c) => applyCaseReviewUpdate(c, { status: 'in_progress' }, { uid: name, name, email: `${name}@example.org` }, NOW, newId)),
        ),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409, reason: 'case_already_claimed' } });
      const saved = await s.getCase('ready');
      expect(saved).toMatchObject({ status: 'in_progress', assignment: { claimedAt: NOW.toISOString() } });
      expect(await s.listCaseEvents('ready')).toEqual([expect.objectContaining({ to: 'in_progress', actorUid: saved?.assignment?.uid })]);
    });

    it('lists only active residents', async () => {
      const s = await make();
      await s.createResident(makeResident('r-1'));
      await s.createResident({ ...makeResident('r-2'), active: false });
      expect((await s.listActiveResidents()).map((r) => r.id)).toEqual(['r-1']);
    });

    it('creates a call only once and updates it atomically', async () => {
      const s = await make();
      expect(await s.createCallIfAbsent(call({ id: 'c1', status: 'scheduled' }))).toBe(true);
      expect(await s.createCallIfAbsent(call({ id: 'c1', status: 'failed' }))).toBe(false);
      expect((await s.getCall('res-1', 'c1'))?.status).toBe('scheduled');
      expect(await s.getCall('res-1', 'missing')).toBeNull();

      const updated = await s.updateCall('res-1', 'c1', (c) => ({ ...c, status: 'in_progress' }));
      expect(updated.status).toBe('in_progress');
      const unchanged = await s.updateCall('res-1', 'c1', () => null);
      expect(unchanged.status).toBe('in_progress');
      expect((await s.getCall('res-1', 'c1'))?.status).toBe('in_progress');
      await expect(s.updateCall('res-1', 'missing', (c) => c)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('creates outbox entries once per id', async () => {
      const s = await make();
      const entry = (id: string, caseId = 'case-1'): OutboxEntry => ({
        id,
        idempotencyKey: `k-${id}`,
        caseId,
        residentId: 'res-1',
        orgId: 'org-1',
        urgency: 'emergency',
        recipient: 'family',
        channel: 'sms',
        address: '+6591000002',
        subject: 's',
        body: 'b',
        priority: 'immediate',
        status: 'pending',
        attempts: 0,
        createdAt: '2026-10-01T03:00:00.000Z',
      });
      expect((await s.enqueueOutbox([entry('a'), entry('b')])).map((e) => e.id)).toEqual(['a', 'b']);
      expect((await s.enqueueOutbox([entry('a'), entry('c', 'case-2')])).map((e) => e.id)).toEqual(['c']);
      expect((await s.listOutboxByCase('case-1')).map((e) => e.id).sort()).toEqual(['a', 'b']);

      expect((await s.getOutbox('a'))?.status).toBe('pending');
      expect(await s.getOutbox('missing')).toBeNull();
      const sent = await s.updateOutbox('a', (e) => ({ ...e, status: 'sent', sentAt: '2026-10-01T03:00:05.000Z' }));
      expect(sent.status).toBe('sent');
      expect((await s.updateOutbox('a', () => null)).status).toBe('sent');
      await expect(s.updateOutbox('missing', (e) => e)).rejects.toBeInstanceOf(NotFoundError);
      expect((await s.listPendingOutbox(10)).map((e) => e.id).sort()).toEqual(['b', 'c']);
      expect(await s.listPendingOutbox(1)).toHaveLength(1);
    });

    it('keeps entries held for approval out of the queue the delivery worker reads', async () => {
      const s = await make();
      const base = heldEntry('held', 'org-1');
      await s.enqueueOutbox([base, { ...base, id: 'queued', idempotencyKey: 'k2', status: 'pending' }]);
      expect((await s.listPendingOutbox(10)).map((e) => e.id)).toEqual(['queued']);
      expect((await s.listOutboxAwaitingApproval('org-1', 10)).map((e) => e.id)).toEqual(['held']);
    });

    it('returns copies, so callers cannot mutate stored state', async () => {
      const s = await make();
      await s.createResident(makeResident('r-1'));
      const r = (await s.getResident('r-1'))!;
      r.name = 'changed';
      expect((await s.getResident('r-1'))?.name).toBe('Mdm Lim Siew Lan');
    });

    it('starts a spend month empty and writes nothing when a reservation is refused', async () => {
      const s = await make();
      expect(await s.getSpendLedger('2026-10')).toBeNull();
      const taken = await s.mutateSpendLedger('2026-10', (l) => ({ ...l, spentMicros: l.spentMicros + 500 }));
      expect(taken).toMatchObject({ month: '2026-10', spentMicros: 500 });
      expect(await s.mutateSpendLedger('2026-10', () => null)).toBeNull();
      expect((await s.getSpendLedger('2026-10'))?.spentMicros).toBe(500);
      expect(await s.getSpendLedger('2026-11')).toBeNull();
    });

    it('starts with nothing known about the gateway and writes nothing when a call is refused', async () => {
      const s = await make();
      expect(await s.getGatewayBreaker()).toBeNull();
      const tripped = await s.mutateGatewayBreaker((b) => ({ ...b, failures: b.failures + 1, fault: 'systemic' }));
      expect(tripped).toMatchObject({ failures: 1, fault: 'systemic' });
      expect(await s.mutateGatewayBreaker(() => null)).toBeNull();
      expect(await s.getGatewayBreaker()).toMatchObject({ failures: 1 });
    });


    // ---- Keyed signals (ADR 0008, rounds 8 and 9) ----

    it('applies one signal once however many callers race for its claim', { timeout: 60_000 }, async () => {
      const s = await make();
      const input = keyedSignal(1);
      const results = await Promise.all(Array.from({ length: 8 }, () => s.applyKeyedSignal(keyedSignal(1))));
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      expect(new Set(results.map((r) => r.caseId)).size).toBe(1);
      const { cases, detections } = await holdings(s);
      expect(cases).toHaveLength(1);
      expect(detections).toHaveLength(1);
      const claim = await s.getSignalClaim(input.claimId);
      expect(claim).toMatchObject({ caseId: cases[0]!.id, outboxIds: expect.any(Array) });
      const stored = await s.listOutboxByCase(cases[0]!.id);
      expect(stored.map((e) => e.id).sort()).toEqual([...claim!.outboxIds].sort());
      for (const r of results) expect(r.outbox.map((e) => e.id).sort()).toEqual([...claim!.outboxIds].sort());
    });

    it('commits the claim, the case and the entries together, and a replay writes nothing', async () => {
      const s = await make();
      const first = await s.applyKeyedSignal(keyedSignal(1));
      expect(first).toMatchObject({ replayed: false, change: { type: 'created' } });
      const claim = (await s.getSignalClaim(keyedSignal(1).claimId))!;
      expect(claim).toMatchObject({ caseId: first.caseId, change: { type: 'created', from: null, to: 'emergency' } });
      expect(claim.outboxIds).toHaveLength(2);
      expect(await s.getCase(first.caseId)).toMatchObject({ orgId: 'org-1', status: 'open' });
      const before = { c: await s.getCase(first.caseId), o: (await s.listOutboxByCase(first.caseId)).sort((a, b) => a.id.localeCompare(b.id)) };

      let composed = false;
      const again = await s.applyKeyedSignal(
        keyedSignal(1, { newCaseId: 'a-different-case' }, () => {
          composed = true;
          return [];
        }),
      );
      expect(composed).toBe(false);
      expect(again).toMatchObject({ replayed: true, caseId: first.caseId, change: { type: 'created', caseId: first.caseId } });
      expect(again.outbox.map((e) => e.id).sort()).toEqual([...claim.outboxIds].sort());
      expect(await s.getCase('a-different-case')).toBeNull();
      expect({ c: await s.getCase(first.caseId), o: (await s.listOutboxByCase(first.caseId)).sort((a, b) => a.id.localeCompare(b.id)) }).toEqual(before);
    });

    it('skips an outbox entry that already exists, keeps it as it was, and still commits', async () => {
      const s = await make();
      const probe = keyedSignal(1);
      const ids = probe.compose({ type: 'created', caseId: 'x', from: null, to: 'emergency', detection: probe.detection }).map((e) => e.id);
      await s.enqueueOutbox([{ ...heldEntry(ids[0]!, 'org-1'), caseId: 'elsewhere', status: 'sent' }]);
      const r = await s.applyKeyedSignal(keyedSignal(1));
      expect(r.replayed).toBe(false);
      expect(r.outbox.map((e) => e.id).sort()).toEqual([...ids].sort());
      expect(r.outbox.find((e) => e.id === ids[0])).toMatchObject({ caseId: 'elsewhere', status: 'sent' });
      expect(await s.getOutbox(ids[0]!)).toMatchObject({ caseId: 'elsewhere', status: 'sent' });
      expect(await s.getOutbox(ids[1]!)).toMatchObject({ caseId: r.caseId, status: 'pending' });
      expect((await s.getSignalClaim(probe.claimId))!.outboxIds.sort()).toEqual([...ids].sort());
      expect((await s.listOutboxByCase('elsewhere')).map((e) => e.id)).toEqual([ids[0]]);
    });

    it('writes nothing when composing fails, and the same signal then applies cleanly', async () => {
      const s = await make();
      await expect(
        s.applyKeyedSignal(
          keyedSignal(1, {}, () => {
            throw new Error('compose failed');
          }),
        ),
      ).rejects.toThrow('compose failed');
      expect(await s.getSignalClaim(keyedSignal(1).claimId)).toBeNull();
      expect(await s.getCase(keyedSignal(1).newCaseId)).toBeNull();
      expect((await holdings(s)).cases).toHaveLength(0);
      expect(await s.listPendingOutbox(100)).toHaveLength(0);
      expect(await s.applyKeyedSignal(keyedSignal(1))).toMatchObject({ replayed: false, change: { type: 'created' } });
    });

    it('aborts as a whole when the new case id is already taken', async () => {
      const s = await make();
      const input = keyedSignal(1);
      await s.putCase(storedCase({ id: input.newCaseId, rule: 'I2', status: 'closed' }));
      await expect(s.applyKeyedSignal(input)).rejects.toThrow(/already exists/);
      expect(await s.getSignalClaim(input.claimId)).toBeNull();
      expect(await s.listPendingOutbox(100)).toHaveLength(0);
    });

    it('opens a new case instead of joining one that is closed, and leaves the closed one alone', async () => {
      const s = await make();
      const a = await s.applyKeyedSignal(keyedSignal(1));
      await s.mutateCase(a.caseId, (c) => ({ case: { ...c, status: 'closed' }, events: [] }));
      const b = await s.applyKeyedSignal(keyedSignal(2));
      expect(b.caseId).not.toBe(a.caseId);
      expect(b.change.type).toBe('created');
      expect(await s.getCase(a.caseId)).toMatchObject({ status: 'closed' });
      expect((await s.getCase(a.caseId))!.detections).toHaveLength(1);
      expect((await s.getCase(b.caseId))!.detections).toHaveLength(1);
      // The claim of the first signal still names its case, though that case is closed.
      expect(await s.applyKeyedSignal(keyedSignal(1))).toMatchObject({ replayed: true, caseId: a.caseId });
    });

    it('joins an in-progress case only when no open one exists', async () => {
      const s = await make();
      const a = await s.applyKeyedSignal(keyedSignal(1));
      await s.mutateCase(a.caseId, (c) => ({ case: { ...c, status: 'in_progress' }, events: [] }));
      expect((await s.applyKeyedSignal(keyedSignal(2))).caseId).toBe(a.caseId);
      await s.putCase(storedCase({ id: 'zzz-open', rule: 'I1', status: 'open', detections: [], firstDetectedAt: '2026-10-02T00:00:00.000Z' }));
      expect((await s.applyKeyedSignal(keyedSignal(3))).caseId).toBe('zzz-open');
    });

    // The window is exactly five ids per status, in byte order. The expected winner is hard-coded (not derived from
    // OPEN_CASE_CANDIDATES), and it is the 5th id: a limit of 4 drops it, a limit of 6 adds an older 6th id.
    for (const status of ['open', 'in_progress'] as const) {
      it(`chooses among the first five candidate ids of status ${status}, in byte order, mixed-case ids included`, async () => {
        const s = await make();
        const mk = (id: string, firstDetectedAt: string, extra: Partial<ReturnType<typeof storedCase>> = {}) =>
          s.putCase(storedCase({ id, rule: 'I1', status, detections: [], firstDetectedAt, updatedAt: firstDetectedAt, ...extra }));
        // Byte order: 9 A B C D | E F a. The window is 9 A B C D. D (2026-01) is the oldest of the five and the 5th by id.
        await mk('9', '2026-10-05T00:00:00.000Z');
        await mk('A', '2026-10-01T00:00:00.000Z');
        await mk('B', '2026-10-01T00:00:00.000Z');
        await mk('C', '2026-09-01T00:00:00.000Z'); // the winner if the window were 4 ids
        await mk('D', '2026-01-01T00:00:00.000Z'); // the winner of the five
        await mk('E', '2025-01-01T00:00:00.000Z'); // the 6th id, older than D: the winner if the window were 6 ids
        await mk('F', '2019-01-01T00:00:00.000Z');
        await mk('a', '2020-01-01T00:00:00.000Z');
        // Never candidates: another rule, another resident, closed. (For `open`, an older in-progress case too: open wins.)
        await mk('0-other-rule', '2000-01-01T00:00:00.000Z', { rule: 'I2' });
        await mk('0-other-resident', '2000-01-01T00:00:00.000Z', { residentId: 'res-2' });
        await mk('0-closed', '2000-01-01T00:00:00.000Z', { status: 'closed' });
        if (status === 'open') await mk('0-in-progress', '2000-01-01T00:00:00.000Z', { status: 'in_progress' });
        const r = await s.applyKeyedSignal(keyedSignal(1));
        expect(r.caseId).toBe('D');
        expect(r.change.type).not.toBe('created');
        expect((await s.getCase('D'))!.detections).toHaveLength(1);
        const untouched = ['9', 'A', 'B', 'C', 'E', 'F', 'a', '0-other-rule', '0-other-resident', '0-closed', ...(status === 'open' ? ['0-in-progress'] : [])];
        for (const id of untouched) expect((await s.getCase(id))!.detections, id).toHaveLength(0);
        expect((await holdings(s)).cases.filter((c) => c.residentId === 'res-1' && c.rule === 'I1' && c.detections.length > 0).map((c) => c.id)).toEqual(['D']);
      });
    }

    it('keeps every signal when distinct signals merge into one open case at the same time', { timeout: 60_000 }, async () => {
      const s = await make();
      const seed = await s.applyKeyedSignal(keyedSignal(0));
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => s.applyKeyedSignal(keyedSignal(i + 1))));
      expect(new Set(results.map((r) => r.caseId))).toEqual(new Set([seed.caseId]));
      expect(results.every((r) => !r.replayed)).toBe(true);
      const { cases, detections } = await holdings(s);
      expect(cases).toHaveLength(1);
      expect(detections.map((d) => d.summary).sort()).toEqual(Array.from({ length: 7 }, (_, i) => `No response, signal ${i}`).sort());
      for (let i = 0; i <= 6; i++) expect(await s.getSignalClaim(keyedSignal(i).claimId)).toMatchObject({ caseId: seed.caseId });
    });

    it('applies concurrent updates of one call one after the other, losing none', { timeout: 60_000 }, async () => {
      const s = await make();
      await s.createCallIfAbsent(call({ id: 'c1', status: 'in_progress', streams: 0 }));
      await Promise.all(Array.from({ length: 10 }, () => s.updateCall('res-1', 'c1', (c) => ({ ...c, streams: (c.streams ?? 0) + 1 }))));
      expect((await s.getCall('res-1', 'c1'))?.streams).toBe(10);
    });

    // ---- Accounts ----

    it('creates an organization together with its owner, and refuses a second with the same id', async () => {
      const s = await make();
      await s.createOrganization(organization('org-1'), membership('org-1', 'staff', 'owner'));
      expect((await s.getOrganization('org-1'))?.name).toBe('Toa Payoh AAC');
      expect(await s.getOrganization('nope')).toBeNull();
      expect(await s.getMembership('org-1', 'staff-1')).toMatchObject({ role: 'owner', status: 'active' });
      await expect(s.createOrganization(organization('org-1'), membership('org-1', 'outsider', 'owner'))).rejects.toThrow();
      expect(await s.getMembership('org-1', 'staff-9')).toBeNull();
      const renamed = await s.updateOrganization('org-1', (o) => ({ ...o, name: 'Toa Payoh AAC West' }));
      expect(renamed.name).toBe('Toa Payoh AAC West');
      await expect(s.updateOrganization('nope', (o) => o)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('lists members by organization and by person, in joining order', async () => {
      const s = await make();
      await s.createOrganization(organization('org-1'), membership('org-1', 'staff', 'owner'));
      await s.createOrganization(organization('org-2'), membership('org-2', 'outsider', 'owner'));
      await s.createInvitation(invitation('i1', { email: 'faizal@example.org' }), () => undefined);
      await s.acceptInvitation('i1', 'staff-2', (inv) => ({
        invitation: { ...inv, status: 'accepted' },
        membership: membership('org-1', 'otherStaff', 'member', { joinedAt: '2026-10-01T00:00:00.000Z' }),
      }));
      await s.createInvitation(invitation('i2', { orgId: 'org-2', email: 'faizal@example.org' }), () => undefined);
      await s.acceptInvitation('i2', 'staff-2', (inv) => ({
        invitation: { ...inv, status: 'accepted' },
        membership: membership('org-2', 'otherStaff', 'admin', { joinedAt: '2026-10-02T00:00:00.000Z' }),
      }));
      expect((await s.listMembers('org-1')).map((m) => m.uid)).toEqual(['staff-1', 'staff-2']);
      expect((await s.listMembershipsByUser('staff-2')).map((m) => `${m.orgId}:${m.role}`)).toEqual(['org-1:member', 'org-2:admin']);
      expect((await s.getInvitation('i1'))?.status).toBe('accepted');
    });

    it('changes or removes a membership against the roster as stored, and aborts when fn throws', async () => {
      const s = await make();
      await s.createOrganization(organization('org-1'), membership('org-1', 'staff', 'owner'));
      await s.createInvitation(invitation('i1'), () => undefined);
      await s.createInvitation(invitation('i2', { orgId: 'org-2' }), () => undefined);
      let seen: string[] = [];
      const next = await s.mutateMembership('org-1', 'staff-1', (m, roster) => {
        seen = [...roster.members.map((x) => x.uid), ...roster.pending.map((i) => i.id)];
        return { ...m, name: 'Owner' };
      });
      expect(seen).toEqual(['staff-1', 'i1']);
      expect(next?.name).toBe('Owner');
      await expect(
        s.mutateMembership('org-1', 'staff-1', () => {
          throw new Error('refused');
        }),
      ).rejects.toThrow('refused');
      expect((await s.getMembership('org-1', 'staff-1'))?.name).toBe('Owner');
      expect(await s.mutateMembership('org-1', 'staff-1', () => null)).toBeNull();
      expect(await s.getMembership('org-1', 'staff-1')).toBeNull();
      await expect(s.mutateMembership('org-1', 'staff-1', (m) => m)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('updates every membership of one person at once', async () => {
      const s = await make();
      await s.createOrganization(organization('org-1'), membership('org-1', 'staff', 'owner'));
      await s.createOrganization(organization('org-2'), membership('org-2', 'staff', 'owner'));
      await s.createOrganization(organization('org-3'), membership('org-3', 'outsider', 'owner'));
      const updated = await s.updateMembershipsOfUser('staff-1', (m) => ({ ...m, sessionsValidAfter: '2026-10-01T03:00:00.000Z' }));
      expect(updated.map((m) => m.orgId).sort()).toEqual(['org-1', 'org-2']);
      expect((await s.getMembership('org-2', 'staff-1'))?.sessionsValidAfter).toBe('2026-10-01T03:00:00.000Z');
      expect((await s.getMembership('org-3', 'staff-9'))?.sessionsValidAfter).toBeUndefined();
      expect(await s.updateMembershipsOfUser('nobody', (m) => m)).toEqual([]);
    });

    it('creates invitations through a guard that sees members and pending invitations', async () => {
      const s = await make();
      await s.createOrganization(organization('org-1'), membership('org-1', 'staff', 'owner'));
      await s.createInvitation(invitation('i1'), () => undefined);
      let ctx: { members: string[]; pending: string[] } | undefined;
      await expect(
        s.createInvitation(invitation('i2', { email: 'other@example.org' }), (c) => {
          ctx = { members: c.members.map((m) => m.uid), pending: c.pending.map((i) => i.id) };
          throw new Error('full');
        }),
      ).rejects.toThrow('full');
      expect(ctx).toEqual({ members: ['staff-1'], pending: ['i1'] });
      expect(await s.getInvitation('i2')).toBeNull();
      await expect(s.createInvitation(invitation('i1'), () => undefined)).rejects.toThrow();

      expect((await s.listPendingInvitations('org-1')).map((i) => i.id)).toEqual(['i1']);
      expect((await s.listPendingInvitationsByEmail('nurul@example.org')).map((i) => i.id)).toEqual(['i1']);
      await s.updateInvitation('i1', (i) => ({ ...i, status: 'revoked' }));
      expect(await s.listPendingInvitations('org-1')).toEqual([]);
      expect(await s.listPendingInvitationsByEmail('nurul@example.org')).toEqual([]);
      await expect(s.updateInvitation('nope', (i) => i)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('accepts an invitation by writing it and the membership together, or neither', async () => {
      const s = await make();
      await s.createOrganization(organization('org-1'), membership('org-1', 'staff', 'owner'));
      await s.createInvitation(invitation('i1'), () => undefined);
      await expect(
        s.acceptInvitation('i1', 'new-1', () => {
          throw new Error('expired');
        }),
      ).rejects.toThrow('expired');
      expect((await s.getInvitation('i1'))?.status).toBe('pending');
      expect(await s.getMembership('org-1', 'new-1')).toBeNull();
      await expect(
        s.acceptInvitation('i1', 'new-1', (inv) => ({ invitation: { ...inv, status: 'accepted' }, membership: membership('org-2', 'newcomer', 'member') })),
      ).rejects.toThrow();
      await expect(
        s.acceptInvitation('i1', 'new-1', (inv) => ({ invitation: { ...inv, status: 'accepted' }, membership: membership('org-1', 'otherStaff', 'member') })),
      ).rejects.toThrow();
      expect(await s.getMembership('org-1', 'staff-2')).toBeNull();
      const m = await s.acceptInvitation('i1', 'new-1', (inv, existing, members) => {
        expect(existing).toBeNull();
        expect(members.map((x) => x.uid)).toEqual(['staff-1']);
        return { invitation: { ...inv, status: 'accepted' }, membership: membership('org-1', 'newcomer', 'member') };
      });
      expect(m.uid).toBe('new-1');
      expect((await s.getInvitation('i1'))?.status).toBe('accepted');
      expect(await s.getMembership('org-1', 'new-1')).toMatchObject({ role: 'member' });
      await expect(s.acceptInvitation('nope', 'new-1', (inv) => ({ invitation: inv, membership: m }))).rejects.toBeInstanceOf(NotFoundError);
    });

    it('pages the audit log newest first without skipping entries made in the same millisecond', async () => {
      const s = await make();
      const at = '2026-10-01T03:00:00.000Z';
      await s.appendAudit(auditAt('2026-10-01T01:00:00.000Z', 'a'));
      await s.appendAudit(auditAt(at, 'b'));
      await s.appendAudit(auditAt(at, 'c'));
      await s.appendAudit(auditAt(at, 'd', 'org-2'));
      const first = await s.listAudit('org-1', { limit: 2 });
      expect(first.map((e) => e.id)).toEqual([createAuditEntryId(at, 'c'), createAuditEntryId(at, 'b')]);
      const rest = await s.listAudit('org-1', { limit: 2, before: first[1]!.id });
      expect(rest.map((e) => e.id)).toEqual([createAuditEntryId('2026-10-01T01:00:00.000Z', 'a')]);
      expect((await s.listAudit('org-2', { limit: 10 })).map((e) => e.orgId)).toEqual(['org-2']);
    });
  });
}

contract('memory', async () => new MemoryStore());

import { openEmulatorDb } from '../../../packages/store/test/emulator/emulatorDb.js';

const emulator = process.env.FIRESTORE_EMULATOR_HOST;
describe.skipIf(!emulator)('Firestore emulator', () => {
  contract('firestore', async () => {
    // The guard, a dedicated named app and its project id check are in emulatorDb.ts; this project is emptied for every test.
    const { store } = await openEmulatorDb('demo-kopichat');
    return store;
  });
});
