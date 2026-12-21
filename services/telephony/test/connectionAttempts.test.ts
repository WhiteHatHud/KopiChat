import { logVoiceFailure } from '@kopichat/core';
import type { CallRecord } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { handlePostStreamTwiml, MAX_DEFERRALS, MAX_STREAMS, reserveConnectionAttempt } from '../src/bridge.js';
import { executeOutboundCall } from '../src/calls.js';
import { makeDeps, NOW, resident } from './fixtures.js';

const IDS = { residentId: 'res-1', callId: '2026-10-02-0' };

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
    connection: { attempts: 1, currentId: 'att-1', reservedAt: NOW.toISOString() },
    ...overrides,
  };
}

async function setup(call: Partial<CallRecord> = {}) {
  const ctx = makeDeps({ voiceStreamUrl: 'wss://gw.example/twilio/stream' });
  ctx.deps.sleep = async () => {};
  await ctx.store.createResident(resident('res-1'));
  await ctx.store.createCallIfAbsent(callDoc(call));
  return ctx;
}

const attemptIn = (xml: string) => /after-stream\?[^<]*attempt=([\w%.-]+)/.exec(xml.replace(/&amp;/g, '&'))?.[1];
const call = async (ctx: Awaited<ReturnType<typeof setup>>) => (await ctx.store.getCall('res-1', IDS.callId))!;

describe('ADR 0008 blocker 1: connections that never reach the gateway', () => {
  it('stops reconnecting after MAX_STREAMS attempts even though no stream was ever admitted', async () => {
    const ctx = await setup();
    let attempt: string | undefined = 'att-1';
    const outcomes: string[] = [];
    for (let i = 0; i < MAX_STREAMS + 2; i++) {
      const xml = await handlePostStreamTwiml(ctx.deps, IDS, attempt);
      outcomes.push(xml.includes('<Stream') ? 'connect' : xml.includes('technical problem') ? 'apology' : 'other');
      if (!xml.includes('<Stream')) break;
      attempt = attemptIn(xml);
    }
    expect(outcomes).toEqual(['connect', 'connect', 'apology']);
    expect((await call(ctx)).connection?.attempts).toBe(MAX_STREAMS);
    expect(ctx.queue.tasks).toHaveLength(1);
  });

  it('does not let another socket’s ending decide this attempt’s call flow', async () => {
    const ctx = await setup({
      streams: 1,
      connection: { attempts: 2, currentId: 'att-2', successorOf: 'att-1', admittedId: 'att-2', reservedAt: NOW.toISOString() },
      conversation: { endedBy: 'agent', at: NOW.toISOString(), stream: 2, attemptId: 'att-2' },
    });
    // A repeated request that follows attempt 1 is answered with the attempt that replaced it, not by attempt 2's ending.
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(xml).toContain('<Stream');
    expect(xml).toContain('name="attemptId" value="att-2"');
  });
});

const EMERGENCY = { at: NOW.toISOString(), caseId: 'case-1' };
const ended = (attemptId: string, endedBy: 'agent' | 'resident' | 'gateway_error' | 'stream_dropped', stream = 1) => ({ endedBy, at: NOW.toISOString(), stream, attemptId });

