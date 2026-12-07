import { currentBudgetMonth, loadBudgetSettings, recordDirectSpend, USD, type Detection } from '@kopichat/core';
import { MemoryStore, type CallRecord } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { createApiServer } from '../src/app.js';
import { CASE_CALLS } from '../src/views.js';
import { call, detection, FakeVerifier, makeResident, NOW, residentInput, said, seedAccounts, setup, storedCase, wellbeing } from './helpers.js';

describe('health and authentication', () => {
  it('serves /healthz and /health without a token', async () => {
    const { app } = setup();
    for (const url of ['/healthz', '/health']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    }
  });

  it('allows the configured browser origin and answers its preflight', async () => {
    const store = new MemoryStore();
    const app = createApiServer({
      store,
      verifier: new FakeVerifier(),
      corsOrigins: ['http://localhost:5173'],
    });
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/queue',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const other = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://evil.example' } });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects missing and invalid tokens with 401', async () => {
    const { app, as } = setup();
    expect((await app.inject({ method: 'GET', url: '/api/residents', ...as(null) })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/residents', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/residents', headers: { authorization: 'Basic abc' } })).statusCode).toBe(401);
  });

  it('rejects users without a verified contact (FAM-01)', async () => {
    const { app, as } = setup();
    const res = await app.inject({ method: 'GET', url: '/api/family/residents', ...as('unverifiedEmail') });
    expect(res.statusCode).toBe(403);
  });

  it('keeps staff and family routes apart', async () => {
    const { app, as, store } = setup();
    await store.createResident(makeResident('res-1'));
    const fam = await app.inject({ method: 'GET', url: '/api/queue', ...as('familyEmail') });
    expect(fam.statusCode).toBe(403);
    expect(fam.json().reason).toBe('no_organization');
    expect((await app.inject({ method: 'GET', url: '/api/queue', ...as('familyPhone') })).statusCode).toBe(403);
    const staffAsFamily = await app.inject({ method: 'GET', url: '/api/family/residents', ...as('staff') });
    expect(staffAsFamily.statusCode).toBe(200);
    expect(staffAsFamily.json().residents).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('staff') })).statusCode).toBe(404);
  });

  it('sets no-store and nosniff headers', async () => {
    const { app, as } = setup();
    const res = await app.inject({ method: 'GET', url: '/api/residents', ...as('staff') });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('hides internal error details', async () => {
    const store = new MemoryStore();
    seedAccounts(store);
    store.listResidents = async () => {
      throw new Error('secret database detail');
    };
    const app = createApiServer({ store, verifier: new FakeVerifier() });
    const res = await app.inject({ method: 'GET', url: '/api/residents', headers: { authorization: 'Bearer staff' } });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('secret');
  });

  it('returns 4xx for malformed JSON bodies', async () => {
    const { app, as } = setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/residents',
      headers: { ...as('staff').headers, 'content-type': 'application/json' },
      payload: '{bad json',
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('residents (USR-01..03)', () => {
  it('registers a senior with normalized +65 contacts', async () => {
    const { app, as } = setup();
    const res = await app.inject({ method: 'POST', url: '/api/residents', ...as('staff'), payload: residentInput() });
    expect(res.statusCode).toBe(201);
    const r = res.json();
    expect(r).toMatchObject({
      id: 'id-1',
      channel: 'pstn',
      active: true,
      serviceStartedAt: NOW.toISOString(),
      familyLookup: ['+6591000002', 'alice@example.org'],
    });
    expect(r.family.voice).toBe('+6591000002');
    expect(r.staff).toEqual({ uid: 'staff-1', name: 'staff@example.org', phone: '+6561000000', voice: '+6561000000', email: 'staff@example.org' });
  });

  it('records Singapore English language at registration and rejects unsupported languages', async () => {
    const { app, as } = setup();
    expect((await app.inject({ method: 'POST', url: '/api/residents', ...as('staff'), payload: residentInput() })).json().language).toBeUndefined();
    const en = await app.inject({ method: 'POST', url: '/api/residents', ...as('staff'), payload: residentInput({ language: 'en' }) });
    expect(en.json().language).toBe('en');
    const patched = await app.inject({ method: 'PATCH', url: `/api/residents/${en.json().id}`, ...as('staff'), payload: { language: 'fr' } });
    expect(patched.json().language).toBe('en');
    expect((await app.inject({ method: 'POST', url: '/api/residents', ...as('staff'), payload: residentInput({ language: 'ko' }) })).statusCode).toBe(400);
  });

  it('puts only a member of the team in charge, whatever contact is typed in', async () => {
    const { app, as } = setup();
    const typed = { staff: { name: 'Someone else', phone: '+6569999999', email: 'x@example.com' } };
    const own = await app.inject({ method: 'POST', url: '/api/residents', ...as('otherStaff'), payload: residentInput(typed) });
    expect(own.json().staff).toEqual({
      uid: 'staff-2',
      name: 'Faizal',
      phone: '+6562222222',
      voice: '+6562222222',
      sms: '+6592222222',
      email: 'faizal@example.org',
    });
    expect(own.json().owner.uid).toBe('staff-2');
    const forColleague = residentInput({ staffUid: 'staff-2' });
    expect((await app.inject({ method: 'POST', url: '/api/residents', ...as('staff'), payload: residentInput({ staffUid: 'staff-1' }) })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/residents', ...as('otherStaff'), payload: residentInput({ staffUid: 'staff-1' }) })).json().reason).toBe('forbidden_role');
    const byAdmin = await app.inject({ method: 'POST', url: '/api/residents', ...as('admin'), payload: forColleague });
    expect(byAdmin.json()).toMatchObject({ owner: { uid: 'staff-2' }, staff: { uid: 'staff-2', name: 'Faizal' } });
    expect((await app.inject({ method: 'POST', url: '/api/residents', ...as('admin'), payload: residentInput({ staffUid: 'staff-9' }) })).json().reason).toBe('not_active_member');
    const patched = await app.inject({ method: 'PATCH', url: `/api/residents/${own.json().id}`, ...as('otherStaff'), payload: typed });
    expect(patched.json().staff.uid).toBe('staff-2');
  });

  it('refuses to put anyone in charge who has no phone number on their account', async () => {
    const { app, as, store } = setup();
    await store.mutateMembership('org-1', 'staff-2', ({ phone: _p, sms: _s, ...m }) => m);
    const own = await app.inject({ method: 'POST', url: '/api/residents', ...as('otherStaff'), payload: residentInput() });
    expect(own.statusCode).toBe(409);
    expect(own.json()).toMatchObject({ reason: 'staff_phone_missing', error: expect.stringContaining('Your account') });
    const forThem = await app.inject({ method: 'POST', url: '/api/residents', ...as('admin'), payload: residentInput({ staffUid: 'staff-2' }) });
    expect(forThem.json()).toMatchObject({ reason: 'staff_phone_missing', error: expect.stringContaining('Faizal') });
    await store.createResident(makeResident('res-1'));
    await store.updateResident('res-1', ({ owner: _o, ...r }) => r);
    expect((await app.inject({ method: 'POST', url: '/api/residents/res-1/owner', ...as('otherStaff') })).json().reason).toBe('staff_phone_missing');
    expect((await app.inject({ method: 'PUT', url: '/api/residents/res-1/owner', ...as('admin'), payload: { uid: 'staff-2' } })).json().reason).toBe('staff_phone_missing');
    expect((await store.getResident('res-1'))!.staff.uid).toBe('staff-1');
  });

  it.each([
    ['phone without a country code', { phone: '90-1234-5678' }, 'phone'],
    ['bad call time', { callTime: '25:00' }, 'callTime'],
    ['unknown time zone', { timeZone: 'Mars/Base' }, 'timeZone'],
    ['family without sms or email', { family: { name: 'A' } }, 'family.sms'],
    ['missing name', { name: '' }, 'name'],
  ])('rejects %s', async (_label, overrides, path) => {
    const { app, as } = setup();
    const res = await app.inject({ method: 'POST', url: '/api/residents', ...as('staff'), payload: residentInput(overrides) });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues.map((i: { path: string }) => i.path)).toContain(path);
  });

  it('lists, reads and patches seniors', async () => {
    const { app, as, store } = setup();
    await store.createResident(makeResident('res-1', { channel: 'whatsapp' }));
    expect((await app.inject({ method: 'GET', url: '/api/residents', ...as('staff') })).json().residents).toHaveLength(1);
    expect((await app.inject({ method: 'GET', url: '/api/residents/res-1', ...as('staff') })).json().name).toBe('Mdm Lim Siew Lan');
    expect((await app.inject({ method: 'GET', url: '/api/residents/nope', ...as('staff') })).statusCode).toBe(404);

    const patched = await app.inject({ method: 'PATCH', url: '/api/residents/res-1', ...as('staff'), payload: { callTime: '09:30' } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ callTime: '09:30', channel: 'whatsapp' });

    const removed = await app.inject({ method: 'PATCH', url: '/api/residents/res-1', ...as('staff'), payload: { family: null } });
    expect(removed.json().family).toBeUndefined();
    expect(removed.json().familyLookup).toEqual([]);

    expect((await app.inject({ method: 'PATCH', url: '/api/residents/nope', ...as('staff'), payload: {} })).statusCode).toBe(404);
  });
});

describe('call import (USR-04)', () => {
  const transcript = [
    { speaker: 'agent', text: 'Good morning', startMs: 0, endMs: 1000 },
    { speaker: 'resident', text: Array.from({ length: 80 }, (_, i) => `word${i % 30}`).join(' '), startMs: 1800, endMs: 30000 },
  ];

  it('imports calls with speech features for the baseline', async () => {
    const { app, as, store } = setup();
    await store.createResident(makeResident('res-1'));
    const res = await app.inject({
      method: 'POST',
      url: '/api/residents/res-1/calls/import',
      ...as('staff'),
      payload: {
        calls: [
          { startedAt: '2026-09-01T01:00:00.000Z', endedAt: '2026-09-01T01:04:00.000Z', transcript },
          {
            startedAt: '2026-09-02T01:00:00.000Z',
            endedAt: '2026-09-02T01:01:00.000Z',
            transcript: [{ speaker: 'resident', text: 'fine', startMs: 0, endMs: 10 }],
          },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ imported: 2, usableForBaseline: 1 });
    const calls = await store.listCalls('res-1');
    expect(calls[1]).toMatchObject({ source: 'imported', durationSec: 240, analysisPending: true });
    expect(calls[1]!.speech?.features.responseLatencyMs).toBe(800);
  });

  it('validates the import payload and the resident', async () => {
    const { app, as, store } = setup();
    await store.createResident(makeResident('res-1'));
    const bad = await app.inject({
      method: 'POST',
      url: '/api/residents/res-1/calls/import',
      ...as('staff'),
      payload: { calls: [{ startedAt: '2026-09-02T01:00:00.000Z', endedAt: '2026-09-01T01:00:00.000Z', transcript }] },
    });
    expect(bad.statusCode).toBe(400);
    const missing = await app.inject({
      method: 'POST',
      url: '/api/residents/nope/calls/import',
      ...as('staff'),
      payload: { calls: [{ startedAt: '2026-09-01T01:00:00.000Z', endedAt: '2026-09-01T01:04:00.000Z', transcript }] },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('triage queue and cases (QUE-01..03)', () => {
  async function seeded() {
    const ctx = setup();
    await ctx.store.createResident(makeResident('res-1'));
    await ctx.store.createResident(
      makeResident('res-2', {
        name: 'Mr Tan Boon Huat',
        vulnerability: { livesAlone: false, hasCloseSupporter: true, needsCare: false, chronicConditions: [] },
      }),
    );
    await ctx.store.addCalls([call()]);
    await ctx.store.putCase(storedCase({ id: 'watch', residentId: 'res-2' }));
    await ctx.store.putCase(
      storedCase({
        id: 'emergency',
        rule: 'I1',
        autoUrgency: 'emergency',
        detections: [detection({ rule: 'I1', urgency: 'emergency', summary: 'Chest pain since morning' })],
        notifications: [
          {
            recipient: 'family',
            channel: 'sms',
            address: '+6591000002',
            sentAt: '2026-10-01T01:06:00.000Z',
            delivery: { status: 'delivered', at: '2026-10-01T01:06:05.000Z' },
          },
        ],
      }),
    );
    await ctx.store.putCase(storedCase({ id: 'closed', status: 'closed' }));
    return ctx;
  }

  it('lists open cases with emergency first and reasons (QUE-01)', async () => {
    const { app, as } = await seeded();
    const res = await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') });
    const items = res.json().items;
    expect(items.map((i: { caseId: string }) => i.caseId)).toEqual(['emergency', 'watch']);
    expect(items[0]).toMatchObject({ residentName: 'Mdm Lim Siew Lan', urgencyLabel: 'Immediate action', summary: 'Chest pain since morning', status: 'open' });
    expect(items[0].reason).toContain('Reported acute symptoms');
    expect(items[0].notifications).toHaveLength(1);
    expect(items[0].notifications[0].delivery).toEqual({ status: 'delivered', at: '2026-10-01T01:06:05.000Z' });
  });

  it('carries what each triage level asks for, including 995 guidance, and the whole scale as a legend (QUE-01)', async () => {
    const { app, as } = await seeded();
    const body = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json();
    expect(body.items[0].urgencyMeaning).toBe('Possible immediate danger to life or health. Act now or call 995.');
    expect(body.legend.map((l: { urgency: string }) => l.urgency)).toEqual(['emergency', 'urgent', 'action', 'watch']);
    expect(body.legend[3]).toEqual({
      urgency: 'watch',
      label: 'Monitor',
      action: 'monitor for now',
      meaning: 'No action needed yet. Continue monitoring on upcoming calls.',
    });
  });

  it('exposes I5 body pain metadata on case detail and calls', async () => {
    const { app, as, store } = await seeded();
    await store.addCalls([
      call({
        id: 'pain-call',
        startedAt: '2026-10-01T02:00:00.000Z',
        analysis: {
          at: '2026-10-01T02:05:00.000Z',
          turns: 4,
          intake: { date: '2026-10-01', status: 'normal' },
          pain: { date: '2026-10-01', severity: 'moderate', area: 'knee', limitsDailyActivity: true, reportedPainDays: 3 },
          memory: { topics: ['hawker centre'], plans: [], likes: [] },
        },
      }),
    ]);
    await store.putCase(
      storedCase({
        id: 'i5-knee',
        rule: 'I5',
        autoUrgency: 'action',
        detections: [
          detection({
            rule: 'I5',
            urgency: 'action',
            summary: 'Persistent knee ache for 3 days',
            painArea: 'knee',
            painDays: 3,
            painGuidance: 'connect_doctor',
            evidence: [{ callId: 'pain-call', quote: 'My right knee has been aching for three days', startMs: 1000, endMs: 2500 }],
          }),
        ],
      }),
    );
    const d = (await app.inject({ method: 'GET', url: '/api/cases/i5-knee', ...as('staff') })).json();
    expect(d.case).toMatchObject({
      id: 'i5-knee',
      rule: 'I5',
      ruleName: 'Body pain & aches',
      painArea: 'knee',
      painDays: 3,
      painGuidance: 'connect_doctor',
      painGuidanceLabel: 'Recommend connecting with a GP, polyclinic, or community nurse',
    });
    expect(d.case.reason).toContain('knee pain or soreness over 3 days');
    expect(d.detections[0]).toMatchObject({
      painArea: 'knee',
      painDays: 3,
      painGuidance: 'connect_doctor',
      painGuidanceLabel: 'Recommend connecting with a GP, polyclinic, or community nurse',
    });
    expect(d.calls.find((c: { id: string }) => c.id === 'pain-call').pain).toEqual({
      date: '2026-10-01',
      severity: 'moderate',
      area: 'knee',
      limitsDailyActivity: true,
      reportedPainDays: 3,
    });
  });

  it('names the case state rather than printing the stored value (QUE-01)', async () => {
    const { app, as, store } = await seeded();
    await store.putCase(storedCase({ id: 'watch', residentId: 'res-2', rule: 'I3', status: 'in_progress' }));
    const items = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json().items;
    const working = items.find((i: { caseId: string }) => i.caseId === 'watch');
    expect(working).toMatchObject({ status: 'in_progress', statusLabel: 'In progress' });
    expect(items[0]).toMatchObject({ status: 'open', statusLabel: 'Not started' });
  });

  it('tells staff nothing about the budget until it stops their calls, and then says so plainly', async () => {
    const spend = loadBudgetSettings({ AI_MONTHLY_CAP_USD: '100' });
    const { app, as, store } = setup({ spend });
    const month = currentBudgetMonth(NOW);
    await store.mutateSpendLedger(month, (l) => recordDirectSpend(l, 50 * USD, NOW));
    const quiet = await app.inject({ method: 'GET', url: '/api/spend', ...as('staff') });
    expect(quiet.statusCode).toBe(200);
    expect(quiet.body).toBe('null');

    await store.mutateSpendLedger(month, (l) => recordDirectSpend(l, 45 * USD, NOW));
    const used = (await app.inject({ method: 'GET', url: '/api/spend', ...as('staff') })).json();
    expect(used).toEqual({ month, paused: true, note: 'New check-in calls have stopped for this month. Emergency contact is unaffected.' });
  });

  it('keeps the month away from family and from anyone not signed in', async () => {
    const { app, as } = setup({ spend: loadBudgetSettings({}) });
    expect((await app.inject({ method: 'GET', url: '/api/spend', ...as('familyPhone') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/spend', ...as(null) })).statusCode).toBe(401);
  });

  it('reports nothing rather than guessing when no budget is configured', async () => {
    const { app, as } = setup();
    const res = await app.inject({ method: 'GET', url: '/api/spend', ...as('staff') });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toBeNull();
  });

  it('skips cases whose resident no longer exists', async () => {
    const { app, as, store } = await seeded();
    await store.putCase(storedCase({ id: 'orphan', residentId: 'gone' }));
    const items = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json().items;
    expect(items.map((i: { caseId: string }) => i.caseId)).not.toContain('orphan');
  });

  it('applies the staff rank adjustment to the queue order', async () => {
    const { app, as, store } = await seeded();
    await store.putCase(storedCase({ id: 'watch-boosted', residentId: 'res-2', rule: 'I3', staffScoreOffset: 10 }));
    const items = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json().items;
    expect(items.map((i: { caseId: string }) => i.caseId)).toEqual(['emergency', 'watch-boosted', 'watch']);
  });

  it('shows case evidence with staff-only audio and transcript actions (QUE-02)', async () => {
    const { app, as, store } = await seeded();
    await store.addCalls([call({ id: 'call-0', startedAt: '2026-09-30T01:00:00.000Z', audioUri: undefined })]);
    const res = await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') });
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.case).toMatchObject({ id: 'emergency', ruleName: 'Acute symptoms', urgency: 'emergency', staffUrgency: null, staffScoreOffset: 0 });
    expect(d.detections[0].evidence[0]).toMatchObject({ recordingAvailable: true, media: { expired: false, expiresAt: null } });
    expect(d.calls.find((c: { id: string }) => c.id === 'call-1')).toMatchObject({ recordingAvailable: true, hasTranscript: true });
    expect(res.body).not.toContain('gs://');
    expect(d.calls.find((c: { id: string }) => c.id === 'call-1').transcript).toBeUndefined();
    expect(d.calls.find((c: { id: string }) => c.id === 'call-0').transcript).toBeUndefined();
    expect(d.calls.find((c: { id: string }) => c.id === 'call-0').hasTranscript).toBe(true);
    expect(d.resident.householdNotes).toBeNull();
    expect(d.resident.synthetic).toBe(false);
  });

  it('returns the full transcript of an unquoted call only to staff in its organization', async () => {
    const { app, as, store } = await seeded();
    const unquoted = call({ id: 'call-0', startedAt: '2026-09-30T01:00:00.000Z' });
    await store.addCalls([unquoted]);
    const url = '/api/residents/res-1/calls/call-0/transcript';
    const get = (who: string | null) => app.inject({ method: 'GET', url, ...as(who) });
    expect((await get('staff')).json()).toEqual({ transcript: unquoted.transcript });
    expect((await get('outsider')).statusCode).toBe(404);
    expect((await get('familyEmail')).statusCode).toBe(403);
    expect((await get(null)).statusCode).toBe(401);
  });

  it('sends the update form its choices, so their names are not written twice (QUE-03)', async () => {
    const { app, as } = await seeded();
    const en = (await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') })).json();
    expect(en.case).toMatchObject({ statusLabel: 'Not started', urgencyMeaning: 'Possible immediate danger to life or health. Act now or call 995.' });
    expect(en.statusOptions).toEqual([
      { value: 'open', label: 'Not started' },
      { value: 'in_progress', label: 'In progress' },
      { value: 'closed', label: 'Done' },
    ]);
    expect(en.urgencyOptions.map((o: { value: string }) => o.value)).toEqual(['emergency', 'urgent', 'action', 'watch']);
    expect(en.urgencyOptions[1]).toEqual({ value: 'urgent', label: 'Review today', meaning: 'Needs checking today: contact the senior directly.' });
  });

  it('marks a synthetic senior on the case so a demo quote is not read as a real one (USR-04)', async () => {
    const { app, as, store } = await seeded();
    await store.updateResident('res-1', (r) => ({ ...r, synthetic: true }));
    const d = (await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') })).json();
    expect(d.resident.synthetic).toBe(true);
  });

  it('shows staff every tag with the turn, basis and confidence behind it', async () => {
    const { app, as, store } = await seeded();
    await store.updateCall('res-1', 'call-1', (c) => ({
      ...c,
      wellbeing: wellbeing(
        [
          { id: 'food.ate_little', turn: 1, basis: 'said', confidence: 0.9 },
          { id: 'speech.repeating', turn: 1, basis: 'inferred', confidence: 0.8 },
          { id: 'mood.lonely', turn: 7, basis: 'inferred', confidence: 0.8 },
        ],
        'Auntie Siew Lan had not eaten much.',
      ),
    }));
    await store.addCalls([call({ id: 'call-0', startedAt: '2026-09-30T01:00:00.000Z' })]);
    const d = (await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') })).json();
    const w = d.calls.find((c: { id: string }) => c.id === 'call-1').wellbeing;
    expect(w.headline).toBe('Auntie Siew Lan had not eaten much.');
    expect(w.domains).toMatchObject({ food: 'concern', speech: 'concern', mood: 'concern', sleep: 'unmentioned' });
    expect(w.tags).toEqual([
      { id: 'food.ate_little', label: 'Ate little', domain: 'food', polarity: 'concern', audience: 'family', turn: 1, basis: 'said', confidence: 0.9, quote: 'I only had a biscuit' },
      { id: 'speech.repeating', label: 'Repeating themselves', domain: 'speech', polarity: 'concern', audience: 'staff', turn: 1, basis: 'inferred', confidence: 0.8, quote: 'I only had a biscuit' },
      { id: 'mood.lonely', label: 'Lonely', domain: 'mood', polarity: 'concern', audience: 'family_with_consent', turn: 7, basis: 'inferred', confidence: 0.8, quote: null },
    ]);
    expect(d.calls.find((c: { id: string }) => c.id === 'call-0').wellbeing).toBeNull();
  });

  it('names the senior’s other open cases on a case, so handling one does not hide another', async () => {
    const { app, as, store } = await seeded();
    await store.putCase(storedCase({ id: 'meals', residentId: 'res-1', rule: 'I2' }));
    const d = (await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') })).json();
    expect(d.otherOpenCases).toEqual([
      expect.objectContaining({
        id: 'meals',
        rule: 'I2',
        ruleName: 'Nutrition & meals',
        urgency: 'watch',
        urgencyLabel: 'Monitor',
        summary: 'Barely ate yesterday',
        statusLabel: 'Not started',
        firstDetectedAt: '2026-10-01T01:05:00.000Z',
      }),
    ]);
    expect((await app.inject({ method: 'GET', url: '/api/cases/meals', ...as('staff') })).json().otherOpenCases.map((o: { id: string }) => o.id)).toEqual(['emergency']);
    expect((await app.inject({ method: 'GET', url: '/api/cases/watch', ...as('staff') })).json().otherOpenCases).toEqual([]);
  });

  it('shows details for closed cases and returns 404 for unknown ones', async () => {
    const { app, as } = await seeded();
    expect((await app.inject({ method: 'GET', url: '/api/cases/closed', ...as('staff') })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/cases/nope', ...as('staff') })).statusCode).toBe(404);
  });

  const spoken = (id: string, startedAt: string, usable = true, latency = 900, measuredFrom?: 'audio') =>
    call({
      id,
      startedAt,
      speech: {
        callId: id,
        at: startedAt,
        usable,
        exclusionReasons: usable ? [] : ['temporary_condition'],
        features: { lexicalDiversity: 0.7, repairRate: 1, responseLatencyMs: latency, topicCoherence: null },
        ...(measuredFrom ? { measuredFrom } : {}),
      },
    });

  describe('speech comparison (I3)', () => {
    const day = (n: number) => new Date(Date.parse('2026-06-01T01:00:00.000Z') + n * 86_400_000).toISOString();
    const features = { lexicalDiversity: 0.7, repairRate: 1, responseLatencyMs: 900, topicCoherence: null };
    const answered = (id: string, at: string, answer: string | null, extra: Partial<CallRecord> = {}) =>
      call({
        id,
        startedAt: at,
        audioUri: `gs://kopichat-audio/res-1/${id}.wav`,
        speech: { callId: id, at, usable: true, exclusionReasons: [], features },
        analysis: {
          at,
          turns: 4,
          intake: { date: at.slice(0, 10), status: 'unknown' },
          memory: { topics: [], plans: [], likes: [] },
          ...(answer ? { clips: [{ itemId: 'uls3.left_out', answer, startMs: 1000, endMs: 4000, quote: `${answer} said` }] } : {}),
        },
        ...extra,
      });
    const recentIds = ['r1', 'r2', 'now'];
    const recent = () => [
      answered('r1', '2026-09-29T01:00:00.000Z', null),
      answered('r2', '2026-09-30T01:00:00.000Z', null),
      answered('now', '2026-10-01T01:00:00.000Z', 'Often'),
    ];
    const i3 = (speechChange?: Detection['speechChange'], evidence: Detection['evidence'] = []) =>
      storedCase({ id: 'i3', rule: 'I3', detections: [detection({ rule: 'I3', evidence, ...(speechChange ? { speechChange } : {}) })] });
    const contributors = [{ feature: 'responseLatencyMs' as const, adverseZ: 3, baselineMean: 900, recentMean: 5000 }];

    async function seededI3(calls: CallRecord[], speechChange: Detection['speechChange'] | null = { callId: 'now', contributors, recentCallIds: recentIds }) {
      const ctx = await seeded();
      await ctx.store.updateResident('res-1', (r) => ({ ...r, serviceStartedAt: '2026-06-01T00:00:00.000Z' }));
      await ctx.store.addCalls(calls);
      await ctx.store.putCase(i3(speechChange ?? undefined));
      const detail = async () => (await ctx.app.inject({ method: 'GET', url: '/api/cases/i3', ...ctx.as('staff') })).json();
      return { ...ctx, detail };
    }

    it('pairs a recent answer with the usual one from the baseline period, to be played through the recording endpoint', async () => {
      const usual = Array.from({ length: 8 }, (_, i) => answered(`u${i}`, day(i * 3), 'Hardly ever or never'));
      const { app, as, detail } = await seededI3([...usual, ...recent()]);
      const d = await detail();
      expect(d.speechComparison).toMatchObject({
        callId: 'now',
        averagedOver: 3,
        recentCalls: 3,
        recentRecordings: 3,
        usualCalls: 8,
        usualRecordings: 8,
        message: null,
      });
      expect(d.speechComparison.changes).toEqual([expect.objectContaining({ feature: 'responseLatencyMs', baselineMean: 900, recentMean: 5000 })]);
      const [pair] = d.speechComparison.questions;
      expect(pair).toMatchObject({
        itemId: 'uls3.left_out',
        question: 'How often do you feel left out?',
        usual: { callId: 'u7', answer: 'Hardly ever or never' },
        usualFromBaseline: true,
        recent: { callId: 'now', answer: 'Often', startMs: 1000, endMs: 4000 },
      });
      expect(JSON.stringify(d.speechComparison)).not.toContain('gs://');

      const other = (await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') })).json();
      expect(other.speechComparison).toBeNull();
    });

    it('falls back to the latest earlier call once the baseline period has passed its retention period', async () => {
      const usual = Array.from({ length: 8 }, (_, i) => answered(`u${i}`, day(i * 3), 'Hardly ever or never'));
      const { app, as, detail } = await seededI3([...usual, answered('later', '2026-09-20T01:00:00.000Z', 'Some of the time'), ...recent()]);
      expect((await app.inject({ method: 'PATCH', url: '/api/organization', ...as('admin'), payload: { callMediaRetentionDays: 30 } })).statusCode).toBe(200);
      const d = await detail();
      expect(d.speechComparison.questions[0]).toMatchObject({ usual: { callId: 'later', answer: 'Some of the time' }, usualFromBaseline: false });
      expect(d.speechComparison).toMatchObject({ usualCalls: 9, usualRecordings: 1 });
      expect(JSON.stringify(d)).not.toContain('Hardly ever or never said');
    });

    it('says the earlier calls have passed their retention period when no other call can stand in', async () => {
      const usual = Array.from({ length: 8 }, (_, i) => answered(`u${i}`, day(i * 3), 'Hardly ever or never'));
      const { app, as, detail } = await seededI3([...usual, ...recent()]);
      expect((await app.inject({ method: 'PATCH', url: '/api/organization', ...as('admin'), payload: { callMediaRetentionDays: 30 } })).statusCode).toBe(200);
      expect((await detail()).speechComparison).toMatchObject({
        questions: [],
        usualRecordings: 0,
        message: expect.stringContaining('retention period for the earlier calls has ended'),
      });
    });

    it('says what is missing when the earlier calls have no recorded answer to compare', async () => {
      const { detail } = await seededI3([
        ...Array.from({ length: 8 }, (_, i) => answered(`old${i}`, day(i * 3), null, i % 2 ? { audioUri: undefined } : {})),
        ...recent(),
      ]);
      expect((await detail()).speechComparison).toMatchObject({
        usualCalls: 8,
        usualRecordings: 4,
        questions: [],
        message: expect.stringContaining('no recorded answer'),
      });
    });

    it('still shows the card, with the reason, when the change cannot be found among the loaded calls', async () => {
      const lost = await seededI3([answered('u0', day(0), 'Hardly ever or never')], { callId: 'gone', contributors: [] });
      expect((await lost.detail()).speechComparison).toMatchObject({
        callId: 'gone',
        changes: [],
        questions: [],
        message: expect.stringContaining('older than the calls'),
      });

      const unrecorded = await seededI3([answered('u0', day(0), 'Hardly ever or never')], null);
      expect((await unrecorded.detail()).speechComparison).toMatchObject({
        callId: null,
        questions: [],
        message: expect.stringContaining('does not record which call'),
      });
    });
  });

  it('includes the speech trend oldest first, marking calls left out of the analysis', async () => {
    const { app, as, store } = await seeded();
    await store.addCalls([
      spoken('s1', '2026-09-28T01:00:00.000Z'),
      spoken('s2', '2026-09-29T01:00:00.000Z', true, 900, 'audio'),
      spoken('s3', '2026-09-30T01:00:00.000Z', false),
    ]);
    const d = (await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') })).json();
    expect(d.speechTrend.map((p: { callId: string }) => p.callId)).toEqual(['s1', 's2', 's3']);
    expect(d.speechTrend[0]).toMatchObject({ usable: true, exclusionReasons: [], measuredFrom: 'transcript' });
    expect(d.speechTrend[1].measuredFrom).toBe('audio');
    expect(d.speechTrend[2]).toMatchObject({ usable: false, exclusionReasons: ['temporary_condition'] });
    expect(d.speechBaseline).toBeNull();
  });

  it("returns the senior's usual speech range per measuring method, from older calls than it lists", async () => {
    const { app, as, store } = await seeded();
    await store.updateResident('res-1', (r) => ({ ...r, serviceStartedAt: '2026-06-01T00:00:00.000Z' }));
    const day = (n: number) => new Date(Date.parse('2026-06-01T01:00:00.000Z') + n * 86_400_000).toISOString();
    await store.addCalls([
      ...Array.from({ length: 8 }, (_, i) => spoken(`b${i}`, day(i * 3), true, 800 + (i % 2) * 200)),
      ...Array.from({ length: 70 }, (_, i) => spoken(`l${i}`, day(40 + i), true, 5000, 'audio')),
    ]);
    const d = (await app.inject({ method: 'GET', url: '/api/cases/emergency', ...as('staff') })).json();
    expect(d.calls).toHaveLength(CASE_CALLS);
    expect(d.speechTrend.some((p: { callId: string }) => p.callId.startsWith('b'))).toBe(false);
    expect(d.speechBaseline).toMatchObject({ from: '2026-06-01T00:00:00.000Z', callCount: 8 });
    const latency = d.speechBaseline.ranges.responseLatencyMs;
    expect(latency.audio).toBeUndefined();
    expect(latency.transcript.mean).toBeCloseTo(900);
    expect(latency.transcript.low).toBeLessThan(900);
    expect(latency.transcript.high).toBeGreaterThan(900);
    expect(d.speechBaseline.ranges.lexicalDiversity.audio).toEqual(d.speechBaseline.ranges.lexicalDiversity.transcript);
    expect(d.speechBaseline.ranges.topicCoherence).toBeUndefined();

    const family = await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyPhone') });
    expect(family.statusCode).toBe(200);
    for (const forbidden of ['speech', 'Baseline', 'ranges', 'usable', 'exclusion']) expect(family.body).not.toContain(forbidden);
  });

  it('updates status, urgency and rank with reasons, recording events (QUE-03, PRI-06)', async () => {
    const { app, as, store } = await seeded();
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/cases/watch',
      ...as('staff'),
      payload: { status: 'in_progress', urgency: 'urgent', scoreOffset: 2, reason: 'Daughter says she has not eaten for days' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'in_progress', staffUrgency: 'urgent', staffScoreOffset: 2 });
    const events = await store.listCaseEvents('watch');
    expect(events.map((e) => e.type)).toEqual(['urgency_changed', 'rank_changed', 'status_changed']);
    expect(events[0]).toMatchObject({ actorUid: 'staff-1', autoUrgency: 'watch', from: 'watch', to: 'urgent' });
  });

  it('assigns the case once and shows its assignee in the queue and detail', async () => {
    const { app, as, store } = await seeded();
    const claim = (who: string, id = 'watch') => app.inject({ method: 'POST', url: `/api/cases/${id}/claim`, ...as(who) });
    const users = ['otherStaff', 'admin'];
    const results = await Promise.all(users.map((who) => claim(who)));
    const winner = results.findIndex((r) => r.statusCode === 200);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    const saved = results[winner]!.json();
    expect(saved).toMatchObject({
      status: 'in_progress',
      statusLabel: 'In progress',
      assignment: { name: winner === 0 ? 'Faizal' : 'Priya', claimedAt: NOW.toISOString() },
    });
    expect(results[1 - winner]!.json()).toMatchObject({ error: `${saved.assignment.name} has already taken this case.`, reason: 'case_already_claimed' });
    expect((await claim(users[winner]!)).json()).toEqual(saved);
    expect(await store.listCaseEvents('watch')).toHaveLength(1);
    const legacy = await app.inject({ method: 'PATCH', url: '/api/cases/watch', payload: { status: 'in_progress' }, ...as(users[1 - winner]!) });
    expect(legacy.statusCode).toBe(409);
    expect((await claim('outsider')).statusCode).toBe(404);
    expect((await claim('familyEmail')).statusCode).toBe(403);
    expect((await claim('staff', 'closed')).json()).toMatchObject({ reason: 'case_closed' });

    const queue = (await app.inject({ method: 'GET', url: '/api/queue', ...as('staff') })).json();
    expect(queue.items.find((item: { caseId: string }) => item.caseId === 'watch')).toMatchObject(saved);
    const detail = (await app.inject({ method: 'GET', url: '/api/cases/watch', ...as('staff') })).json();
    expect(detail.case).toMatchObject(saved);
  });

  it('allows staff to take an in-progress case created before assignments existed', async () => {
    const { app, as, store } = await seeded();
    await store.putCase(storedCase({ id: 'legacy', status: 'in_progress' }));
    const res = await app.inject({ method: 'POST', url: '/api/cases/legacy/claim', ...as('otherStaff') });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'in_progress', assignment: { uid: 'staff-2' } });
    expect(await store.listCaseEvents('legacy')).toEqual([expect.objectContaining({ type: 'claimed', actorUid: 'staff-2' })]);
  });

  it.each([
    ['empty update', {}],
    ['urgency without reason', { urgency: 'urgent' }],
    ['rank without reason', { scoreOffset: 3 }],
    ['close without outcome', { status: 'closed' }],
    ['invalid urgency', { urgency: 'critical', reason: 'x' }],
  ])('rejects %s', async (_l, payload) => {
    const { app, as } = await seeded();
    expect((await app.inject({ method: 'PATCH', url: '/api/cases/watch', ...as('staff'), payload })).statusCode).toBe(400);
  });

  it('closes with an outcome and 404s on unknown cases', async () => {
    const { app, as } = await seeded();
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/cases/watch',
      ...as('staff'),
      payload: { status: 'closed', outcome: { anomalyConfirmed: false, note: 'Was fasting for a polyclinic blood test' } },
    });
    expect(res.json()).toMatchObject({ status: 'closed', closedAt: NOW.toISOString(), outcome: { anomalyConfirmed: false } });
    const missing = await app.inject({ method: 'PATCH', url: '/api/cases/nope', ...as('staff'), payload: { status: 'in_progress' } });
    expect(missing.statusCode).toBe(404);
  });
});

describe('seniors nobody reached (QUE-01)', () => {
  /** Senior-local 2026-10-01, which is the day `NOW` falls on in Singapore. */
  const TODAY = '2026-10-01';
  const attempt = (residentId: string, n: number, overrides: Partial<ReturnType<typeof call>> = {}) =>
    call({
      id: `${TODAY}-${n}`,
      residentId,
      localDate: TODAY,
      startedAt: `2026-10-01T0${n}:00:00.000Z`,
      status: 'failed',
      transcript: [],
      summary: undefined,
      ...overrides,
    });

  const unreached = async (url = '/api/queue') => {
    const ctx = setup();
    await ctx.store.createResident(makeResident('res-1'));
    await ctx.store.createResident(makeResident('res-2', { name: 'Mr Tan Boon Huat' }));
    return { ...ctx, get: async () => (await ctx.app.inject({ method: 'GET', url, ...ctx.as('staff') })).json().unreached };
  };

  it('reports a senior whose calls were never placed, with what to do about it', async () => {
    const ctx = await unreached();
    await ctx.store.addCalls([
      attempt('res-1', 1, { failure: { code: 'gateway_unavailable', message: 'not placed', retryable: false } }),
      attempt('res-1', 2, { failure: { code: 'gateway_unavailable', message: 'not placed', retryable: false } }),
    ]);
    const { items, note } = await ctx.get();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      residentId: 'res-1',
      residentName: 'Mdm Lim Siew Lan',
      localDate: TODAY,
      reason: 'service_fault',
      reasonLabel: 'System fault',
      attempts: 2,
      ourFault: true,
      lastReachedAt: null,
    });
    expect(items[0].meaning).toContain('KopiChat');
    expect(items[0].tried).toBe('Called 2 times. No call has connected in 14 days.');
    expect(note).toContain('the fault is ours');
  });

  it('says nothing about a senior who was reached, or whose call has not been tried yet', async () => {
    const ctx = await unreached();
    await ctx.store.addCalls([
      attempt('res-1', 1, { status: 'no_answer' }),
      attempt('res-1', 2, { status: 'completed', conversation: { endedBy: 'agent', at: NOW.toISOString() } }),
      attempt('res-2', 1, { status: 'scheduled' }),
    ]);
    expect(await ctx.get()).toEqual({ items: [], note: null });
  });

  it('keeps a gateway outage apart from a senior who did not pick up, and puts ours first', async () => {
    const ctx = await unreached();
    await ctx.store.addCalls([
      attempt('res-1', 1, { status: 'no_answer' }),
      attempt('res-2', 2, { failure: { code: 'gateway_unavailable', message: 'x', retryable: false } }),
    ]);
    const { items, note } = await ctx.get();
    expect(items.map((i: { residentId: string }) => i.residentId)).toEqual(['res-2', 'res-1']);
    expect(items[1]).toMatchObject({ reason: 'no_answer', ourFault: false, reasonLabel: 'No answer' });
    expect(note).toContain('For 1 of them the fault is ours');
  });

  it('names the date they were last heard from when there is one', async () => {
    const ctx = await unreached();
    await ctx.store.addCalls([
      call({ id: 'older', residentId: 'res-1', localDate: '2026-09-28', startedAt: '2026-09-28T01:00:00.000Z' }),
      attempt('res-1', 1, { failure: { code: 'gateway_unavailable', message: 'x', retryable: false } }),
    ]);
    const items = (await ctx.get()).items;
    expect(items[0]).toMatchObject({ lastReachedAt: '2026-09-28T01:00:00.000Z' });
    expect(items[0].tried).toContain('2026-09-28');
  });

  it('leaves a paused senior out, because nobody is expecting a call', async () => {
    const ctx = await unreached();
    await ctx.store.updateResident('res-1', (r) => ({ ...r, active: false }));
    await ctx.store.addCalls([attempt('res-1', 1, { failure: { code: 'gateway_unavailable', message: 'x', retryable: false } })]);
    expect((await ctx.get()).items).toEqual([]);
  });

  it('tells a budget that ran out apart from a fault, because the answer is a different one', async () => {
    const ctx = await unreached();
    await ctx.store.addCalls([
      attempt('res-1', 1, { failure: { code: 'budget_exhausted', message: 'x', retryable: false } }),
      attempt('res-2', 1, { failure: { code: 'gateway_unavailable', message: 'x', retryable: false } }),
    ]);
    const { items } = await ctx.get();
    expect(items.map((i: { reason: string }) => i.reason).sort()).toEqual(['budget', 'service_fault']);
    const money = items.find((i: { reason: string }) => i.reason === 'budget');
    expect(money).toMatchObject({ reasonLabel: 'AI budget cap', ourFault: true });
    expect(money.meaning).toContain("This month's AI budget is used up");
  });
});

describe('family dashboard (FAM-01..04)', () => {
  async function seeded() {
    const ctx = setup();
    await ctx.store.createResident(makeResident('res-1'));
    await ctx.store.createResident(makeResident('res-other', { family: { name: 'Zed', sms: '+6591111111' } }));
    await ctx.store.addCalls([
      call(),
      call({ id: 'missed', startedAt: '2026-09-30T01:00:00.000Z', status: 'no_answer', durationSec: undefined }),
      call({ id: 'live', startedAt: '2026-10-01T02:59:00.000Z', status: 'in_progress' }),
      call({ id: 'old', startedAt: '2026-09-10T01:00:00.000Z' }),
    ]);
    await ctx.store.putCase(
      storedCase({
        id: 'em',
        rule: 'I1',
        autoUrgency: 'emergency',
        status: 'in_progress',
        notifications: [
          { recipient: 'staff', channel: 'sms', address: '+6561000000', sentAt: '2026-10-01T01:06:00.000Z' },
          {
            recipient: 'family',
            channel: 'voice',
            address: '+6591000002',
            sentAt: '2026-10-01T01:06:02.000Z',
            delivery: { status: 'answered', at: '2026-10-01T01:07:00.000Z' },
          },
          {
            recipient: 'family',
            channel: 'sms',
            address: '+6591000002',
            sentAt: '2026-10-01T01:06:01.000Z',
            delivery: { status: 'undelivered', errorCode: '30007', at: '2026-10-01T01:06:30.000Z' },
          },
          { recipient: 'family', channel: 'email', address: 'alice@example.org', sentAt: '2026-10-01T01:06:01.000Z' },
        ],
      }),
    );
    await ctx.store.putCase(storedCase({ id: 'staff-only', notifications: [{ recipient: 'staff', channel: 'email', address: 's', sentAt: '2026-10-01T01:00:00.000Z' }] }));
    return ctx;
  }

  it('lists only seniors linked to the verified phone or email', async () => {
    const { app, as } = await seeded();
    for (const who of ['familyPhone', 'familyEmail'] as const) {
      const res = await app.inject({ method: 'GET', url: '/api/family/residents', ...as(who) });
      expect(res.json().residents).toEqual([{ id: 'res-1', name: 'Mdm Lim Siew Lan', portrait: null }]);
    }
    expect((await app.inject({ method: 'GET', url: '/api/family/residents', ...as('stranger') })).json().residents).toEqual([]);
  });

  it('shows 2 weeks of calls, the next SGT call, alerts and staff contact without transcripts or analysis', async () => {
    const { app, as } = await seeded();
    const res = await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyPhone') });
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.resident).toEqual({ id: 'res-1', name: 'Mdm Lim Siew Lan', portrait: null });
    // 10:00 Asia/Singapore (UTC+8) on 2026-10-02 is 02:00:00Z
    expect(d.nextCallAt).toBe('2026-10-02T02:00:00.000Z');
    expect(d.calls).toEqual([
      {
        startedAt: '2026-10-01T01:00:00.000Z',
        connected: true,
        notesPending: false,
        durationSec: 240,
        summary: { health: 'A little tired', meals: 'Ate very little yesterday', topics: ['grandson'] },
        headline: 'KopiChat let the care team know about something Mdm Lim Siew Lan said in this call. Care team follow-up: In progress.',
        domains: null,
        tags: [],
      },
      { startedAt: '2026-09-30T01:00:00.000Z', connected: false, notesPending: false, durationSec: null, summary: null, headline: null, domains: null, tags: [] },
    ]);
    expect(d.alerts).toEqual([
      {
        sentAt: '2026-10-01T01:06:01.000Z',
        channels: ['voice', 'sms', 'email'],
        deliveries: [
          { channel: 'voice', status: 'answered', errorCode: null },
          { channel: 'sms', status: 'undelivered', errorCode: '30007' },
          { channel: 'email', status: null, errorCode: null },
        ],
        caseStatus: 'in_progress',
        caseStatusLabel: 'In progress',
      },
    ]);
    expect(res.body).not.toContain('+6591000002');
    expect(res.body).not.toContain('alice@example.org');
    expect(d.staff).toEqual({ name: 'Wei Ling', phone: '+6561000000', email: 'staff@example.org' });
    const body = res.body;
    for (const forbidden of ['transcript', 'audio', 'speech', 'I only had a biscuit', 'Only a biscuit yesterday', 'reason', 'score']) {
      expect(body).not.toContain(forbidden);
    }
  });

  it('returns the same 404 for missing seniors and seniors of other families', async () => {
    const { app, as } = await seeded();
    const other = await app.inject({ method: 'GET', url: '/api/family/residents/res-other/dashboard', ...as('familyPhone') });
    const missing = await app.inject({ method: 'GET', url: '/api/family/residents/nope/dashboard', ...as('familyPhone') });
    expect(other.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(other.body).toBe(missing.body);
  });

  it('distinguishes the senior’s local scheduled time, a missed attempt and a conversation', async () => {
    const { app, as, store } = setup();
    await store.createResident(makeResident('res-1', { timeZone: 'America/Los_Angeles', callTime: '21:00' }));
    const get = async () => (await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyPhone') })).json();
    expect(await get()).toMatchObject({
      timeZone: 'America/Los_Angeles',
      nextCallAt: '2026-10-01T04:00:00.000Z',
      today: { status: 'before_call', at: null },
    });
    await store.updateResident('res-1', (r) => ({ ...r, callTime: '19:00' }));
    expect((await get()).today).toEqual({ status: 'waiting', at: null });
    const at = '2026-10-01T02:00:00.000Z';
    await store.addCalls([call({ id: 'attempt', startedAt: at, status: 'scheduled' })]);
    expect((await get()).today).toEqual({ status: 'waiting', at: null });
    await store.updateCall('res-1', 'attempt', (c) => ({ ...c, status: 'no_answer' }));
    expect((await get()).today).toEqual({ status: 'missed', at });
    await store.updateCall('res-1', 'attempt', (c) => ({ ...c, status: 'failed' }));
    expect((await get()).today).toEqual({ status: 'interrupted', at });
    await store.updateCall('res-1', 'attempt', (c) => ({ ...c, status: 'in_progress' }));
    expect((await get()).today).toEqual({ status: 'calling', at });
    await store.updateCall('res-1', 'attempt', (c) => ({ ...c, status: 'completed', conversation: { endedBy: 'silent_after_greeting', at } }));
    expect((await get()).today).toEqual({ status: 'no_reply', at });
    await store.updateCall('res-1', 'attempt', (c) => ({ ...c, conversation: { endedBy: 'stopped_responding', at } }));
    const result = await get();
    expect(result.today).toEqual({ status: 'talked', at });
    expect(result.glance.days.at(-1)).toMatchObject({ date: '2026-09-30', domains: expect.any(Object) });
  });

  it('counts a call staff asked for only once it reached the senior', async () => {
    const { app, as, store } = setup();
    await store.createResident(makeResident('res-1', { timeZone: 'America/Los_Angeles', callTime: '21:00' }));
    const get = async () => (await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyPhone') })).json();
    const at = '2026-10-01T02:00:00.000Z';
    await store.addCalls([call({ id: 'staff-1', startedAt: at, status: 'failed', trigger: 'staff' })]);
    expect((await get()).today).toEqual({ status: 'before_call', at: null });
    await store.updateCall('res-1', 'staff-1', (c) => ({ ...c, status: 'no_answer' }));
    expect((await get()).today).toEqual({ status: 'before_call', at: null });
    await store.updateCall('res-1', 'staff-1', (c) => ({ ...c, status: 'completed', conversation: { endedBy: 'resident', at } }));
    expect((await get()).today).toEqual({ status: 'talked', at });
  });

  it('shows no next call for paused seniors', async () => {
    const { app, as, store } = await seeded();
    await store.updateResident('res-1', (r) => ({ ...r, active: false }));
    const d = (await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyEmail') })).json();
    expect(d.nextCallAt).toBeNull();
    expect(d.alerts[0].caseStatusLabel).toBe('In progress');
  });

  it('registers push tokens for emergency alerts', async () => {
    const { app, as, store } = await seeded();
    const res = await app.inject({ method: 'POST', url: '/api/family/push-tokens', ...as('familyPhone'), payload: { token: 'fcm-token-abcdef' } });
    expect(res.statusCode).toBe(204);
    expect((await store.getResident('res-1'))?.family?.pushTokens).toEqual(['fcm-token-abcdef']);
    expect((await store.getResident('res-other'))?.family?.pushTokens).toEqual([]);
    const bad = await app.inject({ method: 'POST', url: '/api/family/push-tokens', ...as('familyPhone'), payload: { token: 'x' } });
    expect(bad.statusCode).toBe(400);
  });
});

describe('who is responsible for a senior, and which family can see them (FAM-01)', () => {
  async function seeded() {
    const ctx = setup();
    await ctx.store.createResident(makeResident('res-1'));
    const inject = (
      who: 'staff' | 'otherStaff' | 'admin' | 'relative' | 'unverifiedRelative' | 'familyPhone',
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      url: string,
      payload?: object,
    ) => ctx.app.inject({ method, url, ...ctx.as(who), ...(payload ? { payload } : {}) });
    const grant = (email: string, who: 'staff' | 'otherStaff' = 'staff') => inject(who, 'POST', '/api/residents/res-1/family-access', { email });
    return { ...ctx, inject, grant };
  }

  it('makes whoever registers a senior responsible for them', async () => {
    const { app, as } = setup();
    const res = await app.inject({ method: 'POST', url: '/api/residents', ...as('otherStaff'), payload: residentInput() });
    expect(res.json()).toMatchObject({ owner: { uid: 'staff-2', email: 'faizal@example.org', name: 'Faizal', since: NOW.toISOString() }, familyAccess: [] });
  });

  it('lets only the responsible staff member change a senior, while everyone can still read them', async () => {
    const { inject, store } = await seeded();
    expect((await inject('otherStaff', 'GET', '/api/residents/res-1')).statusCode).toBe(200);
    const refused = await inject('otherStaff', 'PATCH', '/api/residents/res-1', { active: false });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().reason).toBe('not_owner');
    expect((await store.getResident('res-1'))?.active).toBe(true);
  });

  it('lets an admin change the details of a senior someone else is responsible for, and logs it', async () => {
    const { inject, store } = await seeded();
    const saved = await inject('admin', 'PATCH', '/api/residents/res-1', { preferredName: 'Auntie Lan', family: null });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ preferredName: 'Auntie Lan', owner: { uid: 'staff-1' } });
    expect(saved.json().family).toBeUndefined();
    const [entry] = await store.listAudit('org-1', { limit: 1 });
    expect(entry).toMatchObject({ action: 'resident.updated', actor: { uid: 'staff-3' }, detail: { fields: 'family,preferredName', asAdmin: true, owner: 'staff-1' } });

    await store.updateResident('res-1', (r) => ({ ...r, owner: undefined }));
    expect((await inject('admin', 'PATCH', '/api/residents/res-1', { callTime: '09:30' })).json().callTime).toBe('09:30');
    expect((await store.listAudit('org-1', { limit: 1 }))[0]?.detail).toMatchObject({ asAdmin: true, owner: null });

    expect((await inject('admin', 'POST', '/api/residents/res-1/family-access', { email: 'bob@example.org' })).statusCode).toBe(403);
  });

  it('does not mark the responsible staff member’s own changes as an admin’s', async () => {
    const { inject, store } = await seeded();
    expect((await inject('staff', 'PATCH', '/api/residents/res-1', { callTime: '11:00' })).statusCode).toBe(200);
    const [entry] = await store.listAudit('org-1', { limit: 1 });
    expect(entry?.detail).toEqual({ fields: 'callTime' });
  });

  it('takes on unassigned seniors, refuses someone else’s, and hands over', async () => {
    const { inject, store } = await seeded();
    await store.updateResident('res-1', (r) => ({ ...r, owner: undefined }));

    const unassigned = await inject('otherStaff', 'PATCH', '/api/residents/res-1', { active: false });
    expect(unassigned.statusCode).toBe(403);
    expect(unassigned.json().reason).toBe('unassigned');

    const taken = await inject('otherStaff', 'POST', '/api/residents/res-1/owner');
    expect(taken.statusCode).toBe(200);
    expect(taken.json().owner).toMatchObject({ uid: 'staff-2', name: 'Faizal' });
    expect((await inject('otherStaff', 'POST', '/api/residents/res-1/owner')).statusCode).toBe(200);

    const conflict = await inject('staff', 'POST', '/api/residents/res-1/owner');
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ reason: 'owned_by_other' });
    expect(conflict.json().error).toContain('Faizal');
    expect((await inject('staff', 'DELETE', '/api/residents/res-1/owner')).statusCode).toBe(403);

    const released = await inject('otherStaff', 'DELETE', '/api/residents/res-1/owner');
    expect(released.statusCode).toBe(200);
    expect(released.json().owner).toBeUndefined();
    expect((await inject('staff', 'POST', '/api/residents/res-1/owner')).json().owner.uid).toBe('staff-1');
  });

  it('gives a family account access by its verified email, and takes it away again', async () => {
    const { inject, grant } = await seeded();
    expect((await inject('relative', 'GET', '/api/family/residents')).json().residents).toEqual([]);

    const added = await grant('  Bob@Example.ORG ');
    expect(added.statusCode).toBe(201);
    expect(added.json()).toEqual({ outcome: 'added', familyAccess: [{ email: 'bob@example.org', addedAt: NOW.toISOString(), addedBy: 'staff-1' }] });
    expect((await grant('bob@example.org')).json().outcome).toBe('already_has_access');

    expect((await inject('relative', 'GET', '/api/family/residents')).json().residents).toEqual([{ id: 'res-1', name: 'Mdm Lim Siew Lan', portrait: null }]);
    expect((await inject('relative', 'GET', '/api/family/residents/res-1/dashboard')).statusCode).toBe(200);
    expect((await inject('unverifiedRelative', 'GET', '/api/family/residents')).statusCode).toBe(403);

    const removed = await inject('staff', 'DELETE', `/api/residents/res-1/family-access/${encodeURIComponent('BOB@example.org')}`);
    expect(removed.statusCode).toBe(200);
    expect(removed.json().familyAccess).toEqual([]);
    expect((await inject('relative', 'GET', '/api/family/residents')).json().residents).toEqual([]);
    const gone = await inject('relative', 'GET', '/api/family/residents/res-1/dashboard');
    const missing = await inject('relative', 'GET', '/api/family/residents/nope/dashboard');
    expect(gone.statusCode).toBe(404);
    expect(gone.body).toBe(missing.body);
    expect((await inject('staff', 'DELETE', '/api/residents/res-1/family-access/bob%40example.org')).statusCode).toBe(404);
  });

  it('keeps family access in the hands of the responsible staff member', async () => {
    const { inject, grant, store } = await seeded();
    const refused = await grant('bob@example.org', 'otherStaff');
    expect(refused.statusCode).toBe(403);
    expect((await store.getResident('res-1'))?.familyLookup).not.toContain('bob@example.org');
    await grant('bob@example.org');
    expect((await inject('otherStaff', 'DELETE', '/api/residents/res-1/family-access/bob%40example.org')).statusCode).toBe(403);
    expect((await inject('relative', 'POST', '/api/residents/res-1/family-access', { email: 'eve@example.org' })).statusCode).toBe(403);
    expect((await inject('staff', 'POST', '/api/residents/nope/family-access', { email: 'eve@example.org' })).statusCode).toBe(404);
  });

  it('refuses bad addresses, the family contact, and more than five accounts', async () => {
    const { inject, grant } = await seeded();
    expect((await grant('not-an-email')).statusCode).toBe(400);
    expect((await inject('staff', 'POST', '/api/residents/res-1/family-access', { email: 'a@example.org', role: 'staff' })).statusCode).toBe(400);

    const contact = await grant('Alice@example.org');
    expect(contact.statusCode).toBe(409);
    expect(contact.json().reason).toBe('family_contact');
    expect((await inject('staff', 'DELETE', '/api/residents/res-1/family-access/alice%40example.org')).json().reason).toBe('family_contact');

    for (const n of [1, 2, 3, 4, 5]) expect((await grant(`r${n}@example.org`)).statusCode).toBe(201);
    const full = await grant('r6@example.org');
    expect(full.statusCode).toBe(409);
    expect(full.json().reason).toBe('access_full');
  });

  it('keeps access granted when the senior is edited, and never shows one relative another’s address', async () => {
    const { inject, grant } = await seeded();
    await grant('bob@example.org');
    const patched = await inject('staff', 'PATCH', '/api/residents/res-1', { family: { name: 'Carol', email: 'carol@example.org' } });
    expect(patched.json().familyLookup).toEqual(['carol@example.org', 'bob@example.org']);

    const dashboard = await inject('relative', 'GET', '/api/family/residents/res-1/dashboard');
    expect(dashboard.body).not.toContain('carol@example.org');
    expect(dashboard.body).not.toContain('bob@example.org');
  });

  it('sends alerts only to the family contact, not to relatives who may only view', async () => {
    const { inject, grant, store } = await seeded();
    await grant('bob@example.org');
    expect((await inject('relative', 'GET', '/api/family/residents/res-1/dashboard')).json().receivesAlerts).toBe(false);
    expect((await inject('familyPhone', 'GET', '/api/family/residents/res-1/dashboard')).json().receivesAlerts).toBe(true);

    const res = await inject('relative', 'POST', '/api/family/push-tokens', { token: 'fcm-token-relative' });
    expect(res.statusCode).toBe(204);
    expect((await store.getResident('res-1'))?.family?.pushTokens).toEqual([]);
  });

  it('allows DELETE from the browser', async () => {
    const app = createApiServer({ store: new MemoryStore(), verifier: new FakeVerifier(), corsOrigins: ['http://localhost:5173'] });
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/residents/res-1/owner',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'DELETE' },
    });
    expect(preflight.headers['access-control-allow-methods']).toContain('DELETE');
  });
});

describe('family glance: wellbeing tags at a glance (FAM-02, FAM-03)', () => {
  const at = (date: string, time = '01:00') => `${date}T${time}:00.000Z`;
  const tagged = (id: string, date: string, ids: Parameters<typeof said>, extra: Parameters<typeof call>[0] = {}) =>
    call({ id, startedAt: at(date), localDate: date, wellbeing: wellbeing(said(...ids)), ...extra });

  async function seeded(overrides: Partial<ReturnType<typeof makeResident>> = {}) {
    const ctx = setup();
    await ctx.store.createResident({ ...makeResident('res-1'), ...overrides });
    const today = wellbeing(
      [
        ...said('food.ate_little', 'activity.stayed_in', 'body.feeling_well', 'practical.money_worry'),
        { id: 'mood.lonely', turn: 1, basis: 'inferred', confidence: 0.8 },
        { id: 'speech.slower', turn: 1, basis: 'inferred', confidence: 0.9 },
      ],
      'Auntie Siew Lan was in good spirits but has not eaten much today.',
    );
    await ctx.store.addCalls([
      call({ id: 'today', startedAt: at('2026-10-01'), localDate: '2026-10-01', wellbeing: today }),
      tagged('afternoon', '2026-09-30', ['food.ate_well'], { startedAt: at('2026-09-30', '05:00') }),
      tagged('morning', '2026-09-30', ['food.ate_little', 'activity.gardening']),
      call({ id: 'missed', startedAt: at('2026-09-29'), localDate: '2026-09-29', status: 'no_answer', wellbeing: wellbeing(said('food.cooked')) }),
      call({ id: 'before-tags', startedAt: at('2026-09-28'), localDate: '2026-09-28' }),
      ...['27', '26', '25', '24', '23', '22', '21', '20'].map((d) => tagged(`sep-${d}`, `2026-09-${d}`, ['activity.gardening', 'food.ate_well'])),
    ]);
    return ctx;
  }

  const dashboard = async () => {
    const { app, as } = await seeded();
    const res = await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyPhone') });
    expect(res.statusCode).toBe(200);
    return { body: res.body, d: res.json() };
  };

  it("shows the latest call's headline and six life domains, mood as a state only", async () => {
    const { d } = await dashboard();
    expect(d.glance.shareMood).toBe(true);
    expect(d.glance.latest).toEqual({
      startedAt: at('2026-10-01'),
      headline: 'Auntie Siew Lan was in good spirits but has not eaten much today.',
      domains: { body: 'good', food: 'concern', sleep: 'unmentioned', mood: 'concern', social: 'unmentioned', activity: 'concern' },
    });
    expect(d.calls[0]).toMatchObject({
      headline: 'Auntie Siew Lan was in good spirits but has not eaten much today.',
      domains: d.glance.latest.domains,
      tags: [
        { id: 'food.ate_little', label: 'Ate little', domain: 'food', polarity: 'concern' },
        { id: 'activity.stayed_in', label: 'Stayed in all day', domain: 'activity', polarity: 'concern' },
        { id: 'body.feeling_well', label: 'Feeling well', domain: 'body', polarity: 'positive' },
      ],
    });
  });

  it.each([undefined, { shareMood: false, recordedAt: NOW.toISOString(), recordedBy: 'staff-1' }])(
    'withholds mood and generated free text without sharing approval: %j',
    async (consent) => {
      const { app, as } = await seeded({ consent });
      const res = await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyPhone') });
      expect(res.statusCode).toBe(200);
      const d = res.json();
      expect(d.glance.shareMood).toBe(false);
      expect(d.glance.latest).toMatchObject({ headline: null, domains: { mood: 'unmentioned', food: 'concern', body: 'good' } });
      expect(d.glance.days.every((day: { domains: { mood: string } | null }) => !day.domains || day.domains.mood === 'unmentioned')).toBe(true);
      expect(
        d.calls.every(
          (c: { summary: unknown; headline: unknown; domains: { mood: string } | null }) =>
            c.summary === null && c.headline === null && (!c.domains || c.domains.mood === 'unmentioned'),
        ),
      ).toBe(true);
      expect(res.body).not.toContain('good spirits');
      expect(d.calls[0].tags.map((t: { id: string }) => t.id)).toContain('food.ate_little');
      expect(d.staff.name).toBe('Wei Ling');
    },
  );

  it('builds 14 senior-local days, merging calls on one day and marking days without a connected call', async () => {
    const { d } = await dashboard();
    const days = d.glance.days as { date: string; tagged: boolean; domains: Record<string, string> | null }[];
    expect(days).toHaveLength(14);
    expect(days[0]!.date).toBe('2026-09-18');
    expect(days.at(-1)!.date).toBe('2026-10-01');
    const day = (date: string) => days.find((x) => x.date === date)!;
    expect(day('2026-09-30')).toEqual({
      date: '2026-09-30',
      tagged: true,
      domains: { body: 'unmentioned', food: 'mixed', sleep: 'unmentioned', mood: 'unmentioned', social: 'unmentioned', activity: 'good' },
    });
    expect(day('2026-09-29')).toEqual({ date: '2026-09-29', tagged: false, domains: null });
    expect(day('2026-09-19').domains).toBeNull();
    expect(day('2026-09-28')).toEqual({
      date: '2026-09-28',
      tagged: false,
      domains: { body: 'unmentioned', food: 'unmentioned', sleep: 'unmentioned', mood: 'unmentioned', social: 'unmentioned', activity: 'unmentioned' },
    });
    expect(d.calls.find((c: { startedAt: string }) => c.startedAt === at('2026-09-28'))).toMatchObject({ domains: null, tags: [], headline: null });
  });

  it('counts family tags in the last 7 tagged calls against the 7 before', async () => {
    const { d } = await dashboard();
    expect(d.glance.trends.map((t: { id: string }) => t.id)).toEqual([
      'food.ate_well',
      'activity.gardening',
      'food.ate_little',
      'activity.stayed_in',
      'body.feeling_well',
    ]);
    expect(d.glance.trends[0]).toEqual({
      id: 'food.ate_well',
      label: 'Ate well',
      domain: 'food',
      polarity: 'positive',
      last: 5,
      previous: 4,
      lastCalls: 7,
      previousCalls: 4,
      direction: 'less',
    });
    expect(d.glance.trends[2]).toMatchObject({ id: 'food.ate_little', last: 2, previous: 0, direction: 'more' });
  });

  it('never shows family the turns, basis, confidence, quotes, speech or consent-only tags', async () => {
    const { body } = await dashboard();
    for (const forbidden of ['turn', 'basis', 'confidence', 'inferred', 'quote', 'I only had a biscuit', 'speech', 'Slower', 'mood.', 'Lonely', 'practical', 'Scam', 'audience']) {
      expect(body).not.toContain(forbidden);
    }
  });

  it("replaces the model's sentence on an emergency call with what the care team did", async () => {
    const ctx = await seeded({ consent: undefined });
    const i1 = detection({ rule: 'I1', urgency: 'emergency', evidence: [{ callId: 'today', quote: 'My chest hurts', startMs: 0, endMs: 1 }] });
    await ctx.store.putCase(storedCase({ id: 'i1', rule: 'I1', autoUrgency: 'emergency', status: 'in_progress', detections: [i1] }));
    const res = (await ctx.app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...ctx.as('familyPhone') })).json();
    const sentence = 'KopiChat let the care team know about something Mdm Lim Siew Lan said in this call. Care team follow-up: In progress.';
    expect(res.glance.latest.headline).toBe(sentence);
    expect(res.calls[0].headline).toBe(sentence);
    expect(res.calls.slice(1).every((c: { headline: string | null }) => !c.headline?.includes('care team'))).toBe(true);
  });

  it('has no latest call or trends before the first connected call', async () => {
    const { app, as, store } = setup();
    await store.createResident(makeResident('res-1'));
    await store.addCalls([call({ id: 'missed', status: 'no_answer' })]);
    const d = (await app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...as('familyPhone') })).json();
    expect(d.glance.latest).toBeNull();
    expect(d.glance.trends).toEqual([]);
    expect(d.glance.days.every((x: { domains: unknown }) => x.domains === null)).toBe(true);
  });
});

it('names a no-response I1 case as an observation of silence', async () => {
  const { app, as, store } = setup();
  await store.createResident(makeResident('res-1'));
  await store.putCase(
    storedCase({
      rule: 'I1',
      autoUrgency: 'emergency',
      detections: [detection({ rule: 'I1', urgency: 'emergency', noResponse: 'silent_after_greeting', evidence: [] })],
    }),
  );
  const detail = (await app.inject({ method: 'GET', url: '/api/cases/case-1', ...as('staff') })).json();
  expect(detail.case.ruleName).toBe('No response after repeated checks');
  expect(detail.case.reason).toContain('never spoke');
  expect(detail.case.reason).not.toContain('Reported acute symptoms');
});
