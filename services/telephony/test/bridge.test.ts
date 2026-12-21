import { acquireVoiceProbePermit, logVoiceFailure } from '@kopichat/core';
import type { CallRecord } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import {
  buildEmergencyRoomName,
  collectEmergencyContacts,
  handleEmergencyKeypress,
  handlePostStreamTwiml,
  initiateEmergencyBridge,
  MAX_STREAMS,
  renderEmergencyHoldTwiml,
} from '../src/bridge.js';
import { BASE_URL, makeDeps, NOW, resident, retryable, unverified } from './fixtures.js';

const IDS = { residentId: 'res-1', callId: '2026-10-02-0' };
const FAMILY = { name: 'Grace Tan', sms: '+6591230002' };

function callDoc(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    id: IDS.callId,
    residentId: IDS.residentId,
    source: 'live',
    status: 'in_progress',
    channel: 'pstn',
    startedAt: NOW.toISOString(),
    analysisPending: false,
    createdAt: NOW.toISOString(),
    attempt: 0,
    localDate: '2026-10-02',
    providerCallId: 'CA1',
    streamToken: 'stream-secret',
    streams: 1,
    ...overrides,
  };
}

const EMERGENCY = { at: NOW.toISOString(), caseId: 'case-1', quote: 'My chest hurts' };

async function setup(call: Partial<CallRecord> = {}, opts: { stream?: boolean } = { stream: true }) {
  const ctx = makeDeps(opts.stream ? { voiceStreamUrl: 'wss://gw.example/twilio/stream' } : {});
  await ctx.store.createResident(resident('res-1', { family: FAMILY }));
  await ctx.store.createCallIfAbsent(callDoc(call));
  return ctx;
}

describe('handlePostStreamTwiml', () => {
  it('hangs up for unknown calls and after a normal goodbye', async () => {
    const { deps } = await setup({ conversation: { endedBy: 'agent', at: NOW.toISOString() } });
    expect(await handlePostStreamTwiml(deps, { residentId: 'res-1', callId: 'nope' })).toBe('<Response><Hangup/></Response>');
    expect(await handlePostStreamTwiml(deps, IDS)).toBe('<Response><Hangup/></Response>');
  });

  it('bridges the resident into the emergency conference', async () => {
    const { deps } = await setup({ emergency: EMERGENCY, conversation: { endedBy: 'emergency', at: NOW.toISOString() } });
    const xml = await handlePostStreamTwiml(deps, IDS);
    expect(xml).toContain(`<Conference startConferenceOnEnter="false" endConferenceOnExit="true"`);
    expect(xml).toContain(`waitUrl="${BASE_URL}/twilio/hold?residentId=res-1&amp;callId=2026-10-02-0"`);
    expect(xml).toContain(`>${buildEmergencyRoomName(IDS)}</Conference>`);
  });

  it('reconnects the media stream when it dropped unexpectedly', async () => {
    const { deps } = await setup({ conversation: { endedBy: 'gateway_error', at: NOW.toISOString() } });
    const xml = await handlePostStreamTwiml(deps, IDS);
    expect(xml).toContain('<Stream url="wss://gw.example/twilio/stream">');
    expect(xml).toContain('<Parameter name="streamToken" value="stream-secret"/>');
    expect(xml).toContain('/twilio/after-stream?residentId=res-1&amp;callId=2026-10-02-0');
  });

  it('reconnects after a stream that closed without a stop, and stops at the stream limit', async () => {
    const dropped = { endedBy: 'stream_dropped' as const, at: NOW.toISOString() };
    const first = await setup({ conversation: dropped, streams: 1 });
    expect(await handlePostStreamTwiml(first.deps, IDS)).toContain('<Stream url="wss://gw.example/twilio/stream">');
    const last = await setup({ conversation: dropped, streams: MAX_STREAMS - 1 });
    expect(await handlePostStreamTwiml(last.deps, IDS)).toContain('<Stream url=');
    const spent = await setup({ conversation: dropped, streams: MAX_STREAMS });
    const xml = await handlePostStreamTwiml(spent.deps, IDS);
    expect(xml).not.toContain('<Stream');
    expect(xml).toContain('<Hangup/>');
  });

  it('does not reconnect a dropped stream into a gateway the breaker has given up on', async () => {
    const { deps, store, clock } = await setup({ conversation: { endedBy: 'stream_dropped', at: NOW.toISOString() } });
    await store.mutateGatewayBreaker((b) => logVoiceFailure(b, 'closed: 1008 Spend cap breached for project: projects/1 for service: aiplatform.googleapis.com', clock.now));
    const xml = await handlePostStreamTwiml(deps, IDS);
    expect(xml).not.toContain('<Stream');
    expect(xml).toContain('our system isn&apos;t working');
  });

  it('still hangs up after every intentional ending', async () => {
    for (const endedBy of ['agent', 'resident', 'time_limit', 'silent_after_greeting', 'stopped_responding'] as const) {
      const { deps } = await setup({ conversation: { endedBy, at: NOW.toISOString() } });
      expect(await handlePostStreamTwiml(deps, IDS)).toBe('<Response><Hangup/></Response>');
    }
  });

  it('apologizes and schedules a retry once reconnects are exhausted', async () => {
    const { deps, store, queue } = await setup({ streams: 3 });
    const xml = await handlePostStreamTwiml(deps, IDS);
    expect(xml).toContain('technical problem');
    expect(xml).toContain('<Hangup/>');
    expect((await store.getCall('res-1', IDS.callId))!.failure).toMatchObject({ retryable: true });
    expect(queue.tasks.map((t) => t.name)).toEqual(['call-res-1-2026-10-02-1']);
  });

  it('apologizes without a gateway configured, and skips the retry for imported calls', async () => {
    const { deps, queue } = await setup({ attempt: undefined }, { stream: false });
    expect(await handlePostStreamTwiml(deps, IDS)).toContain('technical problem');
    expect(queue.tasks).toHaveLength(0);
  });
});