describe('reservation', () => {
  it('reserves the first attempt before the first TwiML and counts it', async () => {
    const ctx = makeDeps({ voiceStreamUrl: 'wss://gw.example/twilio/stream' });
    await ctx.store.createResident(resident('res-1'));
    const out = await executeOutboundCall(ctx.deps, { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 }, 0);
    expect(out.outcome).toBe('placed');
    const c = (await ctx.store.getCall('res-1', '2026-10-02-0'))!;
    expect(c.connection).toMatchObject({ attempts: 1 });
    expect(ctx.telephony.calls[0]!.twiml).toContain(`name="attemptId" value="${c.connection!.currentId}"`);
  });

  it('reuses an unadmitted first reservation when the placement is retried, and never one that was admitted', async () => {
    const ctx = await setup({ status: 'scheduled', providerCallId: undefined });
    const again = await reserveConnectionAttempt(ctx.deps, IDS, { reuseUnadmitted: true });
    expect(again).toEqual({ kind: 'reserved', attemptId: 'att-1', attempts: 1 });
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, connection: { ...c.connection!, admittedId: 'att-1' } }));
    const next = await reserveConnectionAttempt(ctx.deps, IDS, { reuseUnadmitted: true });
    expect(next).toMatchObject({ kind: 'reserved', attempts: 2 });
    expect((next as { attemptId: string }).attemptId).not.toBe('att-1');
  });

  it('is safe when the store runs the write again on a fresher record', async () => {
    const ctx = await setup();
    const real = ctx.store.updateCall.bind(ctx.store);
    ctx.store.updateCall = async (r, c, fn) => {
      // First run on a stale snapshot that the store then throws away, as a transaction retry does.
      fn((await ctx.store.getCall(r, c))!);
      await real(r, c, (x) => ({ ...x, connection: { ...x.connection!, attempts: 2, currentId: 'att-2', successorOf: 'att-1' } }));
      return real(r, c, fn);
    };
    const out = await reserveConnectionAttempt(ctx.deps, IDS, { after: 'att-2' });
    const stored = (await call(ctx)).connection!;
    expect(out).toMatchObject({ kind: 'reserved', attempts: 3 });
    expect(stored).toMatchObject({ attempts: 3, currentId: (out as { attemptId: string }).attemptId, successorOf: 'att-2' });
  });

  it.each([
    ['a completed call', { status: 'completed' as const }],
    ['a failed call', { status: 'failed' as const }],
    ['a call whose media expired', { mediaExpiredAt: NOW.toISOString() }],
  ])('refuses %s', async (_l, patch) => {
    const ctx = await setup(patch);
    expect(await reserveConnectionAttempt(ctx.deps, IDS)).toMatchObject({ kind: 'refused' });
    expect((await call(ctx)).connection).toMatchObject({ attempts: 1, currentId: 'att-1' });
  });
});

