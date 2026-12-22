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

  it('tells an answered leg from one that pressed 1', async () => {
    const { body } = await progressOf({
      at: NOW.toISOString(),
      caseId: 'case-1',
      legs: [
        leg('staff', STAFF_LEG_TO, { outcome: 'answered', answeredAt: NOW.toISOString() }),
        leg('family', FAMILY_LEG_TO, { outcome: 'completed', answeredAt: NOW.toISOString(), acknowledgedAt: NOW.toISOString() }),
        leg('family', FAMILY_LEG_TO, { outcome: 'no_answer' }),
      ],
    });
    expect(body.emergencyLegs).toEqual([
      { role: 'staff', outcome: 'answered', answered: true, acknowledged: false },
      { role: 'family', outcome: 'completed', answered: true, acknowledged: true },
      { role: 'family', outcome: 'no_answer', answered: false, acknowledged: false },
    ]);
  });

  it('is acknowledged only where acknowledgedAt is set', async () => {
    const { body } = await progressOf({ at: NOW.toISOString(), caseId: 'case-1', legs: [leg('staff', STAFF_LEG_TO, { outcome: 'completed', answeredAt: NOW.toISOString(), endedAt: NOW.toISOString() })] });
    expect(body.emergencyLegs[0]).toMatchObject({ answered: true, acknowledged: false });
  });

  it('has no emergencyLegs when the emergency rang nobody, as before', async () => {
    expect((await progressOf({ at: NOW.toISOString(), caseId: 'case-1', nobodyRung: true })).body).not.toHaveProperty('emergencyLegs');
    expect((await progressOf(undefined)).body).not.toHaveProperty('emergencyLegs');
  });

  it('carries no phone number, name or address', async () => {
    const { res } = await progressOf({
      at: NOW.toISOString(),
      caseId: 'case-1',
      legs: [leg('staff', STAFF_LEG_TO, { outcome: 'answered', answeredAt: NOW.toISOString(), providerCallId: 'CA123' }), leg('family', FAMILY_LEG_TO, { outcome: 'ringing' })],
    });
    expect(res.body).not.toContain(STAFF_LEG_TO);
    expect(res.body).not.toContain(FAMILY_LEG_TO);
    expect(res.body).not.toContain('Alice Tan');
    expect(res.body).not.toContain('CA123');
  });

  it('is not on what family see (characterisation: the family view never carried emergency legs)', async () => {
    const ctx = await seeded([
      call({
        id: '2026-10-01-0',
        conversation: { endedBy: 'emergency', at: NOW.toISOString() },
        emergency: { at: NOW.toISOString(), caseId: 'case-1', legs: [leg('family', FAMILY_LEG_TO, { outcome: 'answered', answeredAt: NOW.toISOString(), acknowledgedAt: NOW.toISOString() })] },
      } as never),
    ]);
    const res = await ctx.app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...ctx.as('familyPhone') });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('emergencyLegs');
    expect(res.body).not.toContain('acknowledged');
    expect(res.body).not.toContain(FAMILY_LEG_TO);
  });
});
