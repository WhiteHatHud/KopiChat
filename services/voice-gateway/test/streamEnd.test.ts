import { buildSignalClaimId, silenceClaimFor, type CallRecord } from '@kopichat/store';
import { classifyMissedAttempt } from '@kopichat/core';
import { describe, expect, it, vi } from 'vitest';
import { VoiceCallSession } from '../src/session.js';
import { SilenceEscalationHandler } from '../src/noResponse.js';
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

  it('refuses a start without a Twilio call id even while none is recorded yet', async () => {
    const ctx = await setup({ call: { providerCallId: undefined } });
    await ctx.session.onMessage(startWithoutCallSid());
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    expect((await calls(ctx)).streams).toBeUndefined();
  });

  it('refuses a start when the status webhook bound a different Twilio id after the first read', async () => {
    const ctx = await setup({ call: { providerCallId: undefined } });
    const getResident = ctx.store.getResident.bind(ctx.store);
    ctx.store.getResident = async (id) => {
      await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({ ...c, providerCallId: 'CA-other' }));
      return getResident(id);
    };
    await ctx.session.onMessage(startMessage({}, 'CA9'));
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    const call = await calls(ctx);
    expect(call.streams).toBeUndefined();
    expect(call.providerCallId).toBe('CA-other');
    expect(call.conversation).toBeUndefined();
  });

  it('refuses a start whose stream token was replaced after the first read', async () => {
    const ctx = await setup();
    const getResident = ctx.store.getResident.bind(ctx.store);
    ctx.store.getResident = async (id) => {
      await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({ ...c, streamToken: 'rotated' }));
      return getResident(id);
    };
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.sessions).toEqual([]);
    expect((await calls(ctx)).streams).toBeUndefined();
  });

  it('refuses a start for a call whose media expired after the first read', async () => {
    const ctx = await setup();
    const getResident = ctx.store.getResident.bind(ctx.store);
    ctx.store.getResident = async (id) => {
      await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({ ...c, mediaExpiredAt: '2026-10-02T01:30:00.000Z' }));
      return getResident(id);
    };
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.sessions).toEqual([]);
    expect((await calls(ctx)).streams).toBeUndefined();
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

  it('records stream_dropped when the socket closes while the start is still reading its context', async () => {
    const ctx = await setup();
    let release!: () => void;
    const listCalls = ctx.store.listCalls.bind(ctx.store);
    ctx.store.listCalls = async (...args) => {
      await new Promise<void>((r) => (release = r));
      return listCalls(...args);
    };
    const starting = ctx.session.onMessage(startMessage());
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await ctx.session.onSocketClosed();
    release();
    await starting;
    const call = await calls(ctx);
    expect(ctx.live.sessions).toEqual([]);
    expect(call.streams).toBe(1);
    expect(call.conversation?.endedBy).toBe('stream_dropped');
    expect(classifyMissedAttempt({ status: 'completed', endedBy: call.conversation?.endedBy })).toBe('service_fault');
  });

  it('records stream_dropped when the socket closes while the slot is being taken', async () => {
    const ctx = await setup();
    let release!: () => void;
    const real = ctx.store.updateCall.bind(ctx.store);
    let gated = false;
    ctx.store.updateCall = async (r, c, fn) => {
      if (gated) return real(r, c, fn);
      gated = true;
      const out = await real(r, c, fn);
      await new Promise<void>((res) => (release = res));
      return out;
    };
    const starting = ctx.session.onMessage(startMessage());
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const closing = ctx.session.onSocketClosed();
    release();
    await Promise.all([starting, closing]);
    await vi.waitFor(async () => expect((await calls(ctx)).conversation?.endedBy).toBe('stream_dropped'));
    expect(ctx.live.sessions).toEqual([]);
  });

  describe('an ending that arrives while the start is being admitted', () => {
    /** Holds the first read of the resident, which is part of the start's initial reads. */
    const holdInitialReads = (ctx: Awaited<ReturnType<typeof setup>>) => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const getResident = ctx.store.getResident.bind(ctx.store);
      ctx.store.getResident = async (id) => {
        await gate;
        return getResident(id);
      };
      return () => release();
    };
    /** Holds the slot write only. */
    const holdSlotWrite = (ctx: Awaited<ReturnType<typeof setup>>) => {
      let release: (() => void) | undefined;
      let gated = false;
      const real = ctx.store.updateCall.bind(ctx.store);
      ctx.store.updateCall = async (r, c, fn) => {
        if (gated) return real(r, c, fn);
        gated = true;
        // The write commits, and its answer is held back: the end arrives after the slot was taken.
        const out = await real(r, c, fn);
        await new Promise<void>((res) => (release = res));
        return out;
      };
      return { ready: () => vi.waitFor(() => expect(release).toBeTypeOf('function')), release: () => release!() };
    };

    it('takes no slot and writes nothing when the socket closed during the initial reads', async () => {
      const ctx = await setup();
      const before = await calls(ctx);
      const release = holdInitialReads(ctx);
      const starting = ctx.session.onMessage(startMessage());
      await tick();
      await ctx.session.onSocketClosed();
      release();
      await starting;
      expect(await calls(ctx)).toEqual(before);
      expect(ctx.live.sessions).toEqual([]);
    });

    it('takes no slot when the socket closes while the slot write is waiting to run', async () => {
      const ctx = await setup();
      const before = await calls(ctx);
      let release!: () => void;
      const real = ctx.store.updateCall.bind(ctx.store);
      ctx.store.updateCall = async (r, c, fn) => {
        await new Promise<void>((res) => (release = res));
        return real(r, c, fn);
      };
      const starting = ctx.session.onMessage(startMessage());
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      await ctx.session.onSocketClosed();
      release();
      await starting;
      ctx.store.updateCall = real;
      expect(await calls(ctx)).toEqual(before);
    });

    it('records this stream as dropped when a reconnect closes during the slot write, without keeping the earlier stream’s ending', async () => {
      const ctx = await setup({
        call: {
          streams: 1,
          connection: { attempts: 2, currentId: 'att-2', successorOf: 'att-1', admittedId: 'att-1', reservedAt: '2026-10-02T01:05:00.000Z' },
          conversation: { endedBy: 'gateway_error', at: '2026-10-02T01:05:00.000Z', stream: 1, attemptId: 'att-1' },
        },
      });
      const slot = holdSlotWrite(ctx);
      const starting = ctx.session.onMessage(startMessage({ attemptId: 'att-2' }));
      await slot.ready();
      const closing = ctx.session.onSocketClosed();
      slot.release();
      await Promise.all([starting, closing]);
      await vi.waitFor(async () => expect((await calls(ctx)).conversation).toMatchObject({ endedBy: 'stream_dropped', stream: 2, attemptId: 'att-2' }));
      expect((await calls(ctx)).streams).toBe(2);
    });

    it('keeps a Twilio stop that arrives during admission as an intentional end', async () => {
      const ctx = await setup();
      const slot = holdSlotWrite(ctx);
      const starting = ctx.session.onMessage(startMessage());
      await slot.ready();
      const stopping = ctx.session.onMessage(JSON.stringify({ event: 'stop' }));
      await stopping;
      await ctx.session.onSocketClosed();
      slot.release();
      await starting;
      await vi.waitFor(async () => expect((await calls(ctx)).conversation?.endedBy).toBe('resident'));
    });

    const newer = {
      streams: 2,
      transcript: [{ speaker: 'agent' as const, text: 'newer stream words', startMs: 0, endMs: 900 }],
      analysisPending: true,
      connection: { attempts: 2, currentId: 'att-2', successorOf: 'att-1', admittedId: 'att-2', reservedAt: '2026-10-02T01:08:00.000Z' },
      conversation: { endedBy: 'silent_after_greeting' as const, at: '2026-10-02T01:09:00.000Z', stream: 2, attemptId: 'att-2', noResponseEscalated: true, noResponseCaseId: 'newer-case' },
    };

    it('does not let a late finish from an older stream change anything a newer stream wrote', async () => {
      const ctx = await setup();
      const analysis = { request: vi.fn(async () => {}) };
      const noResponse = { flag: vi.fn(async () => 'stale-case') };
      Object.assign(ctx.deps, { analysis, noResponse });
      await ctx.session.onMessage(startMessage());
      ctx.live.last.h.inputTranscript('older stream words');
      (ctx.session as unknown as { silenceEscalated: boolean }).silenceEscalated = true;
      await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({ ...c, ...newer }));
      const before = await calls(ctx);
      await ctx.session.finish('silent_after_greeting');
      const after = await calls(ctx);
      expect(after.conversation).toEqual(before.conversation);
      expect(after.transcript).toEqual(before.transcript);
      expect(after.analysisPending).toBe(true);
      expect(analysis.request).not.toHaveBeenCalled();
      expect(noResponse.flag).not.toHaveBeenCalled();
      expect(await ctx.store.listCasesByResident(IDS.residentId)).toEqual([]);
      // The recording is named for its own stream, so it is still kept.
      expect(ctx.recordings.saved[0]!.path).toContain('-s1.wav');
    });

    it('does not attach its no-response case to a newer stream’s ending', async () => {
      const ctx = await setup();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      Object.assign(ctx.deps, { noResponse: { flag: vi.fn(async () => (await gate, 'late-case')) } });
      await ctx.session.onMessage(startMessage());
      (ctx.session as unknown as { silenceEscalated: boolean }).silenceEscalated = true;
      const finishing = ctx.session.finish('silent_after_greeting');
      await vi.waitFor(async () => expect((await calls(ctx)).conversation?.endedBy).toBe('silent_after_greeting'));
      // A newer stream ends while the case is being made.
      await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({
        ...c,
        streams: 2,
        connection: { attempts: 2, currentId: 'att-2', successorOf: 'att-1', admittedId: 'att-2', reservedAt: '2026-10-02T01:08:00.000Z' },
        conversation: { endedBy: 'agent', at: '2026-10-02T01:09:00.000Z', stream: 2, attemptId: 'att-2' },
      }));
      release();
      await finishing;
      expect((await calls(ctx)).conversation).toEqual({ endedBy: 'agent', at: '2026-10-02T01:09:00.000Z', stream: 2, attemptId: 'att-2' });
    });

    it('takes only one start per socket', async () => {
      const ctx = await setup();
      await Promise.all([ctx.session.onMessage(startMessage()), ctx.session.onMessage(startMessage())]);
      expect((await calls(ctx)).streams).toBe(1);
      expect(ctx.live.sessions).toHaveLength(1);
    });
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
    const xml = renderMediaStreamTwiml({ ...IDS, streamUrl: 'wss://gw.example/twilio/stream', streamToken: 'stream-secret', attemptId: 'att-1', afterStreamUrl: 'https://t.example/twilio/after-stream' });
    const customParameters = Object.fromEntries([...xml.matchAll(/<Parameter name="([^"]+)" value="([^"]*)"\/>/g)].map((m) => [m[1]!, m[2]!]));
    expect(Object.keys(customParameters).sort()).toEqual(['attemptId', 'callId', 'residentId', 'streamToken']);

    const ctx = await setup();
    await ctx.session.onMessage(
      JSON.stringify({ event: 'start', streamSid: 'MZ1', start: { streamSid: 'MZ1', callSid: 'CA1', customParameters } }),
    );
    expect(ctx.session.currentState).toBe('active');
    expect(ctx.live.sessions).toHaveLength(1);
  });
});