describe('after-stream requests', () => {
  it('uses this attempt’s own ending and hangs up for an intentional one', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'resident') });
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
  });

  it('reconnects after a drop, naming the next attempt, and counts it', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'stream_dropped') });
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    const stored = (await call(ctx)).connection!;
    expect(stored).toMatchObject({ attempts: 2, successorOf: 'att-1' });
    expect(xml).toContain(`name="attemptId" value="${stored.currentId}"`);
    expect(attemptIn(xml)).toBe(stored.currentId);
  });

  it('answers a repeated request the same way and reserves once', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'gateway_error') });
    const first = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    const second = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(second).toBe(first);
    expect((await call(ctx)).connection!.attempts).toBe(2);
  });

  it('repeats the apology and queues one retry only, at the limit', async () => {
    const ctx = await setup({ streams: 3, connection: { attempts: MAX_STREAMS, currentId: 'att-3', admittedId: 'att-3', reservedAt: NOW.toISOString() }, conversation: ended('att-3', 'stream_dropped', 3) });
    const a = await handlePostStreamTwiml(ctx.deps, IDS, 'att-3');
    const b = await handlePostStreamTwiml(ctx.deps, IDS, 'att-3');
    expect(a).toContain('technical problem');
    expect(b).toBe(a);
    expect(ctx.queue.tasks).toHaveLength(1);
  });

  it('hangs up without writing for an attempt that was left behind', async () => {
    const ctx = await setup({ connection: { attempts: 3, currentId: 'att-3', successorOf: 'att-2', reservedAt: NOW.toISOString() } });
    const before = await call(ctx);
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
    expect(await call(ctx)).toEqual(before);
  });

  it('does not use an earlier attempt’s ending for the current attempt', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 2, currentId: 'att-2', successorOf: 'att-1', admittedId: 'att-2', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'agent') });
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-2');
    expect(xml).toContain('<Stream');
  });

  it('waits for an admitted attempt’s ending to land, then uses it', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 3, currentId: 'att-3', successorOf: 'att-2', admittedId: 'att-3', reservedAt: NOW.toISOString() }, conversation: ended('att-2', 'gateway_error', 2) });
    let slept = 0;
    ctx.deps.sleep = async () => {
      if (++slept === 2) await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, conversation: ended('att-3', 'resident', 3) }));
    };
    // At the limit, the previous attempt's gateway_error would have meant the apology and a retry.
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-3')).toBe('<Response><Hangup/></Response>');
    expect(slept).toBe(2);
    expect(ctx.queue.tasks).toHaveLength(0);
  });

  it('stops waiting at the elapsed-time deadline even when every step is slow', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() } });
    let slept = 0;
    ctx.deps.sleep = async (ms) => {
      slept++;
      ctx.clock.now = new Date(ctx.clock.now.getTime() + ms + 700);
    };
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(slept).toBeLessThanOrEqual(3);
    expect(xml).toContain('<Stream');
  });

  it('does not wait the full time for an attempt the gateway never admitted', async () => {
    const ctx = await setup();
    let slept = 0;
    ctx.deps.sleep = async () => void slept++;
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(slept).toBe(1);
    expect(xml).toContain('<Stream');
  });

  it('bridges an emergency at once, even at the limit', async () => {
    const ctx = await setup({ emergency: EMERGENCY, connection: { attempts: MAX_STREAMS, currentId: 'att-3', reservedAt: NOW.toISOString() } });
    let slept = 0;
    ctx.deps.sleep = async () => void slept++;
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-3')).toContain('<Conference');
    expect(slept).toBe(0);
  });

  it.each([
    ['a completed call', { status: 'completed' as const }],
  ])('does not reconnect %s', async (_l, patch) => {
    const ctx = await setup({ ...patch, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'stream_dropped') });
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
    expect((await call(ctx)).connection!.attempts).toBe(1);
  });

  it('does not reconnect a live daily call whose media expired: it apologises and queues a fresh retry', async () => {
    const ctx = await setup({ mediaExpiredAt: NOW.toISOString(), streams: 1, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'stream_dropped') });
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(xml).not.toContain('<Stream');
    expect(xml).toContain('call you back');
    expect(ctx.queue.tasks).toHaveLength(1);
    expect((await call(ctx)).connection!.attempts).toBe(1);
    expect((await call(ctx)).failure).toMatchObject({ retryable: true });
  });

  it('does not reconnect for a senior whose call consent was withdrawn', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'stream_dropped') });
    await ctx.store.updateResident('res-1', (r) => ({ ...r, active: false }));
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
    expect((await call(ctx)).connection!.attempts).toBe(1);
  });

  it('reserves nothing while the breaker says the gateway is down, and apologises', async () => {
    const ctx = await setup({ streams: 1, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'stream_dropped') });
    await ctx.store.mutateGatewayBreaker((b) => logVoiceFailure(b, 'closed: 1008 Spend cap breached for project: projects/1 for service: aiplatform.googleapis.com', ctx.clock.now));
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(xml).toContain('isn&apos;t working');
    expect((await call(ctx)).connection!.attempts).toBe(1);
  });

  it('keeps the old behaviour for a call from before attempts and a URL without one', async () => {
    const ctx = await setup({ connection: undefined, streams: 1, conversation: { endedBy: 'gateway_error', at: NOW.toISOString() } });
    const xml = await handlePostStreamTwiml(ctx.deps, IDS);
    expect(xml).toContain('<Stream');
    // It is counted from here on, from the streams it had.
    expect((await call(ctx)).connection).toMatchObject({ attempts: 2 });
    const legacyEnded = await setup({ connection: undefined, streams: 1, conversation: { endedBy: 'agent', at: NOW.toISOString() } });
    expect(await handlePostStreamTwiml(legacyEnded.deps, IDS)).toBe('<Response><Hangup/></Response>');
  });
});

const SPEND_CAP = 'closed: 1008 Spend cap breached for project: projects/1 for service: aiplatform.googleapis.com';
const admitted = (attempts = 1, id = `att-${attempts}`, extra: Record<string, unknown> = {}) => ({
  streams: attempts,
  connection: { attempts, currentId: id, admittedId: id, reservedAt: NOW.toISOString(), ...extra },
});

/** Runs `commit` once, in the window between telephony's reads and its decision. */
function inTheWindow(ctx: Awaited<ReturnType<typeof setup>>, commit: () => Promise<void>) {
  let done = false;
  const getResident = ctx.store.getResident.bind(ctx.store);
  ctx.store.getResident = async (id) => {
    if (!done) {
      done = true;
      await commit();
    }
    return getResident(id);
  };
}

