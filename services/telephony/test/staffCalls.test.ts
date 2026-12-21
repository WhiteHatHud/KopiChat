import { currentBudgetMonth } from '@kopichat/core';
import { buildManualDialTask } from '@kopichat/cloud';
import { describe, expect, it } from 'vitest';
import { handlePostStreamTwiml, MAX_STREAMS } from '../src/bridge.js';
import {
  executeOutboundCall,
  LINE_BUSY_RECHECK_SEC,
  PLACE_CALL_PATH,
  processCallStatusWebhook,
  validateDialTaskPayload,
} from '../src/calls.js';
import { makeDeps, NOW, resident, retryable, unverified } from './fixtures.js';

/** AAC staff ask KopiChat to call a resident now, through the same path as the daily check-in. */

const daily = { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 };
const staff = { ...daily, staff: { seq: 1, requestedBy: 'staff-1' } };
const STAFF_ID = '2026-10-02-now-1';

/** What the API does before the task runs: hold the line for this call and remember the request. */
async function seeded(overrides: Parameters<typeof makeDeps>[0] = {}, residentOverrides = {}) {
  const ctx = makeDeps(overrides);
  await ctx.store.createResident(
    resident('res-1', {
      callSlot: { callId: STAFF_ID, at: NOW.toISOString(), until: new Date(NOW.getTime() + 300_000).toISOString() },
      lastStaffCall: { callId: STAFF_ID, at: NOW.toISOString(), requestedBy: 'staff-1' },
      ...residentOverrides,
    }),
  );
  return ctx;
}

describe('validateDialTaskPayload with a staff request', () => {
  it('accepts a staff request and rejects a malformed one', () => {
    expect(validateDialTaskPayload(staff, 3)).toEqual(staff);
    for (const bad of [
      { ...staff, staff: { seq: 0, requestedBy: 'staff-1' } },
      { ...staff, staff: { seq: 1.5, requestedBy: 'staff-1' } },
      { ...staff, staff: { seq: 1, requestedBy: 'a/b' } },
      { ...staff, staff: { seq: 1 } },
      { ...staff, staff: null },
      { ...staff, attempt: 1 },
    ]) {
      expect(validateDialTaskPayload(bad, 3)).toBeNull();
    }
  });

  it('reads the task the API builds, which is named after the staff series rather than the daily one', () => {
    const task = buildManualDialTask('res-1', '2026-10-02', 1, 'staff-1');
    expect(task).toMatchObject({ name: 'call-res-1-2026-10-02-now-1', path: PLACE_CALL_PATH });
    expect(validateDialTaskPayload(task.body, 3)).toEqual(staff);
  });
});