describe('ADR 0008 blocker 2: a superseded stream raises no alert', () => {
  it('a first stream that finishes after a second attempt was reserved flags nothing and writes nothing', async () => {
    const ctx = await setup();
    const analysis = { request: vi.fn(async () => {}) };
    const noResponse = { flag: vi.fn(async () => 'stale-case') };
    Object.assign(ctx.deps, { analysis, noResponse });
    await ctx.session.onMessage(startMessage());
    ctx.live.last.h.inputTranscript('first stream words');
    (ctx.session as unknown as { silenceEscalated: boolean }).silenceEscalated = true;

    // The after-stream webhook timed out: telephony reserved a second attempt and its stream is talking.
    await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({ ...c, connection: { ...c.connection!, attempts: 2, currentId: 'att-2', successorOf: 'att-1' } }));
    const second = new VoiceCallSession(ctx.deps, new FakeSocket());
    await second.onMessage(startMessage({ attemptId: 'att-2' }));
    expect(second.currentState).toBe('active');
    const before = await calls(ctx);

    await ctx.session.finish('silent_after_greeting');
    const after = await calls(ctx);
    expect(after.conversation).toEqual(before.conversation);
    expect(after.transcript).toEqual(before.transcript);
    expect(after.analysisPending).toBe(before.analysisPending);
    expect(noResponse.flag).not.toHaveBeenCalled();
    expect(analysis.request).not.toHaveBeenCalled();
    expect(await ctx.store.listCasesByResident(IDS.residentId)).toEqual([]);
  });
});

