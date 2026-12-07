import type { EnqueueRequest, TaskQueue } from '@kopichat/cloud';
import { persistCallbackRequest, type DemoSettings } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { call, makeResident, NOW, residentInput, setup, storedCase, WEI_LING } from './helpers.js';

const TEST_PHONE = '+6591112222';
const TEST_FAMILY = '+6593334444';
const STRANGER = '+6595556666';
const demo: DemoSettings = {
  destinations: [
    { id: 'phone-a', label: 'Test phone A', phone: TEST_PHONE, holder: 'Presenter', consentedAt: '2026-09-01T00:00:00.000Z', recordedBy: 'ops@kopichat.example' },
    { id: 'phone-b', label: 'Test phone B', phone: TEST_FAMILY, email: 'alice@example.org', holder: 'Colleague', consentedAt: '2026-09-01T00:00:00.000Z', recordedBy: 'ops@kopichat.example' },
  ],
  enabledAt: '2026-09-01T00:00:00.000Z',
  enabledBy: 'ops@kopichat.example',
};

class FakeQueue implements TaskQueue {
  readonly tasks: EnqueueRequest[] = [];
  async enqueue(req: EnqueueRequest): Promise<'created' | 'exists'> {
    this.tasks.push(req);
    return 'created';
  }
}

async function seeded() {
  const queue = new FakeQueue();
  const ctx = setup({ calls: { queue, cooldownMs: 600_000 } });
  await ctx.store.updateOrganization('org-1', (o) => ({ ...o, demo }));
  await ctx.store.createResident(makeResident('res-1', { phone: TEST_PHONE, family: { name: 'Alice Lim', sms: TEST_FAMILY, email: 'alice@example.org' } }));
  return { ...ctx, queue };
}

/** Every number a staff or family screen of the demo organization could otherwise show. */
const KNOWN = [TEST_PHONE, TEST_FAMILY, STRANGER, WEI_LING.phone, '+6563333333', '+6562222222', '+6592222222'];

function assertNoNumbers(body: string, where: string) {
  const flat = body.replace(/[\s\-().]/g, '');
  for (const n of KNOWN) expect(flat.includes(n.slice(3)), `${where} shows ${n}`).toBe(false);
  expect(flat, where).not.toMatch(/\+[1-9]\d{7,14}/);
}