describe('the decision is taken on the record as it is when it is written', () => {
  it('hangs up when the current attempt committed an intentional ending in the window, and keeps the silence ending', async () => {
    const ctx = await setup(admitted(1));
    const silence = { endedBy: 'silent_after_greeting' as const, at: new Date(NOW.getTime() + 1000).toISOString(), stream: 1, attemptId: 'att-1', silenceAlertAttemptId: 'att-1', noResponseEscalated: true };
    inTheWindow(ctx, async () => void (await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, conversation: silence }))));
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
    const after = await call(ctx);
    expect(after.conversation).toEqual(silence);
    expect(after.connection).toMatchObject({ attempts: 1, currentId: 'att-1' });
  });

  it('bridges the conference, not the apology, when an emergency is recorded in the window at the limit', async () => {
    const ctx = await setup({ ...admitted(MAX_STREAMS), conversation: ended('att-3', 'stream_dropped', 3) });
    inTheWindow(ctx, async () => void (await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, emergency: EMERGENCY }))));
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-3');
    expect(xml).toContain('<Conference');
    expect((await call(ctx)).failure).toBeUndefined();
    expect(ctx.queue.tasks).toHaveLength(0);
  });

  it('hangs up, with no failure and no retry, when the breaker was down at the read but the call ended intentionally in the window', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    await ctx.store.mutateGatewayBreaker((b) => logVoiceFailure(b, SPEND_CAP, ctx.clock.now));
    const getBreaker = ctx.store.getGatewayBreaker.bind(ctx.store);
    ctx.store.getGatewayBreaker = async () => {
      const b = await getBreaker();
      await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, conversation: ended('att-1', 'agent') }));
      return b;
    };
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
    expect((await call(ctx)).failure).toBeUndefined();
    expect(ctx.queue.tasks).toHaveLength(0);
  });

  it('answers a repeated predecessor request with the successor’s connect, and never fails the successor’s live call, with the breaker down', async () => {
    const ctx = await setup({ ...admitted(2, 'att-2', { successorOf: 'att-1' }) });
    await ctx.store.mutateGatewayBreaker((b) => logVoiceFailure(b, SPEND_CAP, ctx.clock.now));
    const before = await call(ctx);
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(xml).toContain('name="attemptId" value="att-2"');
    expect(xml).not.toContain('technical problem');
    expect(await call(ctx)).toEqual(before);
    expect(ctx.queue.tasks).toHaveLength(0);
  });

  it('writes no failure and queues no retry for an attempt that was left behind', async () => {
    const ctx = await setup({ ...admitted(3, 'att-3', { successorOf: 'att-2' }) });
    await ctx.store.mutateGatewayBreaker((b) => logVoiceFailure(b, SPEND_CAP, ctx.clock.now));
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
    expect((await call(ctx)).failure).toBeUndefined();
    expect(ctx.queue.tasks).toHaveLength(0);
  });

  it('records the failure and queues a retry only for the attempt that owns the call', async () => {
    const ctx = await setup({ ...admitted(MAX_STREAMS), conversation: ended('att-3', 'gateway_error', 3) });
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-3');
    expect(xml).toContain('call you back');
    expect((await call(ctx)).failure).toMatchObject({ retryable: true });
    expect(ctx.queue.tasks).toHaveLength(1);
  });
});