describe('ADR 0008: admission by attempt', () => {
  it('admits the current attempt once: a duplicate start for the same attempt is refused', async () => {
    const ctx = await setup();
    const second = new VoiceCallSession(ctx.deps, new FakeSocket());
    await ctx.session.onMessage(startMessage());
    await second.onMessage(startMessage());
    expect(ctx.session.currentState).toBe('active');
    expect(second.currentState).toBe('done');
    expect((await calls(ctx)).connection?.admittedId).toBe('att-1');
    expect((await calls(ctx)).streams).toBe(1);
  });

  it('refuses a start for an attempt that is not the current one', async () => {
    const ctx = await setup({ call: { connection: { attempts: 2, currentId: 'att-2', successorOf: 'att-1', reservedAt: '2026-10-02T01:00:00.000Z' } } });
    await ctx.session.onMessage(startMessage({ attemptId: 'att-1' }));
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    expect((await calls(ctx)).streams).toBeUndefined();
  });

  it('refuses a start with no attempt id on a call that has attempts', async () => {
    const ctx = await setup();
    await ctx.session.onMessage(startMessage({ attemptId: '' }));
    expect(ctx.live.sessions).toEqual([]);
  });

  it('still admits a start with no attempt id on a call from before attempts, and refuses one that names an attempt', async () => {
    const legacy = await setup({ call: { connection: undefined } });
    await legacy.session.onMessage(startMessage({ attemptId: '' }));
    expect(legacy.session.currentState).toBe('active');
    const mixed = await setup({ call: { connection: undefined } });
    await mixed.session.onMessage(startMessage());
    expect(mixed.live.sessions).toEqual([]);
  });

  it('refuses a start whose attempt was replaced after the first read', async () => {
    const ctx = await setup();
    const getResident = ctx.store.getResident.bind(ctx.store);
    ctx.store.getResident = async (id) => {
      await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({ ...c, connection: { ...c.connection!, attempts: 2, currentId: 'att-2', successorOf: 'att-1' } }));
      return getResident(id);
    };
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.sessions).toEqual([]);
    expect((await calls(ctx)).streams).toBeUndefined();
  });

  it('records the ending against its attempt, and a legacy call against its stream', async () => {
    const ctx = await setup();
    await ctx.session.onMessage(startMessage());
    await ctx.session.onMessage(JSON.stringify({ event: 'stop' }));
    expect((await calls(ctx)).conversation).toMatchObject({ endedBy: 'resident', attemptId: 'att-1', stream: 1 });
  });
});