describe('handlePostStreamTwiml bound to the stream it follows', () => {
  const ENDED = (endedBy: 'agent' | 'resident' | 'gateway_error' | 'stream_dropped', stream?: number) => ({
    endedBy,
    at: NOW.toISOString(),
    ...(stream === undefined ? {} : { stream }),
  });

  it('stamps the stream it expects into the URL it renders for a reconnect', async () => {
    const { deps } = await setup({ conversation: ENDED('stream_dropped', 1), streams: 1 });
    expect(await handlePostStreamTwiml(deps, IDS, 1)).toContain('/twilio/after-stream?residentId=res-1&amp;callId=2026-10-02-0&amp;stream=2</Redirect>');
  });

  it('uses the ending of the stream it follows without waiting', async () => {
    const { deps } = await setup({ conversation: ENDED('agent', 2), streams: 2 });
    let slept = 0;
    deps.sleep = async () => void slept++;
    expect(await handlePostStreamTwiml(deps, IDS, 2)).toBe('<Response><Hangup/></Response>');
    expect(slept).toBe(0);
  });

  it('waits for the ending write to land, then uses that stream’s reason', async () => {
    const { deps, store } = await setup({ conversation: ENDED('gateway_error', 2), streams: 3 });
    let slept = 0;
    deps.sleep = async () => {
      if (++slept === 2) await store.updateCall('res-1', IDS.callId, (c) => ({ ...c, conversation: ENDED('resident', 3) }));
    };
    // At the stream limit, the previous stream's gateway_error would have meant a technical failure and a retry.
    expect(await handlePostStreamTwiml(deps, IDS, 3)).toBe('<Response><Hangup/></Response>');
    expect(slept).toBe(2);
  });

  it('treats an ending that never arrives as a drop: reconnects within the limit', async () => {
    const { deps } = await setup({ conversation: ENDED('agent', 1), streams: 2 });
    let slept = 0;
    deps.sleep = async () => void slept++;
    const xml = await handlePostStreamTwiml(deps, IDS, 2);
    expect(xml).toContain('<Stream url=');
    expect(xml).not.toContain('<Hangup/>');
    expect(slept).toBeGreaterThan(0);
    expect(slept).toBeLessThanOrEqual(10);
  });

  it('takes the apology and retry path when the ending never arrives at the stream limit', async () => {
    const { deps, queue } = await setup({ streams: MAX_STREAMS });
    deps.sleep = async () => {};
    const xml = await handlePostStreamTwiml(deps, IDS, MAX_STREAMS);
    expect(xml).toContain('technical problem');
    expect(queue.tasks).toHaveLength(1);
  });

  it('does not reconnect a missing ending into a gateway the breaker has given up on', async () => {
    const { deps, store, clock } = await setup({ streams: 1 });
    deps.sleep = async () => {};
    await store.mutateGatewayBreaker((b) => logVoiceFailure(b, 'closed: 1008 Spend cap breached for project: projects/1 for service: aiplatform.googleapis.com', clock.now));
    expect(await handlePostStreamTwiml(deps, IDS, 1)).not.toContain('<Stream');
  });

  it('bridges an emergency without waiting for an ending', async () => {
    const { deps } = await setup({ emergency: EMERGENCY, streams: 1 });
    let slept = 0;
    deps.sleep = async () => void slept++;
    expect(await handlePostStreamTwiml(deps, IDS, 1)).toContain('<Conference');
    expect(slept).toBe(0);
  });

  it('keeps the old behaviour for a URL without a stream', async () => {
    const { deps } = await setup({ conversation: ENDED('agent'), streams: 1 });
    let slept = 0;
    deps.sleep = async () => void slept++;
    expect(await handlePostStreamTwiml(deps, IDS)).toBe('<Response><Hangup/></Response>');
    expect(slept).toBe(0);
  });
});