describe('call from before attempts, and an older gateway', () => {
  const legacyCall = { connection: undefined, streams: 1, conversation: { endedBy: 'gateway_error' as const, at: NOW.toISOString() } };

  it('moves a legacy call onto attempts once: a replayed unstamped request gets the same answer', async () => {
    const ctx = await setup(legacyCall);
    const first = await handlePostStreamTwiml(ctx.deps, IDS);
    const stored = (await call(ctx)).connection!;
    expect(stored).toMatchObject({ attempts: 2, successorOf: 'legacy' });
    const second = await handlePostStreamTwiml(ctx.deps, IDS);
    expect(second).toBe(first);
    expect((await call(ctx)).connection).toEqual(stored);
  });

  it('ignores an unstamped request on a record that has attempts of its own', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    const before = await call(ctx);
    expect(await handlePostStreamTwiml(ctx.deps, IDS)).toBe('<Response><Hangup/></Response>');
    expect(await call(ctx)).toEqual(before);
  });

  const print = (e: { at: string; endedBy: string }) => `${e.at}|${e.endedBy}`;

  it('takes an unstamped ending that differs from the one present at reservation as the attempt’s, however the clocks differ', async () => {
    const before = { endedBy: 'stream_dropped' as const, at: new Date(NOW.getTime() + 9000).toISOString() };
    // The gateway's clock is behind telephony's: its ending is stamped earlier than the reservation.
    const behind = await setup({
      ...admitted(2, 'att-2', { successorOf: 'att-1', priorEnding: print(before) }),
      conversation: { endedBy: 'agent', at: new Date(NOW.getTime() - 5000).toISOString() },
    });
    expect(await handlePostStreamTwiml(behind.deps, IDS, 'att-2')).toBe('<Response><Hangup/></Response>');
    // And ahead of it.
    const ahead = await setup({
      ...admitted(2, 'att-2', { successorOf: 'att-1', priorEnding: print(before) }),
      conversation: { endedBy: 'agent', at: new Date(NOW.getTime() + 60000).toISOString() },
    });
    expect(await handlePostStreamTwiml(ahead.deps, IDS, 'att-2')).toBe('<Response><Hangup/></Response>');
  });

  it('never takes the ending that was already there at reservation for the new attempt, even when it is stamped later than the reservation', async () => {
    const old = { endedBy: 'agent' as const, at: new Date(NOW.getTime() + 9000).toISOString() };
    const ctx = await setup({
      ...admitted(2, 'att-2', { successorOf: 'att-1', priorEnding: print(old) }),
      conversation: old,
    });
    let sleeps = 0;
    ctx.deps.sleep = async () => void sleeps++;
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-2')).toContain('<Stream');
    expect(sleeps).toBeGreaterThan(0); // it waited for att-2's own ending, which has not come
  });

  it('records the ending it found when it reserves', async () => {
    const dropped = { endedBy: 'stream_dropped' as const, at: NOW.toISOString(), stream: 1, attemptId: 'att-1' };
    const ctx = await setup({ ...admitted(1), conversation: dropped });
    await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect((await call(ctx)).connection!.priorEnding).toBe(print(dropped));
  });
});

describe('one deadline bounds every dependency', () => {
  const never = () => new Promise<never>(() => {});
  const NO_PROMISE = 'technical problem';

  it.each([
    ['the first read', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getCall = never)],
    ['the resident read', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getResident = never)],
    ['the breaker read', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getGatewayBreaker = never)],
  ])('answers without a promise, once the deferrals are used, when %s never completes', async (_l, hang) => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    ctx.deps.afterStreamDeadlineMs = 40;
    hang(ctx);
    const started = Date.now();
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1', MAX_DEFERRALS);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(xml).toContain(NO_PROMISE);
    expect(xml).not.toContain('call you back');
    expect(ctx.queue.tasks).toHaveLength(0);
  });

  it('treats a decision write whose result is unknown as unknown, after the last deferral: no connect, no retry, no promise', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    ctx.deps.afterStreamDeadlineMs = 40;
    ctx.store.updateCall = never;
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1', MAX_DEFERRALS);
    expect(xml).toContain(NO_PROMISE);
    expect(xml).not.toContain('<Stream');
    expect(ctx.queue.tasks).toHaveLength(0);
  });
});

describe('placement', () => {
  it('does not place a call, or render a connect, when the first reservation is refused', async () => {
    const ctx = makeDeps({ voiceStreamUrl: 'wss://gw.example/twilio/stream' });
    await ctx.store.createResident(resident('res-1'));
    await ctx.store.createCallIfAbsent(callDoc({ status: 'scheduled', providerCallId: undefined, connection: undefined, mediaExpiredAt: NOW.toISOString() }));
    const out = await executeOutboundCall(ctx.deps, { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 }, 0);
    expect(out).toEqual({ outcome: 'skipped', reason: 'already_handled' });
    expect(ctx.telephony.calls).toHaveLength(0);
  });

  it('reserves nothing in the test-message mode, which has no stream', async () => {
    const ctx = makeDeps();
    await ctx.store.createResident(resident('res-1'));
    const out = await executeOutboundCall(ctx.deps, { residentId: 'res-1', localDate: '2026-10-02', attempt: 0 }, 0);
    expect(out.outcome).toBe('placed');
    expect((await ctx.store.getCall('res-1', '2026-10-02-0'))!.connection).toBeUndefined();
    expect(ctx.telephony.calls[0]!.twiml).not.toContain('<Stream');
  });
});


