import type { CallRecord } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { createTelephonyServer } from '../src/app.js';
import { handleEmergencyKeypress, initiateEmergencyBridge } from '../src/bridge.js';
import { AUTH_TOKEN, BASE_URL, FakeVerifier, makeDeps, NOW, resident } from './fixtures.js';
import { signTwilioWebhook, TelephonyError } from '../src/twilio.js';

const IDS = { residentId: 'res-1', callId: '2026-10-02-0' };
const FAMILY_SID = 'CA-family-1';
const STAFF_SID = 'CA-staff-1';
const QUERY = 'residentId=res-1&callId=2026-10-02-0';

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
    emergency: { at: NOW.toISOString(), caseId: 'case-1' },
    ...overrides,
  };
}

async function setup() {
  const ctx = makeDeps({ voiceStreamUrl: 'wss://gw.example/twilio/stream' });
  await ctx.store.createResident(resident('res-1', { family: { name: 'Grace Tan', sms: '+6591230002' } }));
  await ctx.store.createCallIfAbsent(callDoc());
  const sids: Record<string, string> = { '+6591230002': FAMILY_SID, '+6561230000': STAFF_SID };
  ctx.telephony.next = async (req) => ({ providerCallId: sids[req.to]! });
  const app = createTelephonyServer({ ...ctx.deps, verifier: new FakeVerifier(), twilioAuthToken: AUTH_TOKEN });
  return { ...ctx, app };
}

function twilioPost(path: string, params: Record<string, string>, signWith = AUTH_TOKEN) {
  return {
    method: 'POST' as const,
    url: path,
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signTwilioWebhook(signWith, `${BASE_URL}${path}`, params) },
    payload: new URLSearchParams(params).toString(),
  };
}

const legs = async (ctx: Awaited<ReturnType<typeof setup>>) => (await ctx.store.getCall('res-1', IDS.callId))!.emergency!.legs!;
const leg = async (ctx: Awaited<ReturnType<typeof setup>>, recipient: 'family' | 'staff') => (await legs(ctx)).find((l) => l.recipient === recipient)!;
/** The attempt id the dial request carried, which Twilio sends back in the callback URL. */
const attemptOf = (ctx: Awaited<ReturnType<typeof setup>>, to: string) => new URL(ctx.telephony.calls.filter((c) => c.to === to).at(-1)!.statusCallbackUrl!).searchParams.get('attempt')!;
const TO = { family: '+6591230002', staff: '+6561230000' } as const;
const callbackPath = (ctx: Awaited<ReturnType<typeof setup>>, recipient: 'family' | 'staff', attempt = attemptOf(ctx, TO[recipient])) =>
  `/twilio/leg-status?${QUERY}&leg=${recipient}&attempt=${encodeURIComponent(attempt)}`;
const status = (ctx: Awaited<ReturnType<typeof setup>>, recipient: string, sid: string, CallStatus: string, extra: Record<string, string> = {}, attempt?: string) =>
  ctx.app.inject(twilioPost(recipient === 'family' || recipient === 'staff' ? callbackPath(ctx, recipient, attempt) : `/twilio/leg-status?${QUERY}&leg=${recipient}&attempt=x`, { CallSid: sid, CallStatus, ...extra }));

