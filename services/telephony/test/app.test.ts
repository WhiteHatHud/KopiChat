import { buildAlertDedupKey } from '@kopichat/core';
import { hashOutboxKey, type OutboxEntry } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { createTelephonyServer } from '../src/app.js';
import { signTwilioWebhook } from '../src/twilio.js';
import { AUTH_TOKEN, BASE_URL, FakeVerifier, makeDeps, NOW, resident, retryable } from './fixtures.js';

function setup() {
  const ctx = makeDeps();
  const app = createTelephonyServer({ ...ctx.deps, verifier: new FakeVerifier(), twilioAuthToken: AUTH_TOKEN });
  return { ...ctx, app };
}

const auth = { authorization: 'Bearer good' };
const INPUT = { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 };

function twilioPost(path: string, params: Record<string, string>, signWith = AUTH_TOKEN) {
  return {
    method: 'POST' as const,
    url: path,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': signTwilioWebhook(signWith, `${BASE_URL}${path}`, params),
    },
    payload: new URLSearchParams(params).toString(),
  };
}

describe('telephony routes', () => {
  it('serves a health check without auth', async () => {
    const { app } = setup();
    expect((await app.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toEqual({ ok: true });
  });

  it('requires a trusted Google OIDC caller for task endpoints', async () => {
    const { app, telephony } = setup();
    for (const url of ['/tasks/dispatch', '/tasks/place-call']) {
      expect((await app.inject({ method: 'POST', url, payload: INPUT })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url, payload: INPUT, headers: { authorization: 'Bearer bad' } })).statusCode).toBe(403);
    }
    expect(telephony.calls).toHaveLength(0);
  });

  it('dispatches due calls, returning 500 when some could not be queued', async () => {
    const { app, store, queue } = setup();
    await store.createResident(resident('res-1'));
    const ok = await app.inject({ method: 'POST', url: '/tasks/dispatch', headers: auth });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ enqueued: 1 });
    await store.createResident(resident('res-2'));
    queue.failFor.add('res-2');
    expect((await app.inject({ method: 'POST', url: '/tasks/dispatch', headers: auth })).statusCode).toBe(500);
  });

  it('places a call from a task', async () => {
    const { app, store } = setup();
    await store.createResident(resident('res-1'));
    const res = await app.inject({ method: 'POST', url: '/tasks/place-call', headers: auth, payload: INPUT });
    expect(res.statusCode).toBe(200);
    expect(res.json().outcome).toBe('placed');
  });

  it('acknowledges malformed tasks so they are not retried forever', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'POST', url: '/tasks/place-call', headers: auth, payload: { residentId: 'x' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'rejected' });
  });

  it('returns 503 for temporary failures and passes the Cloud Tasks retry count through', async () => {
    const { app, store, telephony } = setup();
    await store.createResident(resident('res-1'));
    telephony.failWith(retryable());
    const first = await app.inject({ method: 'POST', url: '/tasks/place-call', headers: auth, payload: INPUT });
    expect(first.statusCode).toBe(503);
    const last = await app.inject({
      method: 'POST',
      url: '/tasks/place-call',
      headers: { ...auth, 'x-cloudtasks-taskretrycount': '3' },
      payload: INPUT,
    });
    expect(last.statusCode).toBe(200);
    expect(last.json()).toEqual({ outcome: 'failed', retryScheduled: true });
  });

  it('accepts signed Twilio status callbacks and rejects unsigned ones', async () => {
    const { app, store } = setup();
    await store.createResident(resident('res-1'));
    const placed = (await app.inject({ method: 'POST', url: '/tasks/place-call', headers: auth, payload: INPUT })).json();
    const path = '/twilio/status?residentId=res-1&callId=2026-10-02-0';
    const params = { CallSid: placed.providerCallId, CallStatus: 'completed', CallDuration: '200' };

    expect((await app.inject(twilioPost(path, params, 'wrong-token'))).statusCode).toBe(403);
    expect((await app.inject({ ...twilioPost(path, params), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode).toBe(403);
    expect((await store.getCall('res-1', '2026-10-02-0'))!.status).toBe('scheduled');

    expect((await app.inject(twilioPost(path, params))).statusCode).toBe(204);
    expect(await store.getCall('res-1', '2026-10-02-0')).toMatchObject({ status: 'completed', durationSec: 200 });
  });

  it('validates callback identifiers', async () => {
    const { app } = setup();
    expect((await app.inject(twilioPost('/twilio/status?residentId=res-1', { CallStatus: 'completed' }))).statusCode).toBe(400);
    expect((await app.inject(twilioPost('/twilio/status?residentId=res-1&callId=nope', { CallStatus: 'completed' }))).statusCode).toBe(404);
  });

  it('hides internal errors', async () => {
    const { app, store } = setup();
    store.listActiveResidents = async () => Promise.reject(new Error('firestore exploded'));
    const res = await app.inject({ method: 'POST', url: '/tasks/dispatch', headers: auth });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Internal error' });
  });

  it('passes through client errors from the framework', async () => {
    const { app } = setup();
    const res = await app.inject({ method: 'POST', url: '/tasks/place-call', headers: { ...auth, 'content-type': 'application/json' }, payload: '{bad json' });
    expect(res.statusCode).toBe(400);
  });
});

describe('notification delivery reports', () => {
  const SID = 'SM0123456789abcdef0123456789abcdef';

  async function withSentSms() {
    const ctx = setup();
    const key = buildAlertDedupKey('case-1', 'emergency', 'family', 'sms', '+6591230002');
    const e: OutboxEntry = {
      id: hashOutboxKey(key),
      idempotencyKey: key,
      caseId: 'case-1',
      orgId: 'org-1',
      residentId: 'res-1',
      urgency: 'emergency',
      recipient: 'family',
      channel: 'sms',
      address: '+6591230002',
      subject: 's',
      body: 'b',
      priority: 'immediate',
      status: 'sent',
      attempts: 1,
      createdAt: NOW.toISOString(),
      sentAt: NOW.toISOString(),
      providerId: SID,
    };
    await ctx.store.enqueueOutbox([e]);
    return { ...ctx, e, path: `/twilio/delivery-status?outboxId=${e.id}` };
  }

  it('records a signed report and ignores a late "sent" after "undelivered"', async () => {
    const { app, store, e, path } = await withSentSms();
    const undelivered = { MessageSid: SID, MessageStatus: 'undelivered', ErrorCode: '30007', To: '+6591230002' };
    expect((await app.inject(twilioPost(path, undelivered))).statusCode).toBe(204);
    expect((await app.inject(twilioPost(path, { MessageSid: SID, MessageStatus: 'sent' }))).statusCode).toBe(204);
    expect((await store.getOutbox(e.id))!.delivery).toEqual({ status: 'undelivered', errorCode: '30007', at: NOW.toISOString() });
  });

  it('records the outcome of a voice alert call', async () => {
    const { app, store, e } = await withSentSms();
    const CA = 'CA0123456789abcdef0123456789abcdef';
    await store.updateOutbox(e.id, (x) => ({ ...x, channel: 'voice', providerId: CA }));
    const res = await app.inject(twilioPost(`/twilio/delivery-status?outboxId=${e.id}`, { CallSid: CA, CallStatus: 'no-answer' }));
    expect(res.statusCode).toBe(204);
    expect((await store.getOutbox(e.id))!.delivery?.status).toBe('no_answer');
  });

  it('rejects unsigned, re-targeted and malformed reports', async () => {
    const { app, store, e, path } = await withSentSms();
    const params = { MessageSid: SID, MessageStatus: 'delivered' };
    expect((await app.inject(twilioPost(path, params, 'wrong-token'))).statusCode).toBe(403);
    // A signature for one entry cannot be replayed against another.
    const other = `/twilio/delivery-status?outboxId=${'b'.repeat(64)}`;
    expect((await app.inject({ ...twilioPost(path, params), url: other })).statusCode).toBe(403);
    expect((await app.inject(twilioPost('/twilio/delivery-status?outboxId=nope', params))).statusCode).toBe(400);
    expect((await app.inject(twilioPost(path, { MessageSid: SID, MessageStatus: 'mystery' }))).statusCode).toBe(400);
    expect((await store.getOutbox(e.id))!.delivery).toBeUndefined();
  });
});

describe('emergency routes', () => {
  const IDS = { residentId: 'res-1', callId: '2026-10-02-0' };
  const qs = 'residentId=res-1&callId=2026-10-02-0';

  async function withEmergency() {
    const ctx = setup();
    await ctx.store.createResident(resident('res-1', { family: { name: 'Grace Tan', sms: '+6591230002' } }));
    await ctx.store.createCallIfAbsent({
      id: IDS.callId,
      residentId: 'res-1',
      source: 'live',
      status: 'in_progress',
      channel: 'pstn',
      startedAt: '2026-10-02T02:00:00.000Z',
      analysisPending: false,
      createdAt: '2026-10-02T02:00:00.000Z',
      emergency: { at: '2026-10-02T02:02:00.000Z', caseId: 'case-1', quote: 'help' },
    });
    return ctx;
  }

  it('runs the emergency transfer task for trusted callers only', async () => {
    const { app, telephony } = await withEmergency();
    expect((await app.inject({ method: 'POST', url: '/tasks/emergency-transfer', payload: IDS })).statusCode).toBe(403);
    const bad = await app.inject({ method: 'POST', url: '/tasks/emergency-transfer', headers: auth, payload: { residentId: '../x' } });
    expect(bad.json()).toEqual({ outcome: 'rejected' });
    const ok = await app.inject({ method: 'POST', url: '/tasks/emergency-transfer', headers: auth, payload: IDS });
    expect(ok.statusCode).toBe(200);
    expect(telephony.calls).toHaveLength(2);
  });

  it('asks Cloud Tasks to retry when a leg fails temporarily', async () => {
    const { app, telephony } = await withEmergency();
    telephony.failWith(retryable());
    expect((await app.inject({ method: 'POST', url: '/tasks/emergency-transfer', headers: auth, payload: IDS })).statusCode).toBe(503);
  });

  it('passes the attempt id in the after-stream URL to the handler', async () => {
    const { app, store } = setup();
    await store.createResident(resident('res-1'));
    await store.createCallIfAbsent({
      id: '2026-10-02-0', residentId: 'res-1', source: 'live', status: 'in_progress', channel: 'pstn', startedAt: NOW.toISOString(),
      analysisPending: false, createdAt: NOW.toISOString(), providerCallId: 'CA1', streams: 1,
      connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() },
      conversation: { endedBy: 'agent', at: NOW.toISOString(), stream: 1, attemptId: 'att-1' },
    });
    const ok = await app.inject(twilioPost('/twilio/after-stream?residentId=res-1&callId=2026-10-02-0&attempt=att-1', { CallSid: 'CA1' }));
    expect(ok.body).toBe('<Response><Hangup/></Response>');
    // An attempt id with unsafe characters is read as no attempt id at all.
    const junk = await app.inject(twilioPost('/twilio/after-stream?residentId=res-1&callId=2026-10-02-0&attempt=%3Cx%3E', { CallSid: 'CA1' }));
    expect(junk.body).toBe('<Response><Hangup/></Response>');
  });

  it('serves signed TwiML for after-stream, alert responses and hold', async () => {
    const { app } = await withEmergency();
    const after = await app.inject(twilioPost(`/twilio/after-stream?${qs}`, { CallSid: 'CA1' }));
    expect(after.headers['content-type']).toContain('text/xml');
    expect(after.body).toContain('<Conference');
    expect((await app.inject(twilioPost('/twilio/after-stream', {}))).body).toBe('<Response><Hangup/></Response>');

    const join = await app.inject(twilioPost(`/twilio/alert-response?${qs}`, { Digits: '1' }));
    expect(join.body).toContain('Connecting you to Tan Mei Ling now.');
    expect((await app.inject(twilioPost('/twilio/alert-response', { Digits: '1' }))).body).toBe('<Response><Hangup/></Response>');

    expect((await app.inject(twilioPost('/twilio/hold', {}))).body).toContain('<Pause');
    expect((await app.inject(twilioPost(`/twilio/hold?${qs}`, {}))).body).toContain(`/twilio/hold?${qs.replace(/&/g, '&amp;')}</Redirect>`);
  });

  it('does not write phone numbers into the logs of an emergency transfer', async () => {
    const lines: string[] = [];
    const { deps, store, telephony } = await withEmergency();
    const app = createTelephonyServer({
      ...deps,
      verifier: new FakeVerifier(),
      twilioAuthToken: AUTH_TOKEN,
      logger: { level: 'info', stream: { write: (l: string) => void lines.push(l) } },
    });
    telephony.failWith(new Error('Twilio 400: Account not authorized to call +6591230123'));
    await app.inject({ method: 'POST', url: '/tasks/emergency-transfer', headers: auth, payload: IDS });
    expect(await store.getCall('res-1', IDS.callId)).toBeTruthy();
    const logged = lines.join('');
    expect(logged).toContain('emergency transfer');
    expect(logged).not.toMatch(/\+\d{8,}/);
    expect(logged).toContain('+65 •••• 0123');
  });

  it('rejects unsigned TwiML requests', async () => {
    const { app } = await withEmergency();
    for (const path of [`/twilio/after-stream?${qs}`, `/twilio/alert-response?${qs}`, '/twilio/hold']) {
      expect((await app.inject(twilioPost(path, {}, 'wrong'))).statusCode).toBe(403);
    }
  });
});