describe('an unknown state is never answered with a hang-up', () => {
  const never = () => new Promise<never>(() => {});
  const stallOnce = <T extends object>(o: T, name: keyof T) => {
    const real = (o[name] as unknown as (...a: unknown[]) => unknown).bind(o);
    let done = false;
    (o as Record<keyof T, unknown>)[name] = (...a: unknown[]) => (done ? real(...a) : ((done = true), never()));
  };
  const redirects = (xml: string) => /<Redirect[^>]*>([^<]*)<\/Redirect>/.exec(xml)?.[1]?.replace(/&amp;/g, '&');
  const deferredIn = (url: string | undefined) => Number(/deferred=(\d)/.exec(url ?? '')?.[1]);
  const reenter = (ctx: Awaited<ReturnType<typeof setup>>, xml: string, attempt = 'att-1') =>
    handlePostStreamTwiml(ctx.deps, IDS, attempt, deferredIn(redirects(xml)));

  it('defers when a read stalls, and bridges the conference when an emergency committed during the stall', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    ctx.deps.afterStreamDeadlineMs = 40;
    stallOnce(ctx.store, 'getResident');
    const first = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(first).toContain('<Pause');
    expect(first).not.toContain('<Hangup');
    expect(redirects(first)).toContain('/twilio/after-stream?');
    expect(redirects(first)).toContain('attempt=att-1');
    expect(deferredIn(redirects(first))).toBe(1);
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, emergency: EMERGENCY }));
    expect(await reenter(ctx, first)).toContain('<Conference');
    expect((await call(ctx)).failure).toBeUndefined();
  });

  it('defers when the first read stalls over an emergency that is already committed, then bridges it', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped'), emergency: EMERGENCY });
    ctx.deps.afterStreamDeadlineMs = 40;
    stallOnce(ctx.store, 'getCall');
    const first = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(first).toContain('<Redirect');
    expect(first).not.toContain('<Hangup');
    expect(await reenter(ctx, first)).toContain('<Conference');
  });

  it('bridges the conference when the decision write stalls and the emergency commits in the meantime', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    ctx.deps.afterStreamDeadlineMs = 40;
    stallOnce(ctx.store, 'updateCall');
    const first = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(first).toContain('<Redirect');
    await ctx.store.updateCall('res-1', IDS.callId, (c) => ({ ...c, emergency: EMERGENCY }));
    expect(await reenter(ctx, first)).toContain('<Conference');
  });

  it('gives the no-promise apology only after the last deferral', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    ctx.deps.afterStreamDeadlineMs = 40;
    ctx.store.getResident = never;
    let xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    const seen = [deferredIn(redirects(xml))];
    xml = await reenter(ctx, xml);
    seen.push(deferredIn(redirects(xml)));
    expect(seen).toEqual([1, 2]);
    xml = await reenter(ctx, xml);
    expect(xml).not.toContain('<Redirect');
    expect(xml).toContain('technical problem');
    expect(xml).not.toContain('call you back');
    expect(xml).toContain('<Hangup');
    expect(ctx.queue.tasks).toHaveLength(0);
  });

  it('is idempotent on re-entry: a reservation that committed during the stall is connected once, with no failure and no retry', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    ctx.deps.afterStreamDeadlineMs = 40;
    const real = ctx.store.updateCall.bind(ctx.store);
    let stalled = false;
    ctx.store.updateCall = ((...a: Parameters<typeof real>) => {
      if (stalled) return real(...a);
      stalled = true;
      void real(...a); // commits, but the answer never comes back in time
      return never();
    }) as typeof real;
    const first = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    expect(first).toContain('<Redirect');
    const reserved = (await call(ctx)).connection!;
    expect(reserved).toMatchObject({ attempts: 2, successorOf: 'att-1' });
    const second = await reenter(ctx, first);
    expect(second).toContain(`name="attemptId" value="${reserved.currentId}"`);
    const third = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1', 1);
    expect(third).toBe(second);
    const after = await call(ctx);
    expect(after.connection).toEqual(reserved);
    expect(after.failure).toBeUndefined();
    expect(ctx.queue.tasks).toHaveLength(0);
  });
});

