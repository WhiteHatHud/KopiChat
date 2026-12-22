import { describe, expect, it } from 'vitest';
import { call, makeResident, NOW, setup, storedCase } from './helpers.js';

/** Workstream C: what the staff screens are told about how each call ended. */

const STAFF_LEG_TO = '+6561234501';
const FAMILY_LEG_TO = '+6591234502';

async function seeded(calls: ReturnType<typeof call>[]) {
  const ctx = setup();
  await ctx.store.createResident(makeResident('res-1', { consent: { shareMood: true, recordedAt: NOW.toISOString(), recordedBy: 'staff-1' } }));
  await ctx.store.putCase(storedCase());
  await ctx.store.addCalls(calls);
  const detail = async () => (await ctx.app.inject({ method: 'GET', url: '/api/cases/case-1', ...ctx.as('staff') })).json();
  return { ...ctx, detail };
}

describe('case page: whether each call reached the senior', () => {
  const reachOf = async (override: Parameters<typeof call>[0]) => {
    const { detail } = await seeded([call({ id: 'c', ...override })]);
    const calls = (await detail()).calls as { id: string; reach: string; status: string }[];
    return calls.find((c) => c.id === 'c')!;
  };

  it('is reached for a completed call the senior spoke on', async () => {
    expect(await reachOf({ status: 'completed', conversation: { endedBy: 'agent', at: NOW.toISOString() } })).toMatchObject({ status: 'completed', reach: 'reached' });
  });

  it('is a service fault for a stream that dropped, though its status says completed', async () => {
    expect(await reachOf({ status: 'completed', conversation: { endedBy: 'stream_dropped', at: NOW.toISOString() } })).toMatchObject({ status: 'completed', reach: 'service_fault' });
  });

  it('is a service fault for a gateway error', async () => {
    expect(await reachOf({ status: 'completed', conversation: { endedBy: 'gateway_error', at: NOW.toISOString() } })).toMatchObject({ reach: 'service_fault' });
  });

  it('is missed when nobody answered', async () => {
    expect(await reachOf({ status: 'no_answer', durationSec: undefined })).toMatchObject({ reach: 'missed' });
  });

  it('is pending while the call is scheduled or in progress', async () => {
    expect(await reachOf({ status: 'in_progress', durationSec: undefined, endedAt: undefined })).toMatchObject({ reach: 'pending' });
    expect(await reachOf({ status: 'scheduled', durationSec: undefined, endedAt: undefined })).toMatchObject({ reach: 'pending' });
  });

  it('agrees with the unreached list on the same calls', async () => {
    // One day, one dropped stream and nothing else: the queue says "system fault", so reach must not say reached.
    const { app, as, detail } = await seeded([
      call({ id: 'dropped', localDate: '2026-10-01', status: 'completed', conversation: { endedBy: 'stream_dropped', at: NOW.toISOString() } }),
    ]);
    const queue = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json();
    expect(queue.unreached.items).toMatchObject([{ reason: 'service_fault', ourFault: true }]);
    expect(((await detail()).calls as { reach: string }[]).map((c) => c.reach)).toEqual(['service_fault']);
  });
});

