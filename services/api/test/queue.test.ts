import { describe, expect, it } from 'vitest';
import { detection, makeResident, setup, storedCase } from './helpers.js';

describe('queue overview and senior context', () => {
  it('counts open cases, includes closed cases only on request, supports rule filtering, and exposes I5 pain guidance', async () => {
    const { app, as, store } = setup();
    await store.createResident({ ...makeResident('res-1', { householdNotes: 'Neighbour visits weekly' }), synthetic: true });
    await store.createResident(makeResident('res-2', { active: false }));
    for (const c of [
      storedCase({ id: 'monitor', autoUrgency: 'watch' }),
      storedCase({ id: 'attention', rule: 'I1', autoUrgency: 'emergency' }),
      storedCase({
        id: 'knee-pain',
        rule: 'I5',
        autoUrgency: 'action',
        detections: [
          detection({
            rule: 'I5',
            urgency: 'action',
            summary: 'Persistent right knee pain over 3 days',
            painArea: 'knee',
            painDays: 3,
            painGuidance: 'connect_doctor',
          }),
        ],
      }),
      storedCase({ id: 'closed', status: 'closed', rule: 'I3', autoUrgency: 'emergency' }),
    ]) {
      await store.putCase(c);
    }
    const open = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json();
    expect(open.summary).toEqual({ needsAttention: 2, monitor: 1, residents: 2 });
    expect(open.items.map((i: { caseId: string }) => i.caseId)).toEqual(['attention', 'knee-pain', 'monitor']);
    expect(open.items[0]).toMatchObject({ householdNotes: 'Neighbour visits weekly', synthetic: true });
    expect(open.items[0].residentFacts).toContain('Lives alone');
    expect(open.items[1]).toMatchObject({
      caseId: 'knee-pain',
      rule: 'I5',
      painArea: 'knee',
      painDays: 3,
      painGuidance: 'connect_doctor',
      painGuidanceLabel: expect.stringContaining('polyclinic'),
    });

    const painOnly = (await app.inject({ method: 'GET', url: '/api/queue?rule=I5', ...as('staff') })).json();
    expect(painOnly.items.map((i: { caseId: string }) => i.caseId)).toEqual(['knee-pain']);

    const closed = (await app.inject({ method: 'GET', url: '/api/queue?includeClosed=true', ...as('staff') })).json();
    expect(closed.items).toHaveLength(4);
    expect(closed.summary).toEqual(open.summary);
    expect(closed.items.filter((i: { status: string }) => i.status !== 'closed')).toEqual(open.items);

    const detail = (await app.inject({ method: 'GET', url: '/api/cases/attention', ...as('staff') })).json();
    expect(detail.resident.staff).toMatchObject({ name: 'Wei Ling', phone: '+6561000000' });
    expect(detail.resident.synthetic).toBe(true);
  });

  it('reports zero attention positively and keeps closed-query access staff-only', async () => {
    const { app, as } = setup();
    const empty = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json();
    expect(empty.summary).toEqual({ needsAttention: 0, monitor: 0, residents: 0 });
    expect((await app.inject({ method: 'GET', url: '/api/queue?includeClosed=yes', ...as('staff') })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/queue?includeClosed=true', ...as('familyPhone') })).statusCode).toBe(403);
  });
});