describe('a staff-requested call', () => {
  it('dials under its own id, records who asked, and holds the line for the length of a call', async () => {
    const { deps, store, telephony } = await seeded();
    expect((await executeOutboundCall(deps, staff, 0)).outcome).toBe('placed');
    expect(telephony.calls).toHaveLength(1);
    const c = (await store.getCall('res-1', STAFF_ID))!;
    expect(c).toMatchObject({ trigger: 'staff', requestedBy: 'staff-1', localDate: '2026-10-02', status: 'scheduled' });
    expect(c.attempt).toBeUndefined();
    const slot = (await store.getResident('res-1'))!.callSlot!;
    expect(slot.callId).toBe(STAFF_ID);
    // ring 30 s + call 480 s + 60 s of headroom
    expect(Date.parse(slot.until) - NOW.getTime()).toBe(570_000);
  });

  it('goes through the same budget check as the daily call', async () => {
    const { deps, store, telephony } = await seeded({ monthlyCapUsd: 0.000001 });
    expect(await executeOutboundCall(deps, staff, 0)).toEqual({ outcome: 'skipped', reason: 'budget_exhausted' });
    expect(telephony.calls).toHaveLength(0);
    expect((await store.getCall('res-1', STAFF_ID))!.failure!.code).toBe('budget_exhausted');
    expect((await store.getResident('res-1'))!.callSlot).toBeUndefined();
  });

  it('goes through the same approval check, and never rings a synthetic resident', async () => {
    const noConsent = await seeded({}, { callConsent: undefined });
    expect(await executeOutboundCall(noConsent.deps, staff, 0)).toEqual({ outcome: 'skipped', reason: 'consent_required' });
    const demo = await seeded({}, { synthetic: true });
    expect(await executeOutboundCall(demo.deps, staff, 0)).toEqual({ outcome: 'skipped', reason: 'synthetic' });
    expect(noConsent.telephony.calls.length + demo.telephony.calls.length).toBe(0);
  });

  it('refuses a request made before approval was withdrawn, even once it is given again', async () => {
    const lastWithdrawal = { at: NOW.toISOString(), by: 'staff-1', revision: 1 };
    const { deps, store, telephony } = await seeded();
    await store.updateResident('res-1', (r) => ({ ...r, callConsent: { ...r.callConsent!, accepted: true, lastWithdrawal } }));
    expect(await executeOutboundCall(deps, staff, 0)).toEqual({ outcome: 'skipped', reason: 'consent_required' });
    expect(telephony.calls).toHaveLength(0);
    expect((await store.getCall('res-1', STAFF_ID))!.failure!.code).toBe('consent_required');
    const renewed = await seeded({}, { callConsent: { ...resident('res-1').callConsent!, lastWithdrawal } });
    expect((await executeOutboundCall(renewed.deps, { ...staff, consentRevision: 1 }, 0)).outcome).toBe('placed');
  });

  it.each([
    ['inactive', 'paused', { active: false }],
    ['consent_required', 'consent_required', { callConsent: undefined }],
    ['synthetic', 'synthetic', { synthetic: true }],
  ])('when refused (%s), says why on the call and frees the line at once', async (_reason, code, overrides) => {
    const { deps, store } = await seeded({}, overrides);
    await executeOutboundCall(deps, staff, 0);
    expect((await store.getCall('res-1', STAFF_ID))!).toMatchObject({ status: 'failed', trigger: 'staff', failure: { code, retryable: false } });
    expect((await store.getResident('res-1'))!.callSlot).toBeUndefined();
  });

  it('leaves a call already made alone when its task comes again after calls were paused', async () => {
    const { deps, store } = await seeded();
    expect((await executeOutboundCall(deps, staff, 0)).outcome).toBe('placed');
    await store.updateResident('res-1', (r) => ({ ...r, active: false }));
    expect(await executeOutboundCall(deps, staff, 1)).toEqual({ outcome: 'skipped', reason: 'inactive' });
    expect((await store.getCall('res-1', STAFF_ID))!.status).toBe('scheduled');
    expect((await store.getResident('res-1'))!.callSlot?.callId).toBe(STAFF_ID);
  });

  it('is not retried when Twilio refuses it, and frees the line', async () => {
    const { deps, store, queue, telephony } = await seeded();
    telephony.failWith(unverified());
    expect(await executeOutboundCall(deps, staff, 0)).toMatchObject({ outcome: 'failed', retryScheduled: false });
    expect(queue.tasks).toEqual([]);
    expect((await store.getResident('res-1'))!.callSlot).toBeUndefined();
  });

  it('is not retried when it fails during the call, and frees the line when it ends', async () => {
    const { deps, store, queue } = await seeded();
    await executeOutboundCall(deps, staff, 0);
    const ids = { residentId: 'res-1', callId: STAFF_ID };
    expect(await processCallStatusWebhook(deps, ids, { CallStatus: 'failed' })).toEqual({ status: 'failed', retryScheduled: false });
    expect(queue.tasks).toEqual([]);
    expect((await store.getResident('res-1'))!.callSlot).toBeUndefined();
  });

  it('does not promise a call back when the conversation cannot continue', async () => {
    const { deps, store, queue } = await seeded({ voiceStreamUrl: 'wss://gateway.example/stream' });
    await executeOutboundCall(deps, staff, 0);
    await store.updateCall('res-1', STAFF_ID, (c) => ({ ...c, status: 'in_progress', connection: { ...c.connection!, attempts: MAX_STREAMS } }));
    const current = (await store.getCall('res-1', STAFF_ID))!.connection!.currentId;
    const twiml = await handlePostStreamTwiml(deps, { residentId: 'res-1', callId: STAFF_ID }, current);
    expect(twiml).not.toContain('call you back');
    expect(twiml).toContain('care team');
    expect(queue.tasks).toEqual([]);
    expect((await store.getCall('res-1', STAFF_ID))!.failure!.retryable).toBe(false);
  });

  it('gives up if the line was taken by another call after the request expired', async () => {
    const { deps, store, telephony } = await seeded({}, {
      callSlot: { callId: '2026-10-02-0', at: NOW.toISOString(), until: new Date(NOW.getTime() + 60_000).toISOString() },
    });
    expect(await executeOutboundCall(deps, staff, 0)).toEqual({ outcome: 'skipped', reason: 'line_busy' });
    expect(telephony.calls).toHaveLength(0);
    expect((await store.getCall('res-1', STAFF_ID))!.failure!.code).toBe('line_busy');
    expect((await store.getResident('res-1'))!.callSlot!.callId).toBe('2026-10-02-0');
  });
});