describe('emergency alert call outcomes (D3, record-only)', () => {
  it('records the provider accepting each leg, with the id Twilio returned', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    expect(await legs(ctx)).toEqual([
      { recipient: 'family', to: '+6591230002', attemptId: attemptOf(ctx, TO.family), providerCallId: FAMILY_SID, outcome: 'accepted', acceptedAt: NOW.toISOString(), outcomeAt: NOW.toISOString() },
      { recipient: 'staff', to: '+6561230000', attemptId: attemptOf(ctx, TO.staff), providerCallId: STAFF_SID, outcome: 'accepted', acceptedAt: NOW.toISOString(), outcomeAt: NOW.toISOString() },
    ]);
  });

  it('records ringing then answered on the leg the callback is about, and no other', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    expect((await status(ctx, 'family', FAMILY_SID, 'ringing')).statusCode).toBe(204);
    expect((await status(ctx, 'family', FAMILY_SID, 'in-progress')).statusCode).toBe(204);
    expect(await leg(ctx, 'family')).toMatchObject({ outcome: 'answered', ringingAt: expect.any(String), answeredAt: expect.any(String) });
    expect(await leg(ctx, 'staff')).toMatchObject({ outcome: 'accepted' });
    expect(await leg(ctx, 'staff')).not.toHaveProperty('ringingAt');
  });

  it.each([
    ['no-answer', 'no_answer'],
    ['busy', 'busy'],
    ['failed', 'failed'],
    ['canceled', 'canceled'],
    ['completed', 'completed'],
  ])('records Twilio %s as %s', async (twilio, outcome) => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await status(ctx, 'staff', STAFF_SID, twilio);
    expect(await leg(ctx, 'staff')).toMatchObject({ outcome, endedAt: expect.any(String) });
  });

  it('keeps the error code Twilio gave for a failed call', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await status(ctx, 'family', FAMILY_SID, 'failed', { ErrorCode: '30003' });
    expect(await leg(ctx, 'family')).toMatchObject({ outcome: 'failed', errorCode: '30003' });
  });

  it('never overwrites a final state, and never moves backwards', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await status(ctx, 'family', FAMILY_SID, 'no-answer');
    const final = await leg(ctx, 'family');
    for (const late of ['ringing', 'in-progress', 'completed', 'failed', 'queued']) await status(ctx, 'family', FAMILY_SID, late);
    expect(await leg(ctx, 'family')).toEqual(final);

    await status(ctx, 'staff', STAFF_SID, 'in-progress');
    await status(ctx, 'staff', STAFF_SID, 'ringing');
    await status(ctx, 'staff', STAFF_SID, 'queued');
    expect(await leg(ctx, 'staff')).toMatchObject({ outcome: 'answered' });
    await status(ctx, 'staff', STAFF_SID, 'completed');
    expect(await leg(ctx, 'staff')).toMatchObject({ outcome: 'completed', answeredAt: expect.any(String) });
  });

  it('ignores a callback that names a different Twilio call', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    const before = await legs(ctx);
    expect((await status(ctx, 'family', STAFF_SID, 'in-progress')).statusCode).toBe(204);
    expect((await status(ctx, 'family', 'CA-someone-else', 'failed')).statusCode).toBe(204);
    expect(await legs(ctx)).toEqual(before);
  });

  it('ignores unknown statuses, unknown legs and unknown calls without failing the callback', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    const before = await legs(ctx);
    expect((await status(ctx, 'family', FAMILY_SID, 'something-new')).statusCode).toBe(204);
    expect((await status(ctx, 'neighbour', FAMILY_SID, 'ringing')).statusCode).toBe(204);
    expect(await legs(ctx)).toEqual(before);
    const res = await ctx.app.inject(twilioPost('/twilio/leg-status?residentId=res-1&callId=other&leg=family', { CallSid: FAMILY_SID, CallStatus: 'ringing' }));
    expect(res.statusCode).toBe(404);
  });

  it('rejects an unsigned or wrongly signed callback and records nothing', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    const before = await legs(ctx);
    const path = callbackPath(ctx, 'family');
    const params = { CallSid: FAMILY_SID, CallStatus: 'in-progress' };
    expect((await ctx.app.inject(twilioPost(path, params, 'wrong-token'))).statusCode).toBe(403);
    expect((await ctx.app.inject({ ...twilioPost(path, params), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode).toBe(403);
    expect(await legs(ctx)).toEqual(before);
    expect((await ctx.app.inject(twilioPost(`/twilio/leg-status?residentId=res-1&leg=family`, params))).statusCode).toBe(400);
  });

  it('keeps a status that arrived before the transfer had finished recording its legs', async () => {
    const ctx = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ctx.telephony.next = async (req) => {
      await gate;
      return { providerCallId: req.to === '+6591230002' ? FAMILY_SID : STAFF_SID };
    };
    const transfer = initiateEmergencyBridge(ctx.deps, IDS);
    await new Promise((r) => setTimeout(r, 5));
    // Twilio has the call and calls back before placeCall's reply has been written down.
    await status(ctx, 'family', FAMILY_SID, 'ringing');
    release();
    await transfer;
    expect(await leg(ctx, 'family')).toMatchObject({ providerCallId: FAMILY_SID, outcome: 'ringing', acceptedAt: expect.any(String), ringingAt: expect.any(String) });
  });

  it('does not wait for any callback: the transfer finishes with every leg only accepted', async () => {
    const ctx = await setup();
    const result = await initiateEmergencyBridge(ctx.deps, IDS);
    expect(result.outcome).toBe('placed');
    expect((await legs(ctx)).every((l) => l.outcome === 'accepted')).toBe(true);
  });
});

