import type { CallRecord } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { VoiceCallSession } from '../src/session.js';
import { FakeSocket, IDS, setup, startMessage, tick } from './fixtures.js';

const calls = (ctx: Awaited<ReturnType<typeof setup>>) => ctx.store.getCall(IDS.residentId, IDS.callId) as Promise<CallRecord>;

/** A start event as Twilio sends it, with the Twilio call id left out. */
const startWithoutCallSid = () =>
  JSON.stringify({
    event: 'start',
    streamSid: 'MZ1',
    start: { streamSid: 'MZ1', customParameters: { ...IDS, streamToken: 'stream-secret' } },
  });

describe('A1: a stream is only accepted for a call that is still live', () => {
  it.each(['completed', 'failed', 'no_answer'] as const)('refuses a stream for a %s call and writes nothing to it', async (status) => {
    const ctx = await setup({ call: { status } });
    const before = await calls(ctx);
    await ctx.session.onMessage(startMessage());
    await ctx.session.onSocketClosed();
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.session.currentState).toBe('done');
    expect(ctx.live.sessions).toEqual([]);
    expect(ctx.recordings.saved).toEqual([]);
    expect(await calls(ctx)).toEqual(before);
  });

  it.each(['scheduled', 'in_progress'] as const)('accepts a stream for a %s call', async (status) => {
    const ctx = await setup({ call: { status } });
    await ctx.session.onMessage(startMessage());
    expect(ctx.session.currentState).toBe('active');
    expect(ctx.live.sessions).toHaveLength(1);
  });
});

describe('A2: the Twilio call binding and the stream cap', () => {
  it('refuses a start without a Twilio call id once the call has one', async () => {
    const ctx = await setup({ call: { providerCallId: 'CA1' } });
    await ctx.session.onMessage(startWithoutCallSid());
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    expect((await calls(ctx)).streams).toBeUndefined();
  });

  it('still accepts a start without a Twilio call id while none is recorded yet', async () => {
    const ctx = await setup({ call: { providerCallId: undefined } });
    await ctx.session.onMessage(startWithoutCallSid());
    expect(ctx.session.currentState).toBe('active');
  });

  it('refuses a stream beyond the per-call cap and leaves the count alone', async () => {
    const ctx = await setup({ call: { streams: 3 } });
    await ctx.session.onMessage(startMessage());
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    expect((await calls(ctx)).streams).toBe(3);
  });

  it('accepts the last stream the cap allows', async () => {
    const ctx = await setup({ call: { streams: 2 } });
    await ctx.session.onMessage(startMessage());
    expect(ctx.session.currentState).toBe('active');
    expect((await calls(ctx)).streams).toBe(3);
  });

  it('lets only one of two simultaneous starts take the last slot', async () => {
    const ctx = await setup({ call: { streams: 2 } });
    const second = new VoiceCallSession(ctx.deps, new FakeSocket());
    await Promise.all([ctx.session.onMessage(startMessage()), second.onMessage(startMessage())]);
    await tick();
    const active = [ctx.session, second].filter((s) => s.currentState === 'active');
    expect(active).toHaveLength(1);
    expect((await calls(ctx)).streams).toBe(3);
    expect(ctx.live.sessions).toHaveLength(1);
  });
});

describe('A2: the slot is taken safely when the store retries the write', () => {
  it('refuses a start whose first attempt saw a free slot but whose retry found it taken', async () => {
    const ctx = await setup({ call: { streams: 2 } });
    const real = ctx.store.updateCall.bind(ctx.store);
    // What a Firestore transaction does under contention: runs the function on a stale read, then again on a fresh one.
    ctx.store.updateCall = async (residentId, callId, fn) => {
      const stale = await ctx.store.getCall(residentId, callId);
      fn(stale!);
      return real(residentId, callId, (c) => fn({ ...c, streams: 3 }));
    };
    await ctx.session.onMessage(startMessage());
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    expect(ctx.session.currentState).toBe('done');
  });
});

describe('A4: why a stream ended (ADR 0006)', () => {
  const started = async () => {
    const ctx = await setup();
    await ctx.session.onMessage(startMessage());
    return ctx;
  };

  it('records stream_dropped when the socket closes without a stop', async () => {
    const ctx = await started();
    await ctx.session.onSocketClosed();
    const call = await calls(ctx);
    expect(call.conversation?.endedBy).toBe('stream_dropped');
    expect(call.analysisPending).toBe(true);
    expect(ctx.recordings.saved).toHaveLength(1);
  });

  it('records resident for a stop from Twilio', async () => {
    const ctx = await started();
    await ctx.session.onMessage(JSON.stringify({ event: 'stop' }));
    await ctx.session.onSocketClosed();
    expect((await calls(ctx)).conversation?.endedBy).toBe('resident');
  });

  it('keeps an ending the gateway already chose when the socket then closes', async () => {
    const ctx = await started();
    ctx.live.last.h.inputTranscript('I have to go now.');
    ctx.live.last.h.outputTranscript('Thank you, Auntie Mei. Goodbye!');
    ctx.live.last.h.toolCalls([{ id: 'f', name: 'end_call', args: { reason: 'completed' } }]);
    await ctx.session.onSocketClosed();
    expect((await calls(ctx)).conversation?.endedBy).toBe('agent');
  });

  it('does not count a dropped stream against the voice breaker', async () => {
    const ctx = await started();
    await ctx.session.onSocketClosed();
    const breaker = await ctx.store.getGatewayBreaker();
    expect(breaker?.failures ?? 0).toBe(0);
  });

  it('writes nothing to the call for a connection that was refused', async () => {
    const ctx = await setup();
    const before = await calls(ctx);
    await ctx.session.onMessage(startMessage({ streamToken: 'guess' }));
    await ctx.session.onSocketClosed();
    expect(await calls(ctx)).toEqual(before);
  });

  it('writes nothing to the call for a socket that never started a stream', async () => {
    const ctx = await setup();
    const before = await calls(ctx);
    await ctx.session.onSocketClosed();
    expect(await calls(ctx)).toEqual(before);
  });
});

describe('A3: telephony TwiML and the gateway agree on the start parameters', () => {
  it('starts a stream from the exact parameter names the TwiML carries', async () => {
    const { renderMediaStreamTwiml } = await import('../../telephony/src/twilio.js');
    const xml = renderMediaStreamTwiml({ ...IDS, streamUrl: 'wss://gw.example/twilio/stream', streamToken: 'stream-secret', afterStreamUrl: 'https://t.example/twilio/after-stream' });
    const customParameters = Object.fromEntries([...xml.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"\/>/g)].map((m) => [m[1]!, m[2]!]));
    expect(Object.keys(customParameters).sort()).toEqual(['callId', 'residentId', 'streamToken']);

    const ctx = await setup();
    await ctx.session.onMessage(
      JSON.stringify({ event: 'start', streamSid: 'MZ1', start: { streamSid: 'MZ1', callSid: 'CA1', customParameters } }),
    );
    expect(ctx.session.currentState).toBe('active');
    expect(ctx.live.sessions).toHaveLength(1);
  });
});