describe('handlePostStreamTwiml when the gateway is known to be broken', () => {
  const SPEND_CAP = 'closed: 1008 Spend cap breached for project: projects/871712096742 for service: aiplatform.googleapis.com';

  const broken = async (call: Partial<CallRecord> = {}) => {
    const ctx = await setup({ conversation: { endedBy: 'gateway_error', at: NOW.toISOString() }, ...call });
    await ctx.store.mutateGatewayBreaker((b) => logVoiceFailure(b, SPEND_CAP, NOW));
    return ctx;
  };

  it('does not reopen the media stream into the same fault', async () => {
    const { deps } = await broken();
    const xml = await handlePostStreamTwiml(deps, IDS);
    expect(xml).not.toContain('<Stream');
    expect(xml).toContain('<Hangup/>');
  });

  it('does not ring the resident back, and does not promise to', async () => {
    const { deps, store, queue } = await broken();
    const xml = await handlePostStreamTwiml(deps, IDS);
    expect(xml).not.toContain('call you back');
    expect(xml).toContain('our system isn&apos;t working at the moment');
    expect(xml).toContain('care team can see');
    expect(queue.tasks).toHaveLength(0);
    expect((await store.getCall('res-1', IDS.callId))!.failure).toMatchObject({ code: 'gateway_unavailable', retryable: false });
  });

  it('still bridges an emergency into the conference', async () => {
    const { deps } = await broken({ emergency: EMERGENCY, conversation: { endedBy: 'emergency', at: NOW.toISOString() } });
    expect(await handlePostStreamTwiml(deps, IDS)).toContain(`>${buildEmergencyRoomName(IDS)}</Conference>`);
  });

  it('keeps the stream closed for as long as the fault is being tested without a phone on it', async () => {
    const { deps, store, clock } = await broken();
    for (let n = 1; n <= 8; n++) {
      clock.now = new Date(NOW.getTime() + n * deps.config.gateway.cooldownMs);
      await store.mutateGatewayBreaker((b) => logVoiceFailure(acquireVoiceProbePermit(b, clock.now, deps.config.gateway)!, SPEND_CAP, clock.now));
      expect(await handlePostStreamTwiml(deps, IDS)).not.toContain('<Stream');
    }
  });

  it('reconnects again once nothing has tested the fault for an hour', async () => {
    const { deps, clock } = await broken();
    clock.now = new Date(NOW.getTime() + deps.config.gateway.probeStaleMs);
    expect(await handlePostStreamTwiml(deps, IDS)).toContain('<Stream url="wss://gw.example/twilio/stream">');
  });
});