describe('one dial attempt per claim (at-least-once, best-effort)', () => {
  const claim = (attemptId: string, extra: Record<string, unknown> = {}) => ({ recipient: 'family' as const, to: TO.family, claimedAt: NOW.toISOString(), attemptId, ...extra });

  it('ignores a delayed callback from an earlier attempt once the leg has been claimed again', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    const first = attemptOf(ctx, TO.family);
    // The first attempt's claim is lost and a retry takes the leg over; its dial is the one that counts.
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({
      ...c,
      emergency: { ...c.emergency!, legs: c.emergency!.legs!.map((l) => (l.recipient === 'family' ? claim('attempt-2') : l)) },
    }));
    const before = await legs(ctx);
    expect((await status(ctx, 'family', FAMILY_SID, 'no-answer', {}, first)).statusCode).toBe(204);
    expect((await status(ctx, 'family', 'CA-anything', 'ringing', {}, first)).statusCode).toBe(204);
    expect(await legs(ctx)).toEqual(before);
  });

  it('ignores a callback with no attempt id, or the wrong one, for a leg that has an attempt', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    const before = await legs(ctx);
    const noAttempt = `/twilio/leg-status?${QUERY}&leg=family`;
    expect((await ctx.app.inject(twilioPost(noAttempt, { CallSid: FAMILY_SID, CallStatus: 'failed' }))).statusCode).toBe(204);
    expect((await status(ctx, 'family', FAMILY_SID, 'failed', {}, 'not-the-attempt')).statusCode).toBe(204);
    expect(await legs(ctx)).toEqual(before);
  });

  it('does not bind a callback SID to a leg that has not been dialled by that attempt', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({
      ...c,
      emergency: { ...c.emergency!, legs: c.emergency!.legs!.map((l) => (l.recipient === 'family' ? claim('attempt-2') : l)) },
    }));
    await status(ctx, 'family', 'CA-stranger', 'in-progress', {}, 'attempt-1');
    expect((await leg(ctx, 'family')).providerCallId).toBeUndefined();
  });

  it('records a callback on the new leg when the recipient’s number changed between attempts', async () => {
    const ctx = await setup();
    ctx.telephony.next = async (req) => (req.to === TO.family ? Promise.reject(new TelephonyError('Twilio 503', true)) : { providerCallId: STAFF_SID });
    expect((await initiateEmergencyBridge(ctx.deps, IDS)).outcome).toBe('retry_later');
    await ctx.store.updateResident('res-1', (r) => ({ ...r, family: { ...r.family!, sms: '+6591230009' } }));
    ctx.telephony.next = async () => ({ providerCallId: 'CA-new-family' });
    await initiateEmergencyBridge(ctx.deps, IDS);
    const before = await legs(ctx);
    expect(before.filter((l) => l.recipient === 'family')).toHaveLength(2);
    const attempt = attemptOf(ctx, '+6591230009');
    expect((await status(ctx, 'family', 'CA-new-family', 'in-progress', {}, attempt)).statusCode).toBe(204);
    const after = await legs(ctx);
    expect(after.find((l) => l.to === '+6591230009')).toMatchObject({ outcome: 'answered', providerCallId: 'CA-new-family' });
    expect(after.find((l) => l.to === TO.family)).toEqual(before.find((l) => l.to === TO.family));
  });

  it('keeps a newer claim when a stale attempt finishes dialling, and does not take over its SID', async () => {
    const ctx = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ctx.telephony.next = async (req) => {
      await gate;
      return { providerCallId: `CA-stale-${req.to}` };
    };
    const stale = initiateEmergencyBridge(ctx.deps, IDS);
    await new Promise((r) => setTimeout(r, 5));
    // The stale attempt's claim has expired and another delivery has taken the family leg.
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({
      ...c,
      emergency: { ...c.emergency!, legs: c.emergency!.legs!.map((l) => (l.recipient === 'family' ? claim('attempt-2') : l)) },
    }));
    release();
    const result = await stale;
    expect(await leg(ctx, 'family')).toEqual(claim('attempt-2'));
    // The staff leg was still this attempt's, and is recorded.
    expect(await leg(ctx, 'staff')).toMatchObject({ providerCallId: 'CA-stale-+6561230000', outcome: 'accepted' });
    // It does not report a clean transfer while another delivery owns a leg.
    expect(result.outcome).toBe('retry_later');
  });
});