describe('ADR 0008: the no-response alert', () => {
  const handler = (ctx: Awaited<ReturnType<typeof setup>>) => new SilenceEscalationHandler({ store: ctx.store, appBaseUrl: 'https://app.example', newId: () => 'unused' });
  const escalateWith = async (ctx: Awaited<ReturnType<typeof setup>>) => {
    await ctx.session.onMessage(startMessage());
    (ctx.session as unknown as { silenceEscalated: boolean }).silenceEscalated = true;
    await ctx.session.finish('silent_after_greeting');
  };
  const escalate = async (ctx: Awaited<ReturnType<typeof setup>>) => {
    Object.assign(ctx.deps, { noResponse: handler(ctx) });
    await ctx.session.onMessage(startMessage());
    (ctx.session as unknown as { silenceEscalated: boolean }).silenceEscalated = true;
    await ctx.session.finish('silent_after_greeting');
  };

  it('raises exactly one case and one set of alerts for a genuine silence on the current attempt', async () => {
    const ctx = await setup();
    await escalate(ctx);
    const cases = await ctx.store.listCasesByResident(IDS.residentId);
    expect(cases).toHaveLength(1);
    const outbox = await ctx.store.listOutboxByCase(cases[0]!.id);
    expect(outbox.length).toBeGreaterThan(0);
    expect(new Set(outbox.map((e) => e.id)).size).toBe(outbox.length);
    expect((await calls(ctx)).conversation).toMatchObject({ silenceAlertAttemptId: 'att-1', noResponseCaseId: cases[0]!.id });
    // A second finish for the same socket does nothing.
    await ctx.session.finish('silent_after_greeting');
    expect(await ctx.store.listCasesByResident(IDS.residentId)).toHaveLength(1);
  });

  it('writes one case when the same attempt’s alert is raised twice at once', async () => {
    const ctx = await setup();
    const h = handler(ctx);
    const input = { resident: (await ctx.store.getResident(IDS.residentId))!, kind: 'silent_after_greeting' as const, at: '2026-10-02T01:09:00.000Z', claim: { callId: IDS.callId, attemptId: 'att-1' } };
    const [a, b] = await Promise.all([h.flag(input), h.flag(input)]);
    expect(a).toBe(b);
    expect(await ctx.store.listCasesByResident(IDS.residentId)).toHaveLength(1);
  });

  const claimFor = (attemptId: string) => buildSignalClaimId({ orgId: 'org-1', residentId: IDS.residentId, ...silenceClaimFor({ callId: IDS.callId, attemptId }) });
  const pendingCount = async (ctx: Awaited<ReturnType<typeof setup>>) => (await ctx.store.listPendingOutbox(1000)).length;

  it('a superseded attempt produces no claim, no case change and no outbox entry, through the session', async () => {
    const ctx = await setup();
    Object.assign(ctx.deps, { noResponse: handler(ctx) });
    await ctx.session.onMessage(startMessage());
    (ctx.session as unknown as { silenceEscalated: boolean }).silenceEscalated = true;
    // A newer attempt took over the call before this stream's finish.
    await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({
      ...c,
      streams: 2,
      connection: { attempts: 2, currentId: 'att-2', successorOf: 'att-1', admittedId: 'att-2', reservedAt: '2026-10-02T01:08:00.000Z' },
      conversation: { endedBy: 'stream_dropped', at: '2026-10-02T01:08:30.000Z', stream: 2, attemptId: 'att-2' },
    }));
    await ctx.session.finish('silent_after_greeting');
    expect(await ctx.store.listCasesByResident(IDS.residentId)).toEqual([]);
    expect(await ctx.store.getSignalClaim(claimFor('att-1'))).toBeNull();
    expect(await ctx.store.getSignalClaim(claimFor('att-2'))).toBeNull();
    expect(await pendingCount(ctx)).toBe(0);
  });

  it('leaves no case id, no claim and nothing half-written when the store fails, and logs ids only', async () => {
    const ctx = await setup();
    Object.assign(ctx.deps, { noResponse: handler(ctx) });
    ctx.store.applyKeyedSignal = async () => {
      throw Object.assign(new Error('write failed for +6591234567'), { code: 10 });
    };
    await escalateWith(ctx);
    expect((await calls(ctx)).conversation).toMatchObject({ noResponseEscalated: true, silenceAlertAttemptId: 'att-1' });
    expect((await calls(ctx)).conversation?.noResponseCaseId).toBeUndefined();
    expect(await ctx.store.listCasesByResident(IDS.residentId)).toEqual([]);
    expect(await pendingCount(ctx)).toBe(0);
    const line = ctx.logged.find((l) => /failed to flag/.test(String(l.msg)));
    expect(line).toBeDefined();
    expect(JSON.stringify(line)).not.toMatch(/6591234567|\+65/);
    expect(line!.obj).toMatchObject({ code: 'ABORTED' });
    expect(line!.obj).not.toHaveProperty('err');
  });

  it('closes the socket and logs no message when the flag rejects with an object that cannot be inspected', async () => {
    const ctx = await setup();
    const hostile = (() => { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; })();
    Object.assign(ctx.deps, { noResponse: { flag: async () => { throw hostile; } } });
    await escalateWith(ctx);
    expect(ctx.socket.closed).toBe(true);
    const line = ctx.logged.find((l) => /failed to flag/.test(String(l.msg)));
    expect(line!.obj).toMatchObject({ code: 'unknown' });
    expect(line!.obj).not.toHaveProperty('err');
  });

  it('claims a legacy call by its stream, the same id the analyzer derives', async () => {
    const ctx = await setup({ call: { connection: undefined } });
    Object.assign(ctx.deps, { noResponse: handler(ctx) });
    await ctx.session.onMessage(startMessage({ attemptId: '' }));
    (ctx.session as unknown as { silenceEscalated: boolean }).silenceEscalated = true;
    await ctx.session.finish('silent_after_greeting');
    const ending = (await calls(ctx)).conversation!;
    expect(ending.attemptId).toBeUndefined();
    const fromRecord = silenceClaimFor({ callId: IDS.callId, ...(ending.stream !== undefined ? { stream: ending.stream } : {}) });
    expect(fromRecord.attemptId).toBe('s1');
    expect(await ctx.store.getSignalClaim(claimFor('s1'))).toMatchObject({ caseId: ending.noResponseCaseId });
  });

  it('leaves the entries pending when the queue fails, and a replay queues them under their task names, once', async () => {
    const ctx = await setup();
    const names: string[] = [];
    let failing = true;
    const notifications = {
      async enqueue(t: { name: string }) {
        if (failing) throw new Error('queue down');
        if (names.includes(t.name)) return 'exists' as const; // Cloud Tasks drops a repeated name
        names.push(t.name);
        return 'created' as const;
      },
    };
    const h = new SilenceEscalationHandler({ store: ctx.store, notifications, appBaseUrl: 'https://app.example', newId: () => 'unused' });
    const resident = (await ctx.store.getResident(IDS.residentId))!;
    const input = { resident, kind: 'silent_after_greeting' as const, at: '2026-10-02T01:09:00.000Z', claim: { callId: IDS.callId, attemptId: 'att-1' } };
    const caseId = await h.flag(input);
    const entries = await ctx.store.listOutboxByCase(caseId);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((e) => e.status === 'pending')).toBe(true);
    expect(names).toEqual([]);
    failing = false;
    expect(await h.flag(input)).toBe(caseId);
    expect([...names].sort()).toEqual(entries.map((e) => `outbox-${e.id}-a0`).sort());
    // A third raise finds the same pending entries and the same names: nothing new is queued.
    expect(await h.flag(input)).toBe(caseId);
    expect(names).toHaveLength(entries.length);
    expect((await ctx.store.listOutboxByCase(caseId)).length).toBe(entries.length);
  });

  it('queues a replayed entry under the attempt count it has stored, as the notifier sweep does', async () => {
    const ctx = await setup();
    const names: string[] = [];
    let failing = true;
    const notifications = { async enqueue(t: { name: string }) { if (failing) throw new Error('queue down'); names.push(t.name); return 'created' as const; } };
    const h = new SilenceEscalationHandler({ store: ctx.store, notifications, appBaseUrl: 'https://app.example', newId: () => 'unused' });
    const resident = (await ctx.store.getResident(IDS.residentId))!;
    const input = { resident, kind: 'silent_after_greeting' as const, at: '2026-10-02T01:09:00.000Z', claim: { callId: IDS.callId, attemptId: 'att-1' } };
    const caseId = await h.flag(input);
    const [first, ...others] = await ctx.store.listOutboxByCase(caseId);
    await ctx.store.updateOutbox(first!.id, (e) => ({ ...e, attempts: 3 }));
    failing = false;
    await h.flag(input);
    expect(names).toContain(`outbox-${first!.id}-a3`);
    expect(names).not.toContain(`outbox-${first!.id}-a0`);
    for (const e of others) expect(names).toContain(`outbox-${e.id}-a0`);
  });

  it('does not claim the alert again when the ending already holds it', async () => {
    const ctx = await setup({ call: { conversation: { endedBy: 'silent_after_greeting', at: '2026-10-02T01:08:00.000Z', stream: 1, attemptId: 'att-1', silenceAlertAttemptId: 'att-1' } } });
    await escalate(ctx);
    expect(await ctx.store.listCasesByResident(IDS.residentId)).toEqual([]);
  });
});
