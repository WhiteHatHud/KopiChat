import {
  acquireVoiceProbePermit,
  computeCallHoldMicros,
  currentBudgetMonth,
  estimateVoiceCallMicros,
  loadBudgetSettings,
  logVoiceFailure,
  resetVoiceBreaker,
  totalCommittedMicros,
  USD,
} from '@kopichat/core';
import { MemoryStore, NotFoundError } from '@kopichat/store';
import { describe, expect, it, vi } from 'vitest';
import { initiateEmergencyBridge } from '../src/bridge.js';
import {
  buildCallBudgetHoldId,
  buildDailyCallId,
  DIAL_LEASE_MS,
  enqueueDueCheckIns,
  executeOutboundCall,
  PLACEMENT_RETRIES,
  processCallStatusWebhook,
  validateDialTaskPayload,
} from '../src/calls.js';
import { BASE_URL, makeDeps, NOW, resident, retryable, unverified } from './fixtures.js';

const INPUT = { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 };

const withdraw = { at: NOW.toISOString(), by: 'staff-1', revision: 1 };

describe('withdrawn call approval', () => {
  it('rejects queued daily and retry tasks even after a new approval', async () => {
    const { deps, store, queue, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    await enqueueDueCheckIns(deps);
    const queued = validateDialTaskPayload(queue.tasks[0]!.body, 3)!;
    await store.updateResident('res-1', (r) => ({ ...r, callConsent: { ...r.callConsent!, accepted: false, lastWithdrawal: withdraw } }));
    expect((await enqueueDueCheckIns(deps)).alreadyQueued).toBe(0);
    expect(await executeOutboundCall(deps, queued, 0)).toEqual({ outcome: 'skipped', reason: 'consent_required' });
    await store.updateResident('res-1', (r) => ({ ...r, callConsent: { ...r.callConsent!, accepted: true } }));
    expect(await executeOutboundCall(deps, { ...queued, attempt: 1 }, 0)).toEqual({ outcome: 'skipped', reason: 'consent_required' });
    expect(telephony.calls).toHaveLength(0);
    expect((await executeOutboundCall(deps, { ...queued, consentRevision: 1 }, 0)).outcome).toBe('placed');
    expect((await store.getCall('res-1', '2026-10-02-0'))?.consentRevision).toBe(1);
  });

  it('checks consent again after reserving spend and stops before Twilio', async () => {
    const { deps, store, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    const mutateSpend = store.mutateSpendLedger.bind(store);
    vi.spyOn(store, 'mutateSpendLedger').mockImplementationOnce(async (...args) => {
      const reserved = await mutateSpend(...args);
      await store.updateResident('res-1', (r) => ({ ...r, callConsent: { ...r.callConsent!, accepted: false, lastWithdrawal: withdraw } }));
      return reserved;
    });
    expect(await executeOutboundCall(deps, INPUT, 0)).toEqual({ outcome: 'skipped', reason: 'consent_required' });
    expect(telephony.calls).toHaveLength(0);
    expect(await store.getCall('res-1', '2026-10-02-0')).toMatchObject({ status: 'failed', failure: { retryable: false, code: 'consent_required' } });
    expect((await store.getResident('res-1'))?.callSlot).toBeUndefined();
    expect(totalCommittedMicros((await store.getSpendLedger(currentBudgetMonth(NOW)))!)).toBe(0);
  });

  it('does not create another retry when Twilio reports a failed call after withdrawal', async () => {
    const { deps, store, queue } = makeDeps();
    await store.createResident(resident('res-1'));
    const result = await executeOutboundCall(deps, INPUT, 0);
    if (result.outcome !== 'placed') throw new Error('expected a placed call');
    await store.updateResident('res-1', (r) => ({ ...r, callConsent: { ...r.callConsent!, accepted: false, lastWithdrawal: withdraw } }));
    const status = await processCallStatusWebhook(deps, { residentId: 'res-1', callId: '2026-10-02-0' }, {
      CallStatus: 'failed',
      CallSid: result.providerCallId,
    });
    expect(status).toEqual({ status: 'failed', retryScheduled: false });
    expect(queue.tasks).toHaveLength(0);
  });
});

describe('enqueueDueCheckIns', () => {
  it('does not queue synthetic demo patients even in a verified company', async () => {
    const { deps, store, queue } = makeDeps();
    await store.createResident(resident('demo-patient', { synthetic: true }));
    expect(await enqueueDueCheckIns(deps)).toMatchObject({ checked: 1, enqueued: 0, errors: [] });
    expect(queue.tasks).toHaveLength(0);
  });

  it('enqueues residents whose call time is due, with deterministic task names', async () => {
    const { deps, store, queue } = makeDeps();
    await store.createResident(resident('res-1'));
    await store.createResident(resident('res-2', { callTime: '15:00' }));
    await store.createResident(resident('res-3', { active: false }));
    const r = await enqueueDueCheckIns(deps);
    expect(r).toEqual({ checked: 2, enqueued: 1, alreadyQueued: 0, errors: [] });
    expect(queue.tasks).toEqual([
      { name: 'call-res-1-2026-10-02-0', path: '/tasks/place-call', body: { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 } },
    ]);
  });

  it('is idempotent across overlapping scheduler runs', async () => {
    const { deps, store, queue, clock } = makeDeps();
    await store.createResident(resident('res-1'));
    await enqueueDueCheckIns(deps);
    clock.now = new Date(NOW.getTime() + 60_000);
    expect(await enqueueDueCheckIns(deps)).toMatchObject({ enqueued: 0, alreadyQueued: 1 });
    expect(queue.tasks).toHaveLength(1);
  });

  it('catches up on calls missed within the lookback window', async () => {
    const { deps, store, queue } = makeDeps();
    await store.createResident(resident('res-1', { callTime: '09:55' }));
    await store.createResident(resident('res-2', { callTime: '09:45' }));
    await enqueueDueCheckIns(deps);
    expect(queue.tasks.map((t) => t.name)).toEqual(['call-res-1-2026-10-02-0']);
  });

  it('uses the resident-local date in Asia/Singapore', async () => {
    const { deps, store, queue } = makeDeps({ now: () => new Date('2026-10-01T16:00:30.000Z') }); // 00:00:30 SGT Oct 2
    await store.createResident(resident('res-1', { callTime: '00:00' }));
    await store.createResident(resident('res-2', { callTime: '18:00', timeZone: 'Europe/London' })); // 17:00 BST: not due
    await enqueueDueCheckIns(deps);
    expect(queue.tasks.map((t) => t.name)).toEqual(['call-res-1-2026-10-02-0']);
  });

  it('reports per-resident errors without stopping the others', async () => {
    const { deps, store, queue } = makeDeps();
    await store.createResident(resident('res-1'));
    await store.createResident(resident('res-2'));
    await store.createResident(resident('res-3', { timeZone: 'Not/AZone' }));
    queue.failFor.add('res-2');
    const r = await enqueueDueCheckIns(deps);
    expect(r.enqueued).toBe(1);
    expect(r.errors.map((e) => e.residentId).sort()).toEqual(['res-2', 'res-3']);
  });

  it('handles more residents than the concurrency limit', async () => {
    const { deps, store } = makeDeps();
    for (let i = 0; i < 60; i++) await store.createResident(resident(`res-${i}`));
    expect((await enqueueDueCheckIns(deps)).enqueued).toBe(60);
  });
});

describe('validateDialTaskPayload', () => {
  it('accepts valid input and rejects anything else', () => {
    expect(validateDialTaskPayload(INPUT, 3)).toEqual(INPUT);
    for (const bad of [
      null,
      'x',
      { ...INPUT, residentId: '../etc' },
      { ...INPUT, residentId: 5 },
      { ...INPUT, localDate: '2026/10/02' },
      { ...INPUT, attempt: 3 },
      { ...INPUT, attempt: -1 },
      { ...INPUT, attempt: 1.5 },
    ]) {
      expect(validateDialTaskPayload(bad, 3)).toBeNull();
    }
  });
});

describe('the monthly AI budget', () => {
  const month = currentBudgetMonth(NOW);
  const committed = async (store: MemoryStore) => totalCommittedMicros((await store.getSpendLedger(month))!);

  it('holds the call cost against the month before the phone rings', async () => {
    const { deps, store } = makeDeps();
    await store.createResident(resident('res-1'));
    await executeOutboundCall(deps, INPUT, 0);
    const ledger = (await store.getSpendLedger(month))!;
    expect(ledger.leases.map((l) => l.id)).toEqual([buildCallBudgetHoldId('res-1', '2026-10-02-0')]);
    // Reserved, not spent: the call is still happening.
    expect(ledger.spentMicros).toBe(0);
    expect(ledger.leases[0]!.micros).toBeGreaterThan(0);
  });

  it('does not place the call when the month cannot afford it', async () => {
    const { deps, store, telephony } = makeDeps({ monthlyCapUsd: 0 });
    await store.createResident(resident('res-1'));
    expect(await executeOutboundCall(deps, INPUT, 0)).toEqual({ outcome: 'skipped', reason: 'budget_exhausted' });
    expect(telephony.calls).toHaveLength(0);
    // Recorded against the attempt, so it reads as a reason rather than a call that vanished.
    const call = (await store.getCall('res-1', buildDailyCallId('2026-10-02', 0)))!;
    expect(call).toMatchObject({ status: 'failed', failure: { code: 'budget_exhausted', retryable: false } });
  });

  it('settles the reservation with the seconds Twilio reports', async () => {
    const { deps, store } = makeDeps();
    await store.createResident(resident('res-1'));
    const placed = await executeOutboundCall(deps, INPUT, 0);
    const sid = placed.outcome === 'placed' ? placed.providerCallId : '';
    const ids = { residentId: 'res-1', callId: buildDailyCallId('2026-10-02', 0) };
    await processCallStatusWebhook(deps, ids, { CallStatus: 'completed', CallSid: sid, CallDuration: '120' });
    const ledger = (await store.getSpendLedger(month))!;
    expect(ledger.leases).toHaveLength(0);
    expect(ledger.spentMicros).toBe(estimateVoiceCallMicros(120, deps.config.spend.prices));
  });

  it('charges nothing for a call nobody answered, and ignores a repeated callback', async () => {
    const { deps, store } = makeDeps();
    await store.createResident(resident('res-1'));
    const placed = await executeOutboundCall(deps, INPUT, 0);
    const sid = placed.outcome === 'placed' ? placed.providerCallId : '';
    const ids = { residentId: 'res-1', callId: buildDailyCallId('2026-10-02', 0) };
    await processCallStatusWebhook(deps, ids, { CallStatus: 'no-answer', CallSid: sid });
    await processCallStatusWebhook(deps, ids, { CallStatus: 'no-answer', CallSid: sid });
    expect(await committed(store)).toBe(0);
  });

  it('releases the reservation when the provider would not take the call', async () => {
    const { deps, store, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    telephony.failWith(retryable());
    expect(await executeOutboundCall(deps, INPUT, 0)).toMatchObject({ outcome: 'retry_later' });
    // No call happened, so the next attempt should find the budget where it was.
    expect(await committed(store)).toBe(0);
  });

  it('lets several calls run at once without any of them crossing the line', async () => {
    // A cap with room for two of the four, derived from the reservation rather than written down,
    // so that changing a price cannot quietly turn this into a test of nothing being placed.
    const room = 2 * computeCallHoldMicros(480, loadBudgetSettings({}).prices);
    const { deps, store } = makeDeps({ monthlyCapUsd: room / USD / 0.9 });
    for (const id of ['res-1', 'res-2', 'res-3', 'res-4']) await store.createResident(resident(id));
    const results = await Promise.all(
      ['res-1', 'res-2', 'res-3', 'res-4'].map((residentId) => executeOutboundCall(deps, { ...INPUT, residentId }, 0)),
    );
    const placed = results.filter((r) => r.outcome === 'placed').length;
    expect(placed).toBeGreaterThan(0);
    expect(results.filter((r) => r.outcome === 'skipped')).not.toHaveLength(0);
    expect(await committed(store)).toBeLessThanOrEqual(Math.floor(deps.config.spend.policy.capMicros * 0.9));
  });
});

/** The production fault this exists for: Vertex AI refusing the project, with Twilio working fine. */
const SPEND_CAP = 'closed: 1008 Spend cap breached for project: projects/871712096742 for service: aiplatform.googleapis.com';

describe('a Voice Gateway that is known to be broken', () => {
  const broken = async (reason = SPEND_CAP) => {
    const ctx = makeDeps();
    await ctx.store.createResident(resident('res-1'));
    await ctx.store.mutateGatewayBreaker((b) => logVoiceFailure(b, reason, NOW));
    return ctx;
  };

  it('does not make the phone ring', async () => {
    const { deps, telephony } = await broken();
    expect(await executeOutboundCall(deps, INPUT, 0)).toEqual({ outcome: 'skipped', reason: 'gateway_unavailable' });
    expect(telephony.calls).toHaveLength(0);
  });

  it('records why the call did not happen, the way the budget does', async () => {
    const { deps, store } = await broken();
    await executeOutboundCall(deps, INPUT, 0);
    const call = (await store.getCall('res-1', buildDailyCallId('2026-10-02', 0)))!;
    expect(call).toMatchObject({ status: 'failed', failure: { code: 'gateway_unavailable', retryable: false } });
    expect(call.endedAt).toBeDefined();
  });

  it('is decided before the budget, so no money is reserved for a call that will not happen', async () => {
    const { deps, store } = await broken();
    await executeOutboundCall(deps, INPUT, 0);
    expect(await store.getSpendLedger(currentBudgetMonth(NOW))).toBeNull();
  });

  it('still rings for a transient fault, because one dropped socket is ordinary', async () => {
    const { deps, telephony } = await broken('closed: 1006');
    expect(await executeOutboundCall(deps, INPUT, 0)).toMatchObject({ outcome: 'placed' });
    expect(telephony.calls).toHaveLength(1);
  });

  it('does not ring the rest of the day\u2019s residents either', async () => {
    const { deps, store, telephony } = await broken();
    for (const id of ['res-2', 'res-3', 'res-4']) await store.createResident(resident(id));
    const results = await Promise.all(
      ['res-1', 'res-2', 'res-3', 'res-4'].map((residentId) => executeOutboundCall(deps, { ...INPUT, residentId }, 0)),
    );
    expect(results.every((r) => r.outcome === 'skipped')).toBe(true);
    expect(telephony.calls).toHaveLength(0);
  });

  it('keeps every phone silent while the voice gateway is testing the fault itself', async () => {
    const { deps, store, telephony, clock } = await broken();
    for (const id of ['res-2', 'res-3']) await store.createResident(resident(id));
    for (let n = 1; n <= 20; n++) {
      clock.now = new Date(NOW.getTime() + n * deps.config.gateway.cooldownMs);
      await store.mutateGatewayBreaker((b) => logVoiceFailure(acquireVoiceProbePermit(b, clock.now, deps.config.gateway)!, SPEND_CAP, clock.now));
      const results = await Promise.all(
        ['res-1', 'res-2', 'res-3'].map((residentId) => executeOutboundCall(deps, { ...INPUT, residentId }, 0)),
      );
      expect(results.every((r) => r.outcome === 'skipped')).toBe(true);
    }
    expect(telephony.calls).toHaveLength(0);
  });

  it('lets exactly one resident through once nothing has tested the fault for an hour', async () => {
    const { deps, store, telephony, clock } = await broken();
    for (const id of ['res-2', 'res-3']) await store.createResident(resident(id));
    clock.now = new Date(NOW.getTime() + deps.config.gateway.probeStaleMs);
    const results = await Promise.all(
      ['res-1', 'res-2', 'res-3'].map((residentId) => executeOutboundCall(deps, { ...INPUT, residentId }, 0)),
    );
    expect(results.filter((r) => r.outcome === 'placed')).toHaveLength(1);
    expect(telephony.calls).toHaveLength(1);
  });

  it('goes back to normal once a call has held a conversation', async () => {
    const { deps, store, telephony, clock } = await broken();
    await store.createResident(resident('res-2'));
    clock.now = new Date(NOW.getTime() + 1000);
    await store.mutateGatewayBreaker((b) => resetVoiceBreaker(b, clock.now));
    expect(await executeOutboundCall(deps, INPUT, 0)).toMatchObject({ outcome: 'placed' });
    expect(await executeOutboundCall(deps, { ...INPUT, residentId: 'res-2' }, 0)).toMatchObject({ outcome: 'placed' });
    expect(telephony.calls).toHaveLength(2);
  });

  it('does not stop the emergency calls to family and staff', async () => {
    const { deps, store, telephony } = await broken();
    const callId = buildDailyCallId('2026-10-02', 0);
    await store.createCallIfAbsent({
      id: callId,
      residentId: 'res-1',
      source: 'live',
      status: 'in_progress',
      channel: 'pstn',
      startedAt: NOW.toISOString(),
      analysisPending: false,
      createdAt: NOW.toISOString(),
      emergency: { at: NOW.toISOString(), caseId: 'case-1', quote: 'My chest hurts' },
    });
    const outcome = await initiateEmergencyBridge(deps, { residentId: 'res-1', callId });
    expect(outcome.outcome).toBe('placed');
    expect(telephony.calls.map((c) => c.to)).toEqual(['+6561230000']);
  });
});

describe('executeOutboundCall', () => {
  it('places the call and records the Twilio Call SID', async () => {
    const { deps, store, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    const r = await executeOutboundCall(deps, INPUT, 0);
    expect(r).toEqual({ outcome: 'placed', providerCallId: expect.stringMatching(/^CA/) });
    const req = telephony.calls[0]!;
    expect(req).toMatchObject({ to: '+6591230001', from: '+6531580000', ringTimeoutSec: 30, maxCallSec: 480 });
    expect(req.statusCallbackUrl).toBe(`${BASE_URL}/twilio/status?residentId=res-1&callId=2026-10-02-0`);
    expect(req.twiml).toContain('<Say');
    expect(req.twiml).toContain('KopiChat, an AI assistant');
    const call = (await store.getCall('res-1', buildDailyCallId('2026-10-02', 0)))!;
    expect(call).toMatchObject({ status: 'scheduled', attempt: 0, localDate: '2026-10-02', source: 'live', channel: 'pstn' });
    expect(call.providerCallId).toBe(r.outcome === 'placed' ? r.providerCallId : '');
    expect(call.dialLease).toBeUndefined();
  });

  it('bridges to the Voice Gateway when a stream URL is configured', async () => {
    const { deps, store, telephony } = makeDeps({ voiceStreamUrl: 'wss://gateway.example/stream' });
    await store.createResident(resident('res-1'));
    await executeOutboundCall(deps, INPUT, 0);
    const twiml = telephony.calls[0]!.twiml;
    const call = (await store.getCall('res-1', '2026-10-02-0'))!;
    expect(twiml).toContain('<Stream url="wss://gateway.example/stream">');
    expect(twiml).toContain('<Parameter name="callId" value="2026-10-02-0"/>');
    expect(call.streamToken).toMatch(/^token-/);
    expect(twiml).toContain(`<Parameter name="streamToken" value="${call.streamToken}"/>`);
    // The first connection attempt is reserved before the TwiML is rendered, and named in it twice.
    expect(call.connection).toMatchObject({ attempts: 1, currentId: expect.stringMatching(/^token-/) });
    expect(call.connection!.currentId).not.toBe(call.streamToken);
    expect(twiml).toContain(`<Parameter name="attemptId" value="${call.connection!.currentId}"/>`);
    expect(twiml).toContain(`<Redirect method="POST">${BASE_URL}/twilio/after-stream?residentId=res-1&amp;callId=2026-10-02-0&amp;attempt=${call.connection!.currentId}</Redirect>`);
  });

  it('keeps the stream token when a stale lease is taken over', async () => {
    const { deps, store, telephony, clock } = makeDeps({ voiceStreamUrl: 'wss://gateway.example/stream' });
    await store.createResident(resident('res-1'));
    await store.createCallIfAbsent({
      id: '2026-10-02-0',
      residentId: 'res-1',
      source: 'live',
      status: 'scheduled',
      channel: 'pstn',
      startedAt: NOW.toISOString(),
      analysisPending: false,
      createdAt: NOW.toISOString(),
      dialLease: { token: 'other', at: NOW.toISOString() },
      streamToken: 'original',
    });
    clock.now = new Date(NOW.getTime() + DIAL_LEASE_MS + 1);
    await executeOutboundCall(deps, INPUT, 1);
    expect(telephony.calls[0]!.twiml).toContain('value="original"');
  });

  it('skips inactive or deleted residents', async () => {
    const { deps, store, telephony } = makeDeps();
    await store.createResident(resident('res-1', { active: false }));
    expect(await executeOutboundCall(deps, INPUT, 0)).toEqual({ outcome: 'skipped', reason: 'inactive' });
    expect(await executeOutboundCall(deps, { ...INPUT, residentId: 'gone' }, 0)).toEqual({ outcome: 'skipped', reason: 'inactive' });
    expect(telephony.calls).toHaveLength(0);
  });

  it('never dials twice when the task is delivered again (at-least-once delivery)', async () => {
    const { deps, store, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    await executeOutboundCall(deps, INPUT, 0);
    expect(await executeOutboundCall(deps, INPUT, 1)).toEqual({ outcome: 'skipped', reason: 'already_handled' });
    expect(telephony.calls).toHaveLength(1);
  });

  it('backs off while another worker holds the dial lease, then takes over once it expires', async () => {
    const { deps, store, telephony, clock } = makeDeps();
    await store.createResident(resident('res-1'));
    await store.createCallIfAbsent({
      id: '2026-10-02-0',
      residentId: 'res-1',
      source: 'live',
      status: 'scheduled',
      channel: 'pstn',
      startedAt: NOW.toISOString(),
      analysisPending: false,
      createdAt: NOW.toISOString(),
      attempt: 0,
      localDate: '2026-10-02',
      dialLease: { token: 'other-worker', at: NOW.toISOString() },
    });
    expect(await executeOutboundCall(deps, INPUT, 1)).toEqual({ outcome: 'retry_later', reason: 'dial_in_progress' });
    expect(telephony.calls).toHaveLength(0);
    clock.now = new Date(NOW.getTime() + DIAL_LEASE_MS + 1);
    expect((await executeOutboundCall(deps, INPUT, 2)).outcome).toBe('placed');
    expect(telephony.calls).toHaveLength(1);
  });

  it('skips a call that already ended', async () => {
    const { deps, store, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    telephony.failWith(unverified());
    await executeOutboundCall(deps, INPUT, 0);
    telephony.next = null;
    expect(await executeOutboundCall(deps, INPUT, 1)).toEqual({ outcome: 'skipped', reason: 'already_handled' });
  });

  it('asks Cloud Tasks to retry a temporary Twilio failure and releases the lease', async () => {
    const { deps, store, telephony, queue } = makeDeps();
    await store.createResident(resident('res-1'));
    telephony.failWith(retryable());
    expect(await executeOutboundCall(deps, INPUT, 0)).toEqual({ outcome: 'retry_later', reason: 'provider_unavailable' });
    const call = (await store.getCall('res-1', '2026-10-02-0'))!;
    expect(call.status).toBe('scheduled');
    expect(call.dialLease).toBeUndefined();
    expect(queue.tasks).toHaveLength(0);

    telephony.next = null;
    expect((await executeOutboundCall(deps, INPUT, 1)).outcome).toBe('placed');
  });

  it('treats unexpected errors as temporary', async () => {
    const { deps, store, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    telephony.failWith(new Error('socket hang up'));
    expect((await executeOutboundCall(deps, INPUT, 0)).outcome).toBe('retry_later');
  });

  it('after repeated temporary failures marks the attempt failed and schedules the next attempt', async () => {
    const { deps, store, telephony, queue } = makeDeps();
    await store.createResident(resident('res-1'));
    telephony.failWith(retryable());
    expect(await executeOutboundCall(deps, INPUT, PLACEMENT_RETRIES)).toEqual({ outcome: 'failed', retryScheduled: true });
    expect((await store.getCall('res-1', '2026-10-02-0'))!.failure).toEqual({ message: 'Twilio 503: Service Unavailable', retryable: true });
    expect(queue.tasks).toEqual([
      {
        name: 'call-res-1-2026-10-02-1',
        path: '/tasks/place-call',
        body: { residentId: 'res-1', localDate: '2026-10-02', attempt: 1 },
        scheduleAt: new Date(NOW.getTime() + 180_000),
      },
    ]);
  });

  it('stops retrying after the last attempt', async () => {
    const { deps, store, telephony, queue } = makeDeps();
    await store.createResident(resident('res-1'));
    telephony.failWith(retryable());
    expect(await executeOutboundCall(deps, { ...INPUT, attempt: 2 }, PLACEMENT_RETRIES)).toEqual({ outcome: 'failed', retryScheduled: false });
    expect(queue.tasks).toHaveLength(0);
  });

  it('does not retry permanent errors such as an unverified number on a trial account', async () => {
    const { deps, store, telephony, queue } = makeDeps();
    await store.createResident(resident('res-1'));
    telephony.failWith(unverified());
    expect(await executeOutboundCall(deps, INPUT, 0)).toEqual({ outcome: 'failed', retryScheduled: false, code: '21219' });
    const call = (await store.getCall('res-1', '2026-10-02-0'))!;
    expect(call).toMatchObject({ status: 'failed', failure: { code: '21219', retryable: false } });
    expect(call.endedAt).toBe(NOW.toISOString());
    expect(queue.tasks).toHaveLength(0);
  });
});

describe('processCallStatusWebhook', () => {
  async function placed() {
    const ctx = makeDeps();
    await ctx.store.createResident(resident('res-1'));
    const r = await executeOutboundCall(ctx.deps, INPUT, 0);
    const sid = r.outcome === 'placed' ? r.providerCallId : '';
    return { ...ctx, sid, ids: { residentId: 'res-1', callId: '2026-10-02-0' } };
  }

  it('moves through answered and completed, recording the duration', async () => {
    const { deps, store, sid, ids } = await placed();
    expect(await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'ringing' })).toEqual({ status: 'scheduled', retryScheduled: false });
    expect((await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'in-progress' })).status).toBe('in_progress');
    expect((await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'completed', CallDuration: '214' })).status).toBe('completed');
    expect(await store.getCall('res-1', ids.callId)).toMatchObject({ status: 'completed', durationSec: 214, endedAt: NOW.toISOString() });
  });

  it('records the Call SID if the callback arrives before our own write', async () => {
    const { deps, store } = makeDeps();
    await store.createResident(resident('res-1'));
    await store.createCallIfAbsent({
      id: 'c',
      residentId: 'res-1',
      source: 'live',
      status: 'scheduled',
      channel: 'pstn',
      startedAt: NOW.toISOString(),
      analysisPending: false,
      createdAt: NOW.toISOString(),
      dialLease: { token: 't', at: NOW.toISOString() },
    });
    await processCallStatusWebhook(deps, { residentId: 'res-1', callId: 'c' }, { CallSid: 'CA1', CallStatus: 'initiated' });
    const call = (await store.getCall('res-1', 'c'))!;
    expect(call.providerCallId).toBe('CA1');
    expect(call.dialLease).toBeUndefined();
  });

  it('records busy and no-answer without retrying', async () => {
    for (const s of ['busy', 'no-answer']) {
      const { deps, sid, ids, queue } = await placed();
      expect(await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: s })).toEqual({ status: 'no_answer', retryScheduled: false });
      expect(queue.tasks).toHaveLength(0);
    }
  });

  it('retries once when the call fails for technical reasons', async () => {
    for (const s of ['failed', 'canceled']) {
      const { deps, store, sid, ids, queue } = await placed();
      expect(await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: s, ErrorCode: '31005' })).toEqual({ status: 'failed', retryScheduled: true });
      expect((await store.getCall('res-1', ids.callId))!.failure).toEqual({ code: '31005', message: `Twilio reported ${s}`, retryable: true });
      expect(await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: s })).toEqual({ status: 'failed', retryScheduled: false });
      expect(queue.tasks.map((t) => t.name)).toEqual(['call-res-1-2026-10-02-1']);
    }
  });

  it('never overwrites a terminal state with a late callback', async () => {
    const { deps, sid, ids } = await placed();
    await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'completed', CallDuration: '60' });
    expect((await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'in-progress' })).status).toBe('completed');
    expect((await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'failed' })).status).toBe('completed');
  });

  it('ignores callbacks for a different Call SID and unknown statuses', async () => {
    const { deps, sid, ids } = await placed();
    expect((await processCallStatusWebhook(deps, ids, { CallSid: 'CAother', CallStatus: 'completed' })).status).toBe('scheduled');
    expect((await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'mystery' })).status).toBe('scheduled');
    expect((await processCallStatusWebhook(deps, ids, {})).status).toBe('scheduled');
  });

  it('keeps durationSec unset when Twilio omits it', async () => {
    const { deps, store, sid, ids } = await placed();
    await processCallStatusWebhook(deps, ids, { CallSid: sid, CallStatus: 'completed' });
    expect((await store.getCall('res-1', ids.callId))!.durationSec).toBeUndefined();
  });

  it('fails loudly for an unknown call', async () => {
    const { deps } = makeDeps();
    await expect(processCallStatusWebhook(deps, { residentId: 'res-1', callId: 'nope' }, { CallStatus: 'completed' })).rejects.toBeInstanceOf(NotFoundError);
  });
});