describe('acknowledgement is separate from answering', () => {
  it('records acknowledgedAt on the leg whose call pressed 1, and leaves answeredAt alone', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await status(ctx, 'family', FAMILY_SID, 'in-progress');
    const answeredAt = (await leg(ctx, 'family')).answeredAt;
    const xml = await handleEmergencyKeypress(ctx.deps, IDS, '1', FAMILY_SID);
    expect(xml).toContain('Connecting you to Tan Mei Ling now.');
    const family = await leg(ctx, 'family');
    expect(family.acknowledgedAt).toBe(NOW.toISOString());
    expect(family.answeredAt).toBe(answeredAt);
    expect(await leg(ctx, 'staff')).not.toHaveProperty('acknowledgedAt');
  });

  it('answering alone does not acknowledge', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await status(ctx, 'staff', STAFF_SID, 'in-progress');
    expect(await leg(ctx, 'staff')).not.toHaveProperty('acknowledgedAt');
  });

  it('records the press once, and not for other keys', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await handleEmergencyKeypress(ctx.deps, IDS, '5', STAFF_SID);
    expect(await leg(ctx, 'staff')).not.toHaveProperty('acknowledgedAt');
    await handleEmergencyKeypress(ctx.deps, IDS, '1', STAFF_SID);
    const first = (await leg(ctx, 'staff')).acknowledgedAt;
    ctx.clock.now = new Date(NOW.getTime() + 60_000);
    await handleEmergencyKeypress(ctx.deps, IDS, '1', STAFF_SID);
    expect((await leg(ctx, 'staff')).acknowledgedAt).toBe(first);
  });

  it('records the press for a call that has already ended, and still says so', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, status: 'completed' }));
    expect(await handleEmergencyKeypress(ctx.deps, IDS, '1', FAMILY_SID)).toContain('has already ended');
    expect((await leg(ctx, 'family')).acknowledgedAt).toBeDefined();
  });

  it('still connects if the press cannot be recorded', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    let writes = 0;
    ctx.store.updateCall = async () => {
      writes++;
      return Promise.reject(new Error('firestore unavailable'));
    };
    expect(await handleEmergencyKeypress(ctx.deps, IDS, '1', FAMILY_SID)).toContain('Connecting you to Tan Mei Ling now.');
    expect(writes).toBeGreaterThan(0);
  });

  it('connects promptly even when recording the press never completes', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    ctx.store.updateCall = () => new Promise(() => {});
    const started = Date.now();
    const xml = await handleEmergencyKeypress(ctx.deps, IDS, '1', FAMILY_SID);
    expect(xml).toContain('Connecting you to Tan Mei Ling now.');
    expect(Date.now() - started).toBeLessThan(3000);
  }, 10_000);

  it('decides again after the wait: a call that ended during the write is not connected', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    const real = ctx.store.updateCall.bind(ctx.store);
    ctx.store.updateCall = async (r, c, fn) => {
      const out = await real(r, c, fn);
      // The senior hangs up while the press is being recorded.
      await real(r, c, (x) => ({ ...x, status: 'completed', endedAt: NOW.toISOString() }));
      return out;
    };
    const xml = await handleEmergencyKeypress(ctx.deps, IDS, '1', FAMILY_SID);
    expect(xml).toContain('has already ended');
    expect(xml).not.toContain('<Conference');
  });

  it('does not accept a scheduled call that has no Twilio id of its own or no emergency record', async () => {
    const ctx = await setup();
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, status: 'scheduled', providerCallId: undefined }));
    expect(await handleEmergencyKeypress(ctx.deps, IDS, '1', FAMILY_SID)).toContain('has already ended');
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, status: 'scheduled', providerCallId: 'CA1', emergency: undefined }));
    expect(await handleEmergencyKeypress(ctx.deps, IDS, '1', FAMILY_SID)).toContain('has already ended');
  });

  it('passes the alert call id from the signed alert-response route', async () => {
    const ctx = await setup();
    await initiateEmergencyBridge(ctx.deps, IDS);
    const res = await ctx.app.inject(twilioPost(`/twilio/alert-response?${QUERY}`, { CallSid: STAFF_SID, Digits: '1' }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Connecting you to');
    expect((await leg(ctx, 'staff')).acknowledgedAt).toBeDefined();
  });
});