describe('what a stale breaker read costs, and late work', () => {
  it('connects once more when the breaker went down after it was read, and still bridges an emergency', async () => {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    const real = ctx.store.getGatewayBreaker.bind(ctx.store);
    ctx.store.getGatewayBreaker = async () => {
      const b = await real();
      await ctx.store.mutateGatewayBreaker((x) => logVoiceFailure(x, SPEND_CAP, ctx.clock.now));
      return b;
    };
    // Accepted: at most this one reconnect into a gateway that has just gone down.
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toContain('<Stream');
    expect((await call(ctx)).failure).toBeUndefined();

    const emergency = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped'), emergency: EMERGENCY });
    expect(await handlePostStreamTwiml(emergency.deps, IDS, 'att-1')).toContain('<Conference');
  });

  it('answers without a promise when the retry enqueue settles after the deadline, and the retry may still land afterwards', async () => {
    const ctx = await setup({ ...admitted(MAX_STREAMS), conversation: ended('att-3', 'gateway_error', 3) });
    ctx.deps.afterStreamDeadlineMs = 40;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = ctx.queue.enqueue.bind(ctx.queue);
    ctx.queue.enqueue = async (req) => {
      await gate;
      return real(req);
    };
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-3');
    expect(xml).toContain('technical problem');
    expect(xml).not.toContain('call you back');
    expect(ctx.queue.tasks).toHaveLength(0);
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.queue.tasks).toHaveLength(1); // late, as ADR 0008 says
  });
});

describe('a refused first reservation on a staff call', () => {
  it('fails the staff call and releases the line it held', async () => {
    const ctx = makeDeps({ voiceStreamUrl: 'wss://gw.example/twilio/stream' });
    const staffId = '2026-10-02-now-1';
    await ctx.store.createResident(
      resident('res-1', {
        callSlot: { callId: staffId, at: NOW.toISOString(), until: new Date(NOW.getTime() + 300_000).toISOString() },
        lastStaffCall: { callId: staffId, at: NOW.toISOString(), requestedBy: 'staff-1' },
      }),
    );
    await ctx.store.createCallIfAbsent(callDoc({ id: staffId, status: 'scheduled', providerCallId: undefined, connection: undefined, mediaExpiredAt: NOW.toISOString(), trigger: 'staff', requestedBy: 'staff-1' }));
    const out = await executeOutboundCall(ctx.deps, { residentId: 'res-1', localDate: '2026-10-02', attempt: 0, staff: { seq: 1, requestedBy: 'staff-1' } }, 0);
    expect(out.outcome).toBe('skipped');
    expect(ctx.telephony.calls).toHaveLength(0);
    const rec = (await ctx.store.getCall('res-1', staffId))!;
    expect(rec.status).toBe('failed');
    expect(rec.dialLease).toBeUndefined();
    expect((await ctx.store.getResident('res-1'))!.callSlot).toBeUndefined();
  });
});