describe('renderEmergencyHoldTwiml', () => {
  it('reassures the resident with SCDF 995 guidance and loops', async () => {
    const { deps } = await setup({ emergency: EMERGENCY });
    const xml = await renderEmergencyHoldTwiml(deps, IDS);
    expect(xml).toContain('We are contacting your family and care staff right now.');
    expect(xml).toContain('995 for an SCDF ambulance');
    expect(xml).toContain(`<Redirect method="POST">${BASE_URL}/twilio/hold?residentId=res-1&amp;callId=2026-10-02-0</Redirect>`);
    expect(await renderEmergencyHoldTwiml(deps)).toContain(`<Redirect method="POST">${BASE_URL}/twilio/hold</Redirect>`);
  });

  it('stops saying help is being reached once nobody could be rung', async () => {
    const { deps, store } = await setup({ emergency: EMERGENCY });
    await store.updateResident('res-1', (r) => ({ ...r, family: undefined, staff: { ...r.staff, phone: r.phone } }));
    await initiateEmergencyBridge(deps, IDS);
    const xml = await renderEmergencyHoldTwiml(deps, IDS);
    expect(xml).toContain('We could not reach your family or care staff by phone.');
    expect(xml).not.toContain('We are contacting');
    expect(xml).toContain('995 for an SCDF ambulance');
  });
});

describe('collectEmergencyContacts', () => {
  it('prefers voice numbers, skips invalid, duplicate and the resident’s own number', () => {
    expect(collectEmergencyContacts(resident('r', { family: { name: 'Grace', sms: '+6591230002', voice: '+6591230003' } }))).toEqual([
      { recipient: 'family', to: '+6591230003' },
      { recipient: 'staff', to: '+6561230000' },
    ]);
    expect(collectEmergencyContacts(resident('r', { family: { name: 'Grace', sms: '+6561230000' } }))).toEqual([
      { recipient: 'family', to: '+6561230000' },
    ]);
    expect(collectEmergencyContacts(resident('r', { family: { name: 'Grace', sms: '+6591230001' }, staff: { name: 'Staff', phone: 'n/a' } }))).toEqual([]);
  });
});