describe('Call Now progress: emergency alert calls', () => {
  const leg = (recipient: 'staff' | 'family', to: string, extra: Record<string, unknown> = {}) => ({ recipient, to, name: 'Alice Tan', ...extra });
  const progressOf = async (emergency: unknown) => {
    const ctx = await seeded([
      call({ id: '2026-10-01-now-1', trigger: 'staff', requestedBy: 'staff-1', conversation: { endedBy: 'emergency', at: NOW.toISOString() }, ...(emergency ? { emergency } : {}) } as never),
    ]);
    const res = await ctx.app.inject({ method: 'GET', url: '/api/residents/res-1/calls/2026-10-01-now-1', ...ctx.as('staff') });
    return { res, body: res.json(), ...ctx };
  };

  const placedLeg = (recipient: 'staff' | 'family', to: string, extra: Record<string, unknown> = {}) => leg(recipient, to, { providerCallId: 'CA123', ...extra });

  it('tells an answered leg from one that pressed 1', async () => {
    const { body } = await progressOf({
      at: NOW.toISOString(),
      caseId: 'case-1',
      legs: [
        placedLeg('staff', STAFF_LEG_TO, { outcome: 'answered', answeredAt: NOW.toISOString() }),
        placedLeg('family', FAMILY_LEG_TO, { outcome: 'completed', answeredAt: NOW.toISOString(), acknowledgedAt: NOW.toISOString() }),
        placedLeg('family', '+6591234503', { outcome: 'no_answer' }),
      ],
    });
    expect(body.emergencyLegs).toEqual([
      { role: 'staff', outcome: 'answered', answered: true, acknowledged: false, placed: true, settled: false },
      { role: 'family', outcome: 'completed', answered: true, acknowledged: true, placed: true, settled: true },
      { role: 'family', outcome: 'no_answer', answered: false, acknowledged: false, placed: true, settled: true },
    ]);
  });

  it('is acknowledged only where acknowledgedAt is set', async () => {
    const { body } = await progressOf({ at: NOW.toISOString(), caseId: 'case-1', legs: [placedLeg('staff', STAFF_LEG_TO, { outcome: 'completed', answeredAt: NOW.toISOString(), endedAt: NOW.toISOString() })] });
    expect(body.emergencyLegs[0]).toMatchObject({ answered: true, acknowledged: false });
  });

  it('counts a completed leg as answered even when its answer callback never arrived (model: completed is an answered call)', async () => {
    const { body } = await progressOf({ at: NOW.toISOString(), caseId: 'case-1', legs: [placedLeg('staff', STAFF_LEG_TO, { outcome: 'completed', endedAt: NOW.toISOString() })] });
    expect(body.emergencyLegs[0]).toMatchObject({ outcome: 'completed', answered: true, acknowledged: false });
  });

  it('counts an answered outcome as answered even without answeredAt, since the answer timestamp can be missing', async () => {
    const { body } = await progressOf({ at: NOW.toISOString(), caseId: 'case-1', legs: [placedLeg('staff', STAFF_LEG_TO, { outcome: 'answered' })] });
    expect(body.emergencyLegs[0]).toMatchObject({ outcome: 'answered', answered: true, acknowledged: false, placed: true, settled: false });
  });

  it('counts a recorded press of 1 as an answered call (a press needs one)', async () => {
    const { body } = await progressOf({ at: NOW.toISOString(), caseId: 'case-1', legs: [placedLeg('staff', STAFF_LEG_TO, { outcome: 'answered', acknowledgedAt: NOW.toISOString() })] });
    expect(body.emergencyLegs[0]).toMatchObject({ answered: true, acknowledged: true });
  });

  describe('which legs were actually placed', () => {
    const only = async (legs: Record<string, unknown>[]) => (await progressOf({ at: NOW.toISOString(), caseId: 'case-1', legs })).body.emergencyLegs as { placed: boolean; settled: boolean }[];

    it('does not call a claimed leg, or one refused for a demo destination, a placed call', async () => {
      const legs = await only([
        leg('staff', STAFF_LEG_TO, { claimedAt: NOW.toISOString(), attemptId: 'a1' }),
        leg('family', FAMILY_LEG_TO, { error: 'Not a registered test destination' }),
      ]);
      expect(legs.map((l) => l.placed)).toEqual([false, false]);
      // A claim is a dial in progress, so it is not settled; a refusal is final.
      expect(legs.map((l) => l.settled)).toEqual([false, true]);
    });

    it('does not call a leg the provider could not place, or reported failed, a placed call', async () => {
      const legs = await only([
        leg('staff', STAFF_LEG_TO, { error: 'Twilio 500', retryable: true }),
        leg('family', FAMILY_LEG_TO, { outcome: 'failed', errorCode: '21211' }),
      ]);
      expect(legs).toEqual([
        { role: 'staff', outcome: null, answered: false, acknowledged: false, placed: false, settled: false },
        { role: 'family', outcome: 'failed', answered: false, acknowledged: false, placed: false, settled: true },
      ].map((e) => expect.objectContaining(e)));
    });

    it('counts a leg as dialled when the provider reported it ringing or answered, even if it then failed', async () => {
      const legs = await only([
        leg('staff', STAFF_LEG_TO, { outcome: 'failed', ringingAt: NOW.toISOString() }),
        leg('family', FAMILY_LEG_TO, { outcome: 'failed', answeredAt: NOW.toISOString() }),
        placedLeg('family', '+6591234503', { outcome: 'failed' }),
      ]);
      expect(legs.map((l) => [l.placed, l.settled])).toEqual([[true, true], [true, true], [true, true]]);
    });

    it('leaves a retryable leg that has not been dialled yet unsettled', async () => {
      const legs = await only([leg('staff', STAFF_LEG_TO, { error: 'Twilio 500', retryable: true })]);
      expect(legs).toEqual([expect.objectContaining({ placed: false, settled: false })]);
    });

    it('is settled once a placed leg has a final outcome, and not while it is ringing', async () => {
      const legs = await only([placedLeg('staff', STAFF_LEG_TO, { outcome: 'ringing' }), placedLeg('family', FAMILY_LEG_TO, { outcome: 'busy' })]);
      expect(legs).toEqual([expect.objectContaining({ placed: true, settled: false }), expect.objectContaining({ placed: true, settled: true })]);
    });
  });

  it('has no emergencyLegs when the emergency rang nobody, as before', async () => {
    const rung = await progressOf({ at: NOW.toISOString(), caseId: 'case-1', nobodyRung: true });
    expect(rung.res.statusCode).toBe(200);
    expect(rung.body).not.toHaveProperty('emergencyLegs');
    expect(rung.body.emergencyNobodyRung).toBe(true);
    const none = await progressOf(undefined);
    expect(none.res.statusCode).toBe(200);
    expect(none.body).not.toHaveProperty('emergencyLegs');
    expect(none.body).not.toHaveProperty('emergencyNobodyRung');
  });

  it('carries no phone number, name or provider id, and exactly the agreed fields', async () => {
    const { res, body } = await progressOf({
      at: NOW.toISOString(),
      caseId: 'case-1',
      legs: [
        placedLeg('staff', STAFF_LEG_TO, { outcome: 'answered', answeredAt: NOW.toISOString(), address: '1 Example Road' }),
        placedLeg('family', FAMILY_LEG_TO, { outcome: 'ringing' }),
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(body.emergencyLegs.map((l: object) => Object.keys(l).sort())).toEqual(Array(2).fill(['acknowledged', 'answered', 'outcome', 'placed', 'role', 'settled']));
    for (const secret of [STAFF_LEG_TO, FAMILY_LEG_TO, 'Alice Tan', 'CA123', '1 Example Road']) expect(res.body).not.toContain(secret);
  });

  it('is not on what family see (characterisation: the family view never carried emergency legs)', async () => {
    const ctx = await seeded([
      call({
        id: '2026-10-01-0',
        conversation: { endedBy: 'emergency', at: NOW.toISOString() },
        emergency: { at: NOW.toISOString(), caseId: 'case-1', nobodyRung: true, legs: [placedLeg('family', FAMILY_LEG_TO, { outcome: 'answered', answeredAt: NOW.toISOString(), acknowledgedAt: NOW.toISOString() })] },
      } as never),
    ]);
    const res = await ctx.app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...ctx.as('familyPhone') });
    expect(res.statusCode).toBe(200);
    // Not vacuous: the call itself is on the family's page.
    expect(res.json().calls).toHaveLength(1);
    expect(res.body).not.toContain('emergencyLegs');
    expect(res.body).not.toContain('emergencyNobodyRung');
    expect(res.body).not.toContain('nobodyRung');
    expect(res.body).not.toContain('acknowledged');
    expect(res.body).not.toContain(FAMILY_LEG_TO);
  });
});
