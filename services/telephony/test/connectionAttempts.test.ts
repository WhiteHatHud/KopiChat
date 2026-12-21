import { logVoiceFailure } from '@kopichat/core';
import type { CallRecord } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { handlePostStreamTwiml, MAX_STREAMS, reserveConnectionAttempt } from '../src/bridge.js';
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
    ['a call whose media expired', { mediaExpiredAt: NOW.toISOString() }],
  ])('does not reconnect %s', async (_l, patch) => {
    const ctx = await setup({ ...patch, connection: { attempts: 1, currentId: 'att-1', admittedId: 'att-1', reservedAt: NOW.toISOString() }, conversation: ended('att-1', 'stream_dropped') });
    expect(await handlePostStreamTwiml(ctx.deps, IDS, 'att-1')).toBe('<Response><Hangup/></Response>');
    expect((await call(ctx)).connection!.attempts).toBe(1);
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