describe('diagnostics: a failed store call is told apart from a slow one', () => {
  const never = () => new Promise<never>(() => {});
  async function diagnosed(break_: (c: Awaited<ReturnType<typeof setup>>) => void) {
    const ctx = await setup({ ...admitted(1), conversation: ended('att-1', 'stream_dropped') });
    ctx.deps.afterStreamDeadlineMs = 40;
    const seen: { reason: string; step: string; error?: string }[] = [];
    ctx.deps.onDiagnostic = (d) => void seen.push(d);
    break_(ctx);
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-1');
    return { seen, xml };
  }
  const boom = () => Promise.reject(new Error('permission denied'));

  it.each([
    ['first_read', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getCall = boom)],
    ['resident', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getResident = boom)],
    ['breaker', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getGatewayBreaker = boom)],
    ['decision', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.updateCall = boom)],
  ])('reports a rejected %s as store_error with a code and never the message, and defers as for a timeout', async (step, brk) => {
    const { seen, xml } = await diagnosed(brk);
    expect(seen).toEqual([{ reason: 'store_error', step, code: 'Error' }]);
    expect(xml).toContain('<Redirect');
  });

  it.each([
    ['first_read', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getCall = never)],
    ['resident', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.getResident = never)],
    ['decision', (c: Awaited<ReturnType<typeof setup>>) => void (c.store.updateCall = never)],
  ])('reports a stalled %s as a timeout, with no error text', async (step, brk) => {
    const { seen, xml } = await diagnosed(brk);
    expect(seen).toEqual([{ reason: 'timeout', step }]);
    expect(xml).toContain('<Redirect');
  });

  it('reports nothing for a normal answer', async () => {
    const { seen } = await diagnosed(() => {});
    expect(seen).toEqual([]);
  });

  it('reports a code from the fixed list, and never the message, even when the message holds a phone number', async () => {
    for (const [thrown, code] of [
      [Object.assign(new Error('could not read +6591234567'), { code: 14 }), 'UNAVAILABLE'],
      [Object.assign(new Error('could not read +6591234567'), { code: 'UNAVAILABLE' }), 'UNAVAILABLE'],
      [Object.assign(new Error('could not read +6591234567'), { code: '6591234567' }), 'Error'],
      [Object.assign(new Error('could not read +6591234567'), { name: '6591234567' }), 'Error'],
      [new TypeError('could not read +6591234567'), 'TypeError'],
      ['plain string +6591234567', 'unknown'],
    ] as const) {
      const { seen } = await diagnosed((c) => void (c.store.getResident = () => Promise.reject(thrown)));
      expect(seen).toEqual([{ reason: 'store_error', step: 'resident', code }]);
      expect(JSON.stringify(seen)).not.toMatch(/6591234567|\+65/);
    }
  });

  it('labels a failed retry enqueue as a queue error, and a failed resident read for the retry as a store error', async () => {
    const queueFails = await setup({ ...admitted(MAX_STREAMS), conversation: ended('att-3', 'gateway_error', 3) });
    const q: unknown[] = [];
    queueFails.deps.onDiagnostic = (d) => void q.push(d);
    queueFails.queue.enqueue = () => Promise.reject(Object.assign(new Error('queue refused +6591234567'), { code: 7 }));
    const a = await handlePostStreamTwiml(queueFails.deps, IDS, 'att-3');
    expect(q).toEqual([{ reason: 'queue_error', step: 'retry_enqueue', code: 'PERMISSION_DENIED' }]);

    const readFails = await setup({ ...admitted(MAX_STREAMS), conversation: ended('att-3', 'gateway_error', 3) });
    const r: unknown[] = [];
    readFails.deps.onDiagnostic = (d) => void r.push(d);
    const real = readFails.store.getResident.bind(readFails.store);
    let reads = 0;
    // The first read is the handler's own; the retry's read is the one that fails.
    readFails.store.getResident = (id) => (++reads === 1 ? real(id) : Promise.reject(Object.assign(new Error('read +6591234567'), { code: 14 })));
    const b = await handlePostStreamTwiml(readFails.deps, IDS, 'att-3');
    expect(r).toEqual([{ reason: 'store_error', step: 'retry_prepare', code: 'UNAVAILABLE' }]);
    expect(b).toBe(a); // the caller hears the same either way
  });

  it('still labels a rejection whose object cannot be inspected as a store error, not a timeout', async () => {
    const hostile = (() => { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; })();
    const { seen, xml } = await diagnosed((c) => void (c.store.getResident = () => Promise.reject(hostile)));
    expect(seen).toEqual([{ reason: 'store_error', step: 'resident', code: 'unknown' }]);
    expect(xml).toContain('<Redirect');
  });

  it('still queues the retry when the resident read for it settles after the deadline, once, and says nothing promised', async () => {
    const ctx = await setup({ ...admitted(MAX_STREAMS), conversation: ended('att-3', 'gateway_error', 3) });
    ctx.deps.afterStreamDeadlineMs = 40;
    const real = ctx.store.getResident.bind(ctx.store);
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // The handler's own read is the first; the retry's read is held past the deadline.
    ctx.store.getResident = async (id) => (++reads === 1 ? real(id) : (await gate, real(id)));
    const xml = await handlePostStreamTwiml(ctx.deps, IDS, 'att-3');
    expect(xml).toContain('technical problem');
    expect(xml).not.toContain('call you back');
    expect(ctx.queue.tasks).toHaveLength(0);
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(ctx.queue.tasks).toHaveLength(1);
    expect(ctx.queue.tasks[0]!.path).toBe('/tasks/place-call');
  });
});