describe('initiateEmergencyBridge', () => {
  it('skips calls without an emergency or without reachable contacts', async () => {
    const { deps, store } = await setup();
    expect(await initiateEmergencyBridge(deps, IDS)).toEqual({ outcome: 'skipped', reason: 'no_emergency' });
    await store.updateResident('res-1', (r) => ({ ...r, family: undefined, staff: { ...r.staff, phone: r.phone } }));
    await store.updateCall('res-1', IDS.callId, (c) => ({ ...c, emergency: EMERGENCY }));
    expect(await initiateEmergencyBridge(deps, IDS)).toEqual({ outcome: 'skipped', reason: 'no_contacts' });
  });

  it('phones family and staff at the same time with a press-1 prompt', async () => {
    const { deps, store, telephony } = await setup({ emergency: EMERGENCY });
    const r = await initiateEmergencyBridge(deps, IDS);
    expect(r.outcome).toBe('placed');
    expect(telephony.calls.map((c) => c.to)).toEqual(['+6591230002', '+6561230000']);
    const alert = telephony.calls[0]!;
    expect(alert).toMatchObject({ from: '+6531580000', ringTimeoutSec: 45 });
    expect(alert.statusCallbackUrl).toMatch(new RegExp(`^${BASE_URL}/twilio/leg-status\\?residentId=res-1&callId=2026-10-02-0&leg=family&attempt=[\\w%.-]+$`));
    expect(telephony.calls[1]!.statusCallbackUrl).toContain('&leg=staff&attempt=');
    expect(alert.twiml).toContain(`action="${BASE_URL}/twilio/alert-response?residentId=res-1&amp;callId=2026-10-02-0"`);
    expect(alert.twiml).toContain('KopiChat');
    expect(alert.twiml).toContain('Press 1 to be connected to Tan Mei Ling now.');
    expect(alert.twiml).not.toContain('Auntie Mei');
    expect(alert.twiml).not.toContain('chest');
    expect((await store.getCall('res-1', IDS.callId))!.emergency!.legs).toEqual([
      { recipient: 'family', to: '+6591230002', providerCallId: expect.stringMatching(/^CA/), attemptId: expect.any(String), outcome: 'accepted', acceptedAt: NOW.toISOString(), outcomeAt: NOW.toISOString() },
      { recipient: 'staff', to: '+6561230000', providerCallId: expect.stringMatching(/^CA/), attemptId: expect.any(String), outcome: 'accepted', acceptedAt: NOW.toISOString(), outcomeAt: NOW.toISOString() },
    ]);
  });

  // A7: the same task delivered twice at once (Cloud Tasks is at-least-once) must not ring a leg twice.
  it('dials each leg once when the transfer runs twice at the same time', async () => {
    const { deps, store, telephony } = await setup({ emergency: EMERGENCY });
    telephony.next = async (req) => {
      await new Promise((r) => setTimeout(r, 5));
      return { providerCallId: `CA-${req.to}` };
    };
    const [a, b] = await Promise.all([initiateEmergencyBridge(deps, IDS), initiateEmergencyBridge(deps, IDS)]);
    expect(telephony.calls.map((c) => c.to).sort()).toEqual(['+6561230000', '+6591230002']);
    expect([a.outcome, b.outcome].filter((o) => o === 'placed')).toHaveLength(1);
    // The delivery that found the legs being dialled by the other asks to be retried rather than claiming success.
    expect([a.outcome, b.outcome].filter((o) => o === 'retry_later')).toHaveLength(1);
    const legs = (await store.getCall('res-1', IDS.callId))!.emergency!.legs!;
    expect(legs).toHaveLength(2);
    expect(legs.every((l) => l.providerCallId)).toBe(true);
  });

  it('dials a leg again once an earlier claim is old enough to have been lost', async () => {
    const { deps, store, telephony, clock } = await setup({
      emergency: { ...EMERGENCY, legs: [{ recipient: 'family', to: '+6591230002', claimedAt: new Date(NOW.getTime() - 10 * 60_000).toISOString() }] },
    });
    void clock;
    const r = await initiateEmergencyBridge(deps, IDS);
    expect(r.outcome).toBe('placed');
    expect(telephony.calls.map((c) => c.to)).toContain('+6591230002');
    expect((await store.getCall('res-1', IDS.callId))!.emergency!.legs!.find((l) => l.to === '+6591230002')!.claimedAt).toBeUndefined();
  });

  it('does not dial a leg whose claim is recent and held by another delivery', async () => {
    const { deps, telephony } = await setup({
      emergency: { ...EMERGENCY, legs: [{ recipient: 'family', to: '+6591230002', claimedAt: NOW.toISOString() }] },
    });
    const r = await initiateEmergencyBridge(deps, IDS);
    expect(telephony.calls.map((c) => c.to)).toEqual(['+6561230000']);
    expect(r.outcome).toBe('retry_later');
  });

  it('retries only the legs that failed temporarily', async () => {
    const { deps, telephony } = await setup({ emergency: EMERGENCY });
    let n = 0;
    telephony.next = async () => (++n === 2 ? Promise.reject(retryable()) : { providerCallId: `CA${n}` });
    const first = await initiateEmergencyBridge(deps, IDS);
    expect(first.outcome).toBe('retry_later');
    telephony.next = null;
    const second = await initiateEmergencyBridge(deps, IDS);
    expect(second.outcome).toBe('placed');
    expect(telephony.calls.map((c) => c.to)).toEqual(['+6591230002', '+6561230000', '+6561230000']);
    expect(second.outcome === 'placed' && second.legs.every((l) => l.providerCallId && !l.error)).toBe(true);
  });

  it('records permanent failures without retrying', async () => {
    const { deps, store, telephony } = await setup({ emergency: EMERGENCY });
    telephony.failWith(unverified());
    const r = await initiateEmergencyBridge(deps, IDS);
    expect(r.outcome).toBe('placed');
    expect(r.outcome === 'placed' && r.legs.every((l) => l.error?.includes('unverified'))).toBe(true);
    expect((await store.getCall('res-1', IDS.callId))!.emergency!.nobodyRung).toBe(true);
  });

  it('does not ring a leg that failed for good again when another leg is retried', async () => {
    const { deps, store, telephony } = await setup({ emergency: EMERGENCY });
    telephony.next = async (input) => Promise.reject(input.to === '+6591230002' ? unverified() : retryable());
    expect((await initiateEmergencyBridge(deps, IDS)).outcome).toBe('retry_later');
    expect((await store.getCall('res-1', IDS.callId))!.emergency!.nobodyRung).toBeUndefined();
    telephony.next = null;
    expect((await initiateEmergencyBridge(deps, IDS)).outcome).toBe('placed');
    // Family once (refused for good), staff twice (the second time it went through).
    expect(telephony.calls.map((c) => c.to)).toEqual(['+6591230002', '+6561230000', '+6561230000']);
    expect((await store.getCall('res-1', IDS.callId))!.emergency!.nobodyRung).toBeUndefined();
  });
});

