import type { DemoSettings } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { initiateEmergencyBridge, SANDBOX_LEG_REFUSED } from '../src/bridge.js';
import { enqueueDueCheckIns, executeOutboundCall } from '../src/calls.js';
import { makeDeps, NOW, organization, resident } from './fixtures.js';

const TEST_PHONE = '+6591112222';
const TEST_FAMILY = '+6593334444';
const demo: DemoSettings = {
  destinations: [
    { id: 'phone-a', label: 'Test phone A', phone: TEST_PHONE, holder: 'Presenter', consentedAt: '2026-09-01T00:00:00.000Z', recordedBy: 'ops@kopichat.example' },
    { id: 'phone-b', label: 'Test phone B', phone: TEST_FAMILY, holder: 'Colleague', consentedAt: '2026-09-01T00:00:00.000Z', recordedBy: 'ops@kopichat.example' },
  ],
  enabledAt: '2026-09-01T00:00:00.000Z',
  enabledBy: 'ops@kopichat.example',
};

const daily = { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 };
const STAFF_ID = '2026-10-02-now-1';
const staffCall = { ...daily, staff: { seq: 1, requestedBy: 'staff-1' } };
const heldLine = {
  callSlot: { callId: STAFF_ID, at: NOW.toISOString(), until: new Date(NOW.getTime() + 300_000).toISOString() },
  lastStaffCall: { callId: STAFF_ID, at: NOW.toISOString(), requestedBy: 'staff-1' },
};

function sandboxDeps() {
  const ctx = makeDeps();
  ctx.store.seedAccounts({ organizations: [organization('org-1', { demo })] });
  return ctx;
}

/** A sandbox organization rings only its registered test phones, and only when staff ask. */
describe('calls for a sandbox organization', () => {
  it('ring a registered test phone when staff press "Call now"', async () => {
    const { deps, store, telephony } = sandboxDeps();
    await store.createResident(resident('res-1', { phone: TEST_PHONE, ...heldLine }));
    expect((await executeOutboundCall(deps, staffCall, 0)).outcome).toBe('placed');
    expect(telephony.calls.map((c) => c.to)).toEqual([TEST_PHONE]);
  });

  it('refuse any other number, recording why on the staff call', async () => {
    const { deps, store, telephony } = sandboxDeps();
    await store.createResident(resident('res-1', { phone: '+6591230001', ...heldLine }));
    expect(await executeOutboundCall(deps, staffCall, 0)).toEqual({ outcome: 'skipped', reason: 'destination_not_allowed' });
    expect(telephony.calls).toHaveLength(0);
    expect(await store.getCall('res-1', STAFF_ID)).toMatchObject({ status: 'failed', failure: { code: 'destination_not_allowed', retryable: false } });
    expect((await store.getResident('res-1'))!.callSlot).toBeUndefined();
  });

  it('have no daily check-in: none is queued, and a task already queued does not ring', async () => {
    const { deps, store, queue, telephony } = sandboxDeps();
    await store.createResident(resident('res-1', { phone: TEST_PHONE }));
    expect((await enqueueDueCheckIns(deps)).enqueued).toBe(0);
    expect(queue.tasks).toHaveLength(0);
    expect(await executeOutboundCall(deps, daily, 0)).toEqual({ outcome: 'skipped', reason: 'demo_scheduled_off' });
    expect(telephony.calls).toHaveLength(0);
  });

  it('in an emergency ring only the test phones, and keep the others as legs not rung', async () => {
    const { deps, store, telephony } = sandboxDeps();
    await store.createResident(
      resident('res-1', { phone: TEST_PHONE, family: { name: 'Daniel Tan', sms: TEST_FAMILY }, staff: { name: 'Lim Wei Ming', phone: '+6561230000' } }),
    );
    await store.createCallIfAbsent({
      id: 'c-1',
      residentId: 'res-1',
      source: 'live',
      status: 'in_progress',
      channel: 'pstn',
      startedAt: NOW.toISOString(),
      createdAt: NOW.toISOString(),
      analysisPending: false,
      emergency: { at: NOW.toISOString(), caseId: 'case-1', quote: 'Please help' },
    });
    const out = await initiateEmergencyBridge(deps, { residentId: 'res-1', callId: 'c-1' });
    expect(out.outcome).toBe('placed');
    expect(telephony.calls.map((c) => c.to)).toEqual([TEST_FAMILY]);
    expect((await store.getCall('res-1', 'c-1'))!.emergency!.legs).toEqual([
      { recipient: 'family', to: TEST_FAMILY, attemptId: expect.any(String), outcome: 'accepted', acceptedAt: expect.any(String), outcomeAt: expect.any(String), providerCallId: expect.any(String) },
      { recipient: 'staff', to: '+6561230000', attemptId: expect.any(String), error: SANDBOX_LEG_REFUSED },
    ]);
  });

  it('are unchanged for an organization that is not a sandbox', async () => {
    const { deps, store, queue, telephony } = makeDeps();
    await store.createResident(resident('res-1'));
    expect((await enqueueDueCheckIns(deps)).enqueued).toBe(1);
    expect((await executeOutboundCall(deps, daily, 0)).outcome).toBe('placed');
    expect(queue.tasks).toHaveLength(1);
    expect(telephony.calls).toHaveLength(1);
  });
});