describe('a demo organization', () => {
  it('shows no phone number on any screen, staff or family', async () => {
    const { app, as, store } = await seeded();
    await store.addCalls([call({ emergency: { at: NOW.toISOString(), caseId: 'case-1', quote: 'help', legs: [{ recipient: 'staff', to: WEI_LING.phone, error: 'x' }] } })]);
    await store.putCase(
      storedCase({
        notifications: [
          { recipient: 'family', channel: 'sms', address: TEST_FAMILY, sentAt: '2026-10-01T01:00:00.000Z' },
          { recipient: 'staff', channel: 'voice', address: WEI_LING.phone, sentAt: '2026-10-01T01:00:00.000Z' },
        ],
      }),
    );
    await persistCallbackRequest(store, (await store.getResident('res-1'))!, 'call-1', { who: 'Auntie Mei', number: STRANGER, confirmed: true, turn: 3 }, NOW);

    const staffRoutes = [
      '/api/me',
      '/api/organization',
      '/api/organization/members',
      '/api/residents',
      '/api/residents/res-1',
      '/api/queue',
      '/api/cases/case-1',
      '/api/contact-requests',
      '/api/demo-destinations',
    ];
    for (const url of staffRoutes) {
      const res = await app.inject({ method: 'GET', url, ...as('staff') });
      expect(res.statusCode, url).toBe(200);
      assertNoNumbers(res.body, url);
    }
    for (const url of ['/api/family/residents', '/api/family/residents/res-1/dashboard', '/api/family/contact-requests']) {
      const res = await app.inject({ method: 'GET', url, ...as('familyEmail') });
      expect(res.statusCode, url).toBe(200);
      assertNoNumbers(res.body, url);
    }
    // Writes answer with the record too.
    const patched = await app.inject({ method: 'PATCH', url: '/api/residents/res-1', ...as('staff'), payload: { callTime: '11:00' } });
    expect(patched.statusCode).toBe(200);
    assertNoNumbers(patched.body, 'PATCH /api/residents/res-1');
    const profile = await app.inject({ method: 'PATCH', url: '/api/me', ...as('staff'), payload: { name: 'Wei Ling' } });
    expect(profile.json()).toMatchObject({ phone: '+65 •••• 0000', phonesMasked: true });
  });

  it('keeps the last four digits, so a presenter can tell the test phones apart', async () => {
    const { app, as } = await seeded();
    const r = (await app.inject({ method: 'GET', url: '/api/residents/res-1', ...as('staff') })).json();
    expect(r.phone).toBe('+65 •••• 2222');
    const offered = (await app.inject({ method: 'GET', url: '/api/demo-destinations', ...as('staff') })).json();
    expect(offered).toEqual({
      demo: true,
      destinations: [
        { id: 'phone-a', label: 'Test phone A', phone: '+65 •••• 2222', email: null },
        { id: 'phone-b', label: 'Test phone B', phone: '+65 •••• 4444', email: 'alice@example.org' },
      ],
    });
  });

  it('takes test phones by their id, and refuses any other number where it is typed', async () => {
    const { app, as, store } = await seeded();
    const created = await app.inject({
      method: 'POST',
      url: '/api/residents',
      ...as('staff'),
      payload: residentInput({ phone: 'dest:phone-a', family: { name: 'Alice Lim', sms: 'dest:phone-b' } }),
    });
    expect(created.statusCode).toBe(201);
    const saved = (await store.getResident(created.json().id))!;
    expect([saved.phone, saved.family?.sms]).toEqual([TEST_PHONE, TEST_FAMILY]);

    const typed = await app.inject({ method: 'POST', url: '/api/residents', ...as('staff'), payload: residentInput({ phone: STRANGER, family: undefined }) });
    expect(typed.statusCode).toBe(409);
    expect(typed.json().reason).toBe('destination_not_allowed');
    const unknown = await app.inject({ method: 'PATCH', url: '/api/residents/res-1', ...as('staff'), payload: { phone: 'dest:phone-z' } });
    expect(unknown.json().reason).toBe('destination_unknown');
    const family = await app.inject({ method: 'PATCH', url: '/api/residents/res-1', ...as('staff'), payload: { family: { name: 'Bob', sms: STRANGER } } });
    expect(family.json().reason).toBe('destination_not_allowed');
    expect((await store.getResident('res-1'))!.family?.sms).toBe(TEST_FAMILY);
  });

  it('lets staff ring a test phone now, and refuses any other number up front', async () => {
    const { app, as, store, queue } = await seeded();
    expect((await app.inject({ method: 'POST', url: '/api/residents/res-1/calls', ...as('staff') })).statusCode).toBe(202);
    await store.createResident(makeResident('res-2', { phone: STRANGER }));
    const res = await app.inject({ method: 'POST', url: '/api/residents/res-2/calls', ...as('staff') });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe('destination_not_allowed');
    expect(queue.tasks).toHaveLength(1);
    expect((await store.getResident('res-2'))!.callSlot).toBeUndefined();
  });

  it('is told apart from other organizations, whose numbers are shown and typed as before', async () => {
    const { app, as, store } = await seeded();
    const me = (await app.inject({ method: 'GET', url: '/api/me', ...as('staff') })).json();
    expect(me.memberships).toEqual([expect.objectContaining({ orgId: 'org-1', demo: true })]);
    expect((await app.inject({ method: 'GET', url: '/api/organization', ...as('staff') })).json().demo).toBe(true);

    await store.createResident({ ...makeResident('res-9', { phone: STRANGER }), orgId: 'org-2' });
    expect((await app.inject({ method: 'GET', url: '/api/residents/res-9', ...as('outsider') })).json().phone).toBe(STRANGER);
    expect((await app.inject({ method: 'GET', url: '/api/demo-destinations', ...as('outsider') })).json()).toEqual({ demo: false, destinations: [] });
    const typed = await app.inject({ method: 'POST', url: '/api/residents', ...as('outsider'), payload: residentInput({ phone: 'dest:phone-a' }) });
    expect(typed.statusCode).toBe(400);
  });
});