describe('a staff request whose task arrives late', () => {
  const sixMinutes = 6 * 60_000;

  it('does not ring once the request has lapsed, and says so the same way the API does', async () => {
    const { deps, store, telephony, clock } = await seeded();
    clock.now = new Date(NOW.getTime() + sixMinutes);
    expect(await executeOutboundCall(deps, staff, 0)).toEqual({ outcome: 'skipped', reason: 'request_lapsed' });
    expect(telephony.calls).toHaveLength(0);
    expect((await store.getCall('res-1', STAFF_ID))!).toMatchObject({ status: 'failed', trigger: 'staff', failure: { code: 'not_placed', retryable: false } });
    expect(await store.getSpendLedger(currentBudgetMonth(NOW))).toBeNull();
  });

  it('does not ring for a request that a newer one has replaced, and leaves the newer one\u2019s line alone', async () => {
    const newer = { callId: '2026-10-02-now-2', at: NOW.toISOString(), until: new Date(NOW.getTime() + 300_000).toISOString() };
    const { deps, store, telephony } = await seeded({}, {
      callSlot: newer,
      lastStaffCall: { callId: newer.callId, at: NOW.toISOString(), requestedBy: 'staff-2' },
    });
    expect(await executeOutboundCall(deps, staff, 0)).toEqual({ outcome: 'skipped', reason: 'request_lapsed' });
    expect(telephony.calls).toHaveLength(0);
    expect((await store.getResident('res-1'))!.callSlot).toEqual(newer);
  });

  it('carries on with a call that was taken up in time when its task comes again later', async () => {
    const { deps, telephony, clock } = await seeded();
    telephony.failWith(retryable());
    expect((await executeOutboundCall(deps, staff, 0)).outcome).toBe('retry_later');
    telephony.next = null;
    clock.now = new Date(NOW.getTime() + sixMinutes);
    expect((await executeOutboundCall(deps, staff, 1)).outcome).toBe('placed');
  });
});

describe('the daily check-in on a day staff asked for a call', () => {
  it('waits for a staff call that is still going instead of ringing into it, without using an attempt', async () => {
    const { deps, store, queue, telephony } = await seeded();
    await executeOutboundCall(deps, staff, 0);
    expect(await executeOutboundCall(deps, daily, 0)).toEqual({ outcome: 'deferred', reason: 'line_busy' });
    expect(telephony.calls).toHaveLength(1);
    expect(queue.tasks).toHaveLength(1);
    expect(queue.tasks[0]).toMatchObject({ path: PLACE_CALL_PATH, body: daily });
    expect(queue.tasks[0]!.name).toMatch(/^call-res-1-2026-10-02-0-wait-\d+$/);
    expect(queue.tasks[0]!.scheduleAt!.getTime() - NOW.getTime()).toBe(LINE_BUSY_RECHECK_SEC * 1000);
    const waiting = (await store.getCall('res-1', '2026-10-02-0'))!;
    expect(waiting).toMatchObject({ status: 'scheduled', attempt: 0 });
    expect(waiting.dialLease).toBeUndefined();
    // Nothing is held against the month for a call that has not rung.
    expect((await store.getSpendLedger(currentBudgetMonth(NOW)))!.leases.map((l) => l.id)).toEqual([`call:res-1/${STAFF_ID}`]);
  });

  it('rings as usual under its own id once the staff call has ended', async () => {
    const { deps, store, telephony } = await seeded();
    await executeOutboundCall(deps, staff, 0);
    await executeOutboundCall(deps, daily, 0);
    await processCallStatusWebhook(deps, { residentId: 'res-1', callId: STAFF_ID }, { CallStatus: 'completed', CallDuration: '200' });
    expect((await executeOutboundCall(deps, daily, 0)).outcome).toBe('placed');
    expect(telephony.calls).toHaveLength(2);
    expect((await store.listCalls('res-1')).map((c) => c.id).sort()).toEqual(['2026-10-02-0', STAFF_ID]);
  });
});