describe('after-stream when the store misbehaves', () => {
  const PATH = '/twilio/after-stream?residentId=res-1&callId=2026-10-02-0&attempt=att-1';
  const never = () => new Promise<never>(() => {});
  const EMERGENCY = { at: NOW.toISOString(), caseId: 'case-1' };

  async function fresh(withEmergency = false) {
    const ctx = makeDeps({ voiceStreamUrl: 'wss://gw.example/twilio/stream' });
    ctx.deps.afterStreamDeadlineMs = 40;
    ctx.deps.sleep = async () => {};
    await ctx.store.createResident(resident('res-1'));
    await ctx.store.createCallIfAbsent({
      id: '2026-10-02-0', residentId: 'res-1', source: 'live', status: 'in_progress', channel: 'pstn', startedAt: NOW.toISOString(),
      analysisPending: false, createdAt: NOW.toISOString(), providerCallId: 'CA1', streams: 1, streamToken: 'tok', attempt: 0, localDate: '2026-10-02',
      connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() },
      conversation: { endedBy: 'stream_dropped', at: NOW.toISOString(), stream: 1, attemptId: 'att-1' },
      ...(withEmergency ? { emergency: EMERGENCY } : {}),
    });
    const app = createTelephonyServer({ ...ctx.deps, verifier: new FakeVerifier(), twilioAuthToken: AUTH_TOKEN });
    return { ...ctx, app };
  }
  const post = (app: Awaited<ReturnType<typeof fresh>>['app'], path = PATH) => app.inject(twilioPost(path, { CallSid: 'CA1' }));
  const redirect = (body: string) => /<Redirect[^>]*>([^<]*)</.exec(body)?.[1]?.replace(/&amp;/g, '&');

  it('bridges the conference when the transaction saw the emergency but its commit never completes', async () => {
    const { app, store } = await fresh(true);
    const real = store.getCall.bind(store);
    let stale = true;
    store.getCall = async (r, c) => {
      const rec = await real(r, c);
      if (stale && rec) {
        stale = false;
        const { emergency: _e, ...rest } = rec;
        return rest;
      }
      return rec;
    };
    const update = store.updateCall.bind(store);
    store.updateCall = ((r: string, c: string, fn: Parameters<typeof update>[2]) => {
      void update(r, c, fn);
      return never();
    }) as typeof update;
    const res = await post(app, `${PATH}&deferred=2`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Conference');
  });

  it('bridges the conference when the transaction saw the emergency and then rejects', async () => {
    const { app, store } = await fresh(true);
    const real = store.getCall.bind(store);
    let stale = true;
    store.getCall = async (r, c) => {
      const rec = await real(r, c);
      if (stale && rec) {
        stale = false;
        const { emergency: _e, ...rest } = rec;
        return rest;
      }
      return rec;
    };
    store.updateCall = (async (r: string, c: string, fn: (x: never) => unknown) => {
      fn((await real(r, c)) as never);
      throw new Error('commit failed');
    }) as typeof store.updateCall;
    const res = await post(app, `${PATH}&deferred=2`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Conference');
  });

  it('defers, rather than returning 500, when a read rejects', async () => {
    const { app, store } = await fresh();
    store.getCall = async () => {
      throw new Error('unavailable');
    };
    const res = await post(app);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<Pause');
    expect(redirect(res.body)).toContain('deferred=1');
    expect(redirect(res.body)).toContain('attempt=att-1');
  });

  it('logs a rejected read as a store error with its code, never its message', async () => {
    const ctx = await fresh();
    const seen: unknown[] = [];
    const lines: string[] = [];
    const stream = { write: (l: string) => void lines.push(l) };
    const app = createTelephonyServer({
      ...ctx.deps,
      onDiagnostic: (d) => void seen.push(d),
      verifier: new FakeVerifier(),
      twilioAuthToken: AUTH_TOKEN,
      logger: { level: 'warn', stream } as never,
    });
    ctx.store.getCall = async () => {
      throw Object.assign(new Error('permission denied for +6591234567'), { code: 7 });
    };
    expect((await post(app)).statusCode).toBe(200);
    expect(seen).toEqual([{ reason: 'store_error', step: 'first_read', code: 'PERMISSION_DENIED' }]);
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => /after-stream could not/.test(String(l.msg)));
    expect(logged).toMatchObject({ residentId: 'res-1', callId: '2026-10-02-0', reason: 'store_error', step: 'first_read', code: 'PERMISSION_DENIED' });
    expect(lines.join('')).not.toMatch(/6591234567|\+65/);
  });

  it('says a failed retry enqueue is a queue failure, not a failure to read or write the call', async () => {
    const ctx = await fresh();
    ctx.deps.afterStreamDeadlineMs = 1000;
    await ctx.store.updateCall('res-1', '2026-10-02-0', (c) => ({
      ...c,
      streams: 3,
      connection: { attempts: 3, currentId: 'att-3', admittedId: 'att-3', reservedAt: NOW.toISOString() },
      conversation: { endedBy: 'gateway_error', at: NOW.toISOString(), stream: 3, attemptId: 'att-3' },
    }));
    ctx.queue.enqueue = () => Promise.reject(Object.assign(new Error('refused +6591234567'), { code: 14 }));
    const lines: string[] = [];
    const app = createTelephonyServer({ ...ctx.deps, verifier: new FakeVerifier(), twilioAuthToken: AUTH_TOKEN, logger: { level: 'warn', stream: { write: (l: string) => void lines.push(l) } } as never });
    const res = await post(app, '/twilio/after-stream?residentId=res-1&callId=2026-10-02-0&attempt=att-3');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('technical problem');
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.step === 'retry_enqueue');
    expect(logged).toMatchObject({ reason: 'queue_error', code: 'UNAVAILABLE', msg: 'after-stream could not queue the retry' });
    expect(lines.join('')).not.toMatch(/6591234567/);
  });

  it('uses store wording when reading the resident for the retry fails', async () => {
    const ctx = await fresh();
    ctx.deps.afterStreamDeadlineMs = 1000;
    await ctx.store.updateCall('res-1', '2026-10-02-0', (c) => ({
      ...c,
      streams: 3,
      connection: { attempts: 3, currentId: 'att-3', admittedId: 'att-3', reservedAt: NOW.toISOString() },
      conversation: { endedBy: 'gateway_error', at: NOW.toISOString(), stream: 3, attemptId: 'att-3' },
    }));
    const real = ctx.store.getResident.bind(ctx.store);
    let reads = 0;
    ctx.store.getResident = (id) => (++reads === 1 ? real(id) : Promise.reject(Object.assign(new Error('x'), { code: 14 })));
    const lines: string[] = [];
    const app = createTelephonyServer({ ...ctx.deps, verifier: new FakeVerifier(), twilioAuthToken: AUTH_TOKEN, logger: { level: 'warn', stream: { write: (l: string) => void lines.push(l) } } as never });
    await post(app, '/twilio/after-stream?residentId=res-1&callId=2026-10-02-0&attempt=att-3');
    const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.step === 'retry_prepare');
    expect(logged).toMatchObject({ reason: 'store_error', code: 'UNAVAILABLE' });
    expect(String(logged!.msg)).toMatch(/resident for the retry/);
  });

  it('defers when the resident read rejects, and when the transaction rejects', async () => {
    const a = await fresh();
    a.store.getResident = async () => {
      throw new Error('unavailable');
    };
    expect(redirect((await post(a.app)).body)).toContain('deferred=1');
    const b = await fresh();
    b.store.updateCall = async () => {
      throw new Error('aborted');
    };
    const res = await post(b.app);
    expect(res.statusCode).toBe(200);
    expect(redirect(res.body)).toContain('deferred=1');
    expect(b.queue.tasks).toHaveLength(0);
  });

  it('gives the no-promise apology after the last deferral, and reads a bad deferred count as none', async () => {
    const { app, store } = await fresh();
    store.getCall = async () => {
      throw new Error('unavailable');
    };
    const last = await post(app, `${PATH}&deferred=2`);
    expect(last.body).toContain('technical problem');
    expect(last.body).not.toContain('<Redirect');
    for (const bad of ['9', '-1', 'x', '1.5', '']) {
      expect(redirect((await post(app, `${PATH}&deferred=${bad}`)).body)).toContain('deferred=1');
    }
  });
});