describe('handleEmergencyKeypress', () => {
  it('joins the conference when 1 is pressed during the call', async () => {
    const { deps } = await setup({ emergency: EMERGENCY });
    const xml = await handleEmergencyKeypress(deps, IDS, '1');
    expect(xml).toContain('Connecting you to Tan Mei Ling now.');
    expect(xml).toContain(`<Conference startConferenceOnEnter="true" endConferenceOnExit="false" beep="false">${buildEmergencyRoomName(IDS)}</Conference>`);
  });

  it('explains when the resident already hung up', async () => {
    const { deps } = await setup({ emergency: EMERGENCY, status: 'completed' });
    expect(await handleEmergencyKeypress(deps, IDS, '1')).toContain('Tan Mei Ling&apos;s call has already ended');
    expect(await handleEmergencyKeypress(deps, { residentId: 'x', callId: 'y' }, '1')).toContain('the resident&apos;s call has already ended');
  });

  // A6: a status callback that is late or lost leaves the call `scheduled` while the senior is in the stream.
  it('still connects when the call status has not caught up and the call has not ended', async () => {
    const { deps } = await setup({ emergency: EMERGENCY, status: 'scheduled', providerCallId: 'CA1', endedAt: undefined });
    const xml = await handleEmergencyKeypress(deps, IDS, '1');
    expect(xml).toContain('Connecting you to Tan Mei Ling now.');
  });

  it.each(['completed', 'failed', 'no_answer'] as const)('says the call has ended for a %s call', async (status) => {
    const { deps } = await setup({ emergency: EMERGENCY, status });
    expect(await handleEmergencyKeypress(deps, IDS, '1')).toContain('has already ended');
  });

  it('says goodbye with 995 guidance for other keys', async () => {
    const { deps } = await setup({ emergency: EMERGENCY });
    expect(await handleEmergencyKeypress(deps, IDS, '5')).toContain('Please call Tan Mei Ling or 995 for an SCDF ambulance');
    expect(await handleEmergencyKeypress(deps, IDS, undefined)).toContain('<Hangup/>');
  });
});
