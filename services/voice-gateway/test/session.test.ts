import { describe, expect, it, vi } from 'vitest';
import {
  buildEmergencyReassuranceCue,
  buildGreetingCue,
  buildReconnectedCue,
  buildResumeConversationCue,
  buildSilenceCheckCue,
  buildSilenceSignOffCue,
  buildTimeLimitCue,
  CLOSING_CONFIRM_QUESTION,
  CLOSING_DENIED_GUIDANCE,
  EMERGENCY_IN_PROGRESS_GUIDANCE,
  EMERGENCY_TOOL_GUIDANCE,
  SPOKEN_GOODBYE_GUIDANCE,
} from '../src/prompt.js';
import { SilenceEscalationHandler } from '../src/noResponse.js';
import { callDoc, IDS, markMessage, mediaMessage, setup, startMessage, tick, wait } from './fixtures.js';

const loud24k = (n = 480) => new Int16Array(n).fill(6000);

async function started(opts: Parameters<typeof setup>[0] = {}) {
  const ctx = await setup(opts);
  await ctx.session.onMessage(startMessage());
  return { ...ctx, gemini: ctx.live.last };
}

/** The senior says they want to finish and KopiChat says goodbye, which is what end_call needs. */
function askedToEnd(ctx: Awaited<ReturnType<typeof started>>) {
  ctx.gemini.h.inputTranscript('I have to go now.');
  ctx.gemini.h.outputTranscript('Thank you, Auntie Mei. Goodbye!');
}

async function endMark(ctx: Awaited<ReturnType<typeof started>>) {
  const marks = ctx.socket.ofType('mark').map((m) => m.mark.name as string);
  return marks[marks.length - 1]!;
}

async function playedTurn(ctx: Awaited<ReturnType<typeof started>>) {
  ctx.gemini.h.audio(loud24k());
  ctx.gemini.h.turnComplete();
  await ctx.session.onMessage(markMessage(await endMark(ctx)));
}

describe('VoiceCallSession: stream start', () => {
  it.each(['pending', 'paused'])('rejects a %s senior before Gemini, recording or analysis begins', async (state) => {
    const ctx = await setup();
    await ctx.store.updateResident(IDS.residentId, (r) => (state === 'pending' ? { ...r, callConsent: undefined } : { ...r, active: false }));
    await ctx.session.onMessage(startMessage());
    await ctx.session.onMessage(mediaMessage());
    await ctx.session.onSocketClosed();
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    expect(ctx.recordings.saved).toEqual([]);
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.analysisPending).toBe(false);
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.streams).toBeUndefined();
  });

  it('rejects a stream with the wrong token without contacting Gemini', async () => {
    const ctx = await setup();
    await ctx.session.onMessage(startMessage({ streamToken: 'guess' }));
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toHaveLength(0);
    expect(ctx.session.currentState).toBe('done');
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.streams).toBeUndefined();
  });

  it('rejects a stream from the withdrawn call approval even after fresh approval', async () => {
    const ctx = await setup();
    await ctx.store.updateResident(IDS.residentId, (r) => ({
      ...r,
      callConsent: { ...r.callConsent!, lastWithdrawal: { at: '2026-10-01T01:00:00.000Z', by: 'staff-1', revision: 1 } },
    }));
    await ctx.session.onMessage(startMessage());
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toEqual([]);
    expect(ctx.recordings.saved).toEqual([]);
  });

  it.each([
    ['an unknown call', { callId: 'nope' }, 'CA1'],
    ['an unknown resident', { residentId: 'nobody' }, 'CA1'],
    ['missing ids', { residentId: '', callId: '' }, 'CA1'],
    ['a token of a different length', { streamToken: 's' }, 'CA1'],
    ['a different Twilio call', {}, 'CA-other'],
  ])('rejects %s', async (_label, params, callSid) => {
    const ctx = await setup();
    await ctx.session.onMessage(startMessage(params, callSid));
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.live.sessions).toHaveLength(0);
  });

  it('rejects a call without a stream token', async () => {
    const ctx = await setup({ call: { streamToken: undefined } });
    await ctx.session.onMessage(startMessage());
    expect(ctx.socket.closed).toBe(true);
  });

  it('connects Gemini with the Singapore KopiChat persona and greets the senior', async () => {
    const ctx = await started();
    expect(ctx.session.currentState).toBe('active');
    expect(ctx.gemini.setup.languageCode).toBeUndefined();
    expect(ctx.gemini.setup.systemInstruction).toContain('Auntie Mei');
    expect(ctx.gemini.setup.systemInstruction).toContain('KopiChat');
    expect(ctx.gemini.setup.systemInstruction).not.toMatch(/conversation so far/);
    expect(ctx.gemini.texts).toEqual([buildGreetingCue('Auntie Mei')]);
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.streams).toBe(1);
  });

  it('tells the model that staff asked for this call and leaves the set questions to the daily one', async () => {
    const daily = await started();
    expect(daily.gemini.setup.systemInstruction).toContain('calling for the daily check-in');
    const ctx = await started({ call: { trigger: 'staff', requestedBy: 'staff-1' } });
    const prompt = ctx.gemini.setup.systemInstruction;
    expect(prompt).toContain('care team asked you to give them a quick call now');
    expect(prompt).not.toContain('calling for the daily check-in');
    expect(prompt).toContain('There are none on this call');
    expect(prompt).not.toContain("Today's set questions.");
    expect(ctx.gemini.texts).toEqual([buildGreetingCue('Auntie Mei')]);
  });

  it('records the Twilio call id when the status callback has not arrived yet', async () => {
    const ctx = await setup({ call: { providerCallId: undefined } });
    await ctx.session.onMessage(startMessage({}, 'CA9'));
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.providerCallId).toBe('CA9');
  });

  it('ignores a second start, junk, and unknown events', async () => {
    const ctx = await started();
    await ctx.session.onMessage(startMessage());
    await ctx.session.onMessage('not json');
    await ctx.session.onMessage(JSON.stringify({ event: 'dtmf' }));
    expect(ctx.live.sessions).toHaveLength(1);
    expect(ctx.socket.closed).toBe(false);
  });

  it('retries the Gemini connection', async () => {
    const ctx = await setup();
    ctx.live.failures = 2;
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.sessions).toHaveLength(1);
    expect(ctx.session.currentState).toBe('active');
  });

  it('ends with gateway_error when Gemini cannot be reached', async () => {
    const ctx = await setup();
    ctx.live.failures = 3;
    await ctx.session.onMessage(startMessage());
    expect(ctx.socket.closed).toBe(true);
    const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
    expect(call.conversation?.endedBy).toBe('gateway_error');
    expect(call.analysisPending).toBe(true);
  });
});

describe('VoiceCallSession: audio', () => {
  it('forwards senior audio to Gemini in 40 ms chunks', async () => {
    const ctx = await started();
    await ctx.session.onMessage(mediaMessage());
    expect(ctx.gemini.audio).toHaveLength(0);
    await ctx.session.onMessage(mediaMessage());
    expect(ctx.gemini.audio).toHaveLength(1);
    expect(ctx.gemini.audio[0]!.length).toBe(640);
  });

  it('ignores outbound-track and empty media', async () => {
    const ctx = await started();
    for (let i = 0; i < 4; i++) await ctx.session.onMessage(mediaMessage(0xff, 'outbound'));
    await ctx.session.onMessage(JSON.stringify({ event: 'media', media: {} }));
    expect(ctx.gemini.audio).toHaveLength(0);
  });

  it('buffers about three seconds of audio while Gemini connects', async () => {
    const ctx = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const connect = ctx.live.connect.bind(ctx.live);
    vi.spyOn(ctx.live, 'connect').mockImplementation(async (s, h) => {
      await gate;
      return connect(s, h);
    });
    const starting = ctx.session.onMessage(startMessage());
    await vi.waitFor(() => expect(ctx.live.connect).toHaveBeenCalled());
    for (let i = 0; i < 200; i++) await ctx.session.onMessage(mediaMessage());
    release();
    await starting;
    const flushed = ctx.live.last.audio;
    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.length).toBeLessThanOrEqual(48_000);
    expect(flushed[0]!.length).toBeGreaterThan(47_000);
  });

  it('plays Gemini audio to the caller as μ-law', async () => {
    const ctx = await started();
    ctx.gemini.h.audio(loud24k());
    const [media] = ctx.socket.ofType('media');
    expect(media.streamSid).toBe('MZ1');
    expect(Buffer.from(media.media.payload, 'base64')).toHaveLength(160);
  });

  it('skips empty audio output', async () => {
    const ctx = await started();
    ctx.gemini.h.audio(new Int16Array(1));
    ctx.gemini.h.audio(new Int16Array(0));
    expect(ctx.socket.ofType('media').length).toBeLessThanOrEqual(1);
  });

  it('clears queued playback when the senior barges in', async () => {
    const ctx = await started();
    ctx.gemini.h.audio(loud24k());
    ctx.gemini.h.interrupted();
    expect(ctx.socket.ofType('clear')).toEqual([{ event: 'clear', streamSid: 'MZ1' }]);
  });

  it('marks the end of each model turn', async () => {
    const ctx = await started();
    ctx.gemini.h.turnComplete();
    ctx.gemini.h.turnComplete();
    expect(ctx.socket.ofType('mark').map((m) => m.mark.name)).toEqual(['t1', 't2']);
  });
});

describe('VoiceCallSession: transcript and ending', () => {
  it('ends after the goodbye has played and saves transcript and recording', async () => {
    const ctx = await started();
    for (let i = 0; i < 10; i++) await ctx.session.onMessage(mediaMessage());
    ctx.gemini.h.outputTranscript('Hello Auntie Mei, ');
    ctx.gemini.h.outputTranscript(' how are you?');
    ctx.gemini.h.inputTranscript('I am fine, thanks. ');
    ctx.gemini.h.inputTranscript('I have to go now.');
    ctx.gemini.h.outputTranscript('Goodbye!');
    ctx.gemini.h.toolCalls([{ id: 'f1', name: 'end_call', args: { reason: 'completed' } }]);
    expect(ctx.gemini.tools[0]).toMatchObject({ scheduling: 'SILENT', response: { status: 'ok' } });

    const mark = await endMark(ctx);
    expect(mark).toMatch(/^end/);
    expect(ctx.socket.closed).toBe(false);
    await ctx.session.onMessage(markMessage('t-unrelated'));
    expect(ctx.socket.closed).toBe(false);
    await ctx.session.onMessage(markMessage(mark));

    expect(ctx.socket.closed).toBe(true);
    expect(ctx.gemini.closed).toBe(true);
    const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
    expect(call.conversation?.endedBy).toBe('agent');
    expect(call.analysisPending).toBe(true);
    expect(call.transcript!.map((t) => [t.speaker, t.text])).toEqual([
      ['agent', 'Hello Auntie Mei, how are you?'],
      ['resident', 'I am fine, thanks. I have to go now.'],
      ['agent', 'Goodbye!'],
    ]);
    expect(call.transcript![0]!.startMs).toBe(200);
    expect(call.audioUri).toBe(`gs://bucket/recordings/${IDS.residentId}/${IDS.callId}-s1.wav`);
    expect(ctx.recordings.saved[0]!.bytes).toBe(44 + 1600 * 4);
    expect(ctx.session.currentState).toBe('done');
  });

  it('waits for speech that follows end_call before hanging up', async () => {
    const ctx = await started();
    askedToEnd(ctx);
    ctx.gemini.h.toolCalls([{ id: 'f1', name: 'end_call', args: {} }]);
    const first = await endMark(ctx);
    ctx.gemini.h.audio(loud24k());
    await ctx.session.onMessage(markMessage(first));
    expect(ctx.socket.closed).toBe(false);
    ctx.gemini.h.turnComplete();
    await ctx.session.onMessage(markMessage(await endMark(ctx)));
    expect(ctx.socket.closed).toBe(true);
  });

  it('hangs up after a fallback delay if the mark never comes back', async () => {
    const ctx = await started();
    askedToEnd(ctx);
    ctx.gemini.h.toolCalls([{ id: 'f1', name: 'end_call', args: {} }]);
    await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 2000 });
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('agent');
  });

  describe('ending only when the senior asked', () => {
    const endCall = (ctx: Awaited<ReturnType<typeof started>>, reason = 'completed') =>
      ctx.gemini.h.toolCalls([{ id: `f${ctx.gemini.tools.length}`, name: 'end_call', args: { reason } }]);
    const endMarks = (ctx: Awaited<ReturnType<typeof started>>) => ctx.socket.ofType('mark').filter((m) => String(m.mark.name).startsWith('end'));
    const hangUp = async (ctx: Awaited<ReturnType<typeof started>>) => {
      await ctx.session.onSocketClosed();
      return (await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation!;
    };

    it('keeps the call open when the model asks to end without the senior asking, and says why', async () => {
      const ctx = await started();
      ctx.gemini.h.inputTranscript('I had chicken rice for lunch.');
      ctx.gemini.h.outputTranscript('That sounds lovely. Goodbye!');
      endCall(ctx);
      expect(ctx.gemini.tools.at(-1)).toMatchObject({ scheduling: 'WHEN_IDLE', response: { status: 'error', message: CLOSING_DENIED_GUIDANCE } });
      expect(endMarks(ctx)).toEqual([]);
      ctx.gemini.h.turnComplete();
      await ctx.session.onMessage(markMessage(await endMark(ctx)));
      expect(ctx.session.currentState).toBe('active');
      expect((await hangUp(ctx)).endChecks).toEqual({ refused: 1, noFarewell: 0, reopened: 0 });
      expect(ctx.logged.some((l) => l.msg?.includes('end_call refused'))).toBe(true);
    });

    it('ends on a plain yes or Singlish affirmation to the closing question', async () => {
      const ctx = await started();
      ctx.gemini.h.outputTranscript(`That was a nice chat. ${CLOSING_CONFIRM_QUESTION}`);
      ctx.gemini.h.inputTranscript('Can lah.');
      ctx.gemini.h.outputTranscript('Thank you, Auntie Mei. Goodbye!');
      endCall(ctx);
      expect(ctx.gemini.tools.at(-1)).toMatchObject({ scheduling: 'SILENT', response: { status: 'ok' } });
      await ctx.session.onMessage(markMessage(endMarks(ctx).at(-1)!.mark.name));
      expect(ctx.socket.closed).toBe(true);
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation).toMatchObject({ endedBy: 'agent' });
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation!.endChecks).toBeUndefined();
    });

    it('asks for the goodbye first when the senior asked but KopiChat has not said it', async () => {
      const ctx = await started();
      ctx.gemini.h.inputTranscript('I have to go now.');
      endCall(ctx);
      expect(ctx.gemini.tools.at(-1)).toMatchObject({ scheduling: 'WHEN_IDLE', response: { status: 'ok', message: SPOKEN_GOODBYE_GUIDANCE } });
      expect(endMarks(ctx)).toEqual([]);
      ctx.gemini.h.outputTranscript('Of course.');
      ctx.gemini.h.turnComplete();
      expect(endMarks(ctx)).toEqual([]);
      ctx.gemini.h.outputTranscript(' Take care, Auntie Mei. Goodbye!');
      ctx.gemini.h.turnComplete();
      await ctx.session.onMessage(markMessage(await endMark(ctx)));
      expect(ctx.socket.closed).toBe(true);
    });

    it('stays open if KopiChat never says goodbye', async () => {
      const ctx = await started();
      ctx.gemini.h.inputTranscript('I have to go now.');
      endCall(ctx);
      ctx.gemini.h.outputTranscript('Before you go, how did you sleep?');
      ctx.gemini.h.turnComplete();
      ctx.gemini.h.turnComplete();
      expect(endMarks(ctx)).toEqual([]);
      expect((await hangUp(ctx)).endChecks).toEqual({ refused: 0, noFarewell: 1, reopened: 0 });
    });

    it('waits for the turn to end before deciding when end_call outruns the words of the goodbye', async () => {
      const ctx = await started();
      ctx.gemini.h.inputTranscript('I have to go now.');
      ctx.gemini.h.audio(loud24k());
      const answered = ctx.gemini.tools.length;
      endCall(ctx);
      expect(ctx.gemini.tools).toHaveLength(answered);
      expect(endMarks(ctx)).toEqual([]);
      ctx.gemini.h.outputTranscript('Thank you, Auntie Mei. Goodbye!');
      ctx.gemini.h.turnComplete();
      expect(ctx.gemini.tools.at(-1)).toMatchObject({ scheduling: 'SILENT', response: { status: 'ok' } });
      expect(ctx.gemini.tools.some((t) => t.response?.message === SPOKEN_GOODBYE_GUIDANCE)).toBe(false);
      await ctx.session.onMessage(markMessage(await endMark(ctx)));
      expect(ctx.socket.closed).toBe(true);
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation).toMatchObject({ endedBy: 'agent' });
    });

    it('asks for the goodbye once that turn has ended without one', async () => {
      const ctx = await started();
      ctx.gemini.h.inputTranscript('I have to go now.');
      ctx.gemini.h.audio(loud24k());
      endCall(ctx);
      ctx.gemini.h.outputTranscript('Of course, Auntie Mei.');
      ctx.gemini.h.turnComplete();
      expect(ctx.gemini.tools.at(-1)).toMatchObject({ scheduling: 'WHEN_IDLE', response: { status: 'ok', message: SPOKEN_GOODBYE_GUIDANCE } });
      expect(endMarks(ctx)).toEqual([]);
      ctx.gemini.h.outputTranscript(' Take care. Goodbye!');
      ctx.gemini.h.turnComplete();
      await ctx.session.onMessage(markMessage(await endMark(ctx)));
      expect(ctx.socket.closed).toBe(true);
    });

    it('ends on a yes said the way people say it, with no punctuation in the transcript', async () => {
      const ctx = await started();
      ctx.gemini.h.outputTranscript('that was a nice chat would you like to end our call now');
      ctx.gemini.h.inputTranscript('yes dear');
      ctx.gemini.h.outputTranscript(' Thank you, Auntie Mei. Goodbye!');
      endCall(ctx);
      expect(ctx.gemini.tools.at(-1)).toMatchObject({ scheduling: 'SILENT', response: { status: 'ok' } });
      expect(endMarks(ctx)).toHaveLength(1);
    });

    it('goes back to the conversation when the senior starts talking during the goodbye', async () => {
      const ctx = await started({ timing: { endFallbackMs: 50 } });
      askedToEnd(ctx);
      endCall(ctx);
      const mark = endMarks(ctx).at(-1)!.mark.name;
      ctx.gemini.h.inputTranscript('Oh wait, ');
      ctx.gemini.h.inputTranscript('one more thing.');
      expect(ctx.gemini.texts.at(-1)).toBe(buildResumeConversationCue('Auntie Mei'));
      await ctx.session.onMessage(markMessage(mark));
      await wait(120);
      expect(ctx.session.currentState).toBe('active');
      expect((await hangUp(ctx)).endChecks).toEqual({ refused: 0, noFarewell: 0, reopened: 1 });
    });

    it('still ends when the senior only answers the goodbye', async () => {
      const ctx = await started();
      askedToEnd(ctx);
      endCall(ctx);
      const mark = endMarks(ctx).at(-1)!.mark.name;
      ctx.gemini.h.inputTranscript('Bye! ');
      ctx.gemini.h.inputTranscript('Thank you, you too.');
      await ctx.session.onMessage(markMessage(mark));
      expect(ctx.socket.closed).toBe(true);
    });

    it('does not hang up for a goodbye that was due when an emergency began', async () => {
      const ctx = await started({ timing: { emergencyFallbackMs: 5000, emergencyAnswerMs: 10 } });
      ctx.gemini.h.inputTranscript('I have to go now.');
      endCall(ctx);
      ctx.gemini.h.toolCalls([{ id: 'e1', name: 'report_emergency', args: { quote: 'my chest hurts', symptom: 'chest pain' } }]);
      ctx.gemini.h.outputTranscript('I am contacting your family now. When did it start?');
      await playedTurn(ctx);
      await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
      await vi.waitFor(() => expect(endMarks(ctx)).toHaveLength(1));
      await wait(30);
      expect(endMarks(ctx)).toHaveLength(1);
      await ctx.session.onMessage(markMessage(endMarks(ctx)[0]!.mark.name));
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('emergency');
    });

    it.each(['wrong_person', 'voicemail'])('does not ask for consent when the reason is %s', async (reason) => {
      const ctx = await started();
      ctx.gemini.h.outputTranscript('I will call another time. Goodbye.');
      endCall(ctx, reason);
      expect(endMarks(ctx)).toHaveLength(1);
      ctx.gemini.h.inputTranscript('Please leave a message after the tone.');
      await ctx.session.onMessage(markMessage(endMarks(ctx)[0]!.mark.name));
      expect(ctx.socket.closed).toBe(true);
    });

    it('ends without asking once the time limit has asked for the goodbye', async () => {
      const ctx = await started({ maxConversationSec: 2, timing: { wrapUpLeadSec: 1 } });
      await vi.waitFor(() => expect(ctx.gemini.texts).toContain(buildTimeLimitCue('Auntie Mei')), { timeout: 1500 });
      ctx.gemini.h.outputTranscript('Our time is up. Goodbye, Auntie Mei!');
      endCall(ctx);
      expect(endMarks(ctx)).toHaveLength(1);
    });

    it('does not let end_call overwrite why the gateway was already ending the call', async () => {
      const ctx = await started({ silence: { promptSec: 0.01, prompts: 0 } });
      await playedTurn(ctx);
      await vi.waitFor(() => expect(ctx.gemini.texts).toContain(buildSilenceSignOffCue('Auntie Mei')));
      endCall(ctx);
      expect(ctx.gemini.tools.at(-1)).toMatchObject({ scheduling: 'SILENT', response: { status: 'ok' } });
      await ctx.session.onMessage(markMessage(endMarks(ctx).at(-1)!.mark.name));
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation!.endedBy).toBe('silent_after_greeting');
    });
  });

  it('records a hang-up by the senior', async () => {
    const ctx = await started();
    ctx.gemini.h.inputTranscript('Bye');
    await ctx.session.onMessage(JSON.stringify({ event: 'stop' }));
    await ctx.session.onSocketClosed();
    const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
    expect(call.conversation?.endedBy).toBe('resident');
    expect(ctx.recordings.saved).toHaveLength(1);
  });

  it('does not open Gemini for a senior who hung up while the stream was starting', async () => {
    const ctx = await setup();
    let release!: () => void;
    const listCalls = ctx.store.listCalls.bind(ctx.store);
    vi.spyOn(ctx.store, 'listCalls').mockImplementation(async (...args) => {
      await new Promise<void>((r) => (release = r));
      return listCalls(...args);
    });
    const starting = ctx.session.onMessage(startMessage());
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await ctx.session.onSocketClosed();
    release();
    await starting;
    expect(ctx.live.sessions).toHaveLength(0);
    expect(ctx.session.currentState).toBe('done');
  });

  it('closes quietly when the socket drops before start', async () => {
    const ctx = await setup();
    await ctx.session.onSocketClosed();
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.recordings.saved).toHaveLength(0);
  });

  it('asks the AI to wrap up, then hangs up at the time limit', async () => {
    const ctx = await started({ maxConversationSec: 1 });
    await vi.waitFor(() => expect(ctx.gemini.texts).toContain(buildTimeLimitCue('Auntie Mei')), { timeout: 2000 });
    await vi.waitFor(() => expect(ctx.socket.ofType('mark').some((m) => m.mark.name.startsWith('end'))).toBe(true), { timeout: 2000 });
    await ctx.session.onMessage(markMessage(await endMark(ctx)));
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('time_limit');
  });

  it('checks on a senior who never speaks, then ends the call as such', async () => {
    const ctx = await started({ silence: { promptSec: 0.02, prompts: 2 } });
    await playedTurn(ctx);
    for (const n of [1, 2]) {
      await vi.waitFor(() => expect(ctx.gemini.texts.filter((t) => t === buildSilenceCheckCue('Auntie Mei', false))).toHaveLength(n), { timeout: 2000 });
      await playedTurn(ctx);
    }
    await vi.waitFor(() => expect(ctx.gemini.texts).toContain(buildSilenceSignOffCue('Auntie Mei')), { timeout: 2000 });
    await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 2000 });
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('silent_after_greeting');
  });

  it('separates going quiet partway through from never speaking at all', async () => {
    const ctx = await started({ silence: { promptSec: 0.02, prompts: 1 } });
    ctx.gemini.h.inputTranscript('Good morning');
    await playedTurn(ctx);
    await vi.waitFor(() => expect(ctx.gemini.texts).toContain(buildSilenceCheckCue('Auntie Mei', true)), { timeout: 2000 });
    await playedTurn(ctx);
    await vi.waitFor(() => expect(ctx.gemini.texts).toContain(buildSilenceCheckCue('Auntie Mei', true)), { timeout: 2000 });
    await playedTurn(ctx);
    await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 2000 });
    const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
    expect(call.conversation?.endedBy).toBe('stopped_responding');
    expect(ctx.gemini.texts).not.toContain(buildSilenceCheckCue('Auntie Mei', false));
  });

  it('does not count the quiet before a reconnect as a senior who never spoke', async () => {
    const transcript = [{ speaker: 'resident' as const, text: 'I am fine', startMs: 0, endMs: 900 }];
    const ctx = await started({ call: { transcript }, silence: { promptSec: 0.02, prompts: 1 } });
    await playedTurn(ctx);
    await vi.waitFor(() => expect(ctx.gemini.texts).toContain(buildSilenceCheckCue('Auntie Mei', true)), { timeout: 2000 });
    await playedTurn(ctx);
    await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 2000 });
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('stopped_responding');
  });

  it('starts the silence clock again whenever the senior answers', async () => {
    const ctx = await started({ silence: { promptSec: 0.05, prompts: 1 } });
    for (let i = 0; i < 4; i++) {
      await playedTurn(ctx);
      await wait(30);
      ctx.gemini.h.inputTranscript(`Answer ${i}`);
    }
    await wait(30);
    expect(ctx.gemini.texts).not.toContain(buildSilenceCheckCue('Auntie Mei', true));
    expect(ctx.session.currentState).toBe('active');
  });

  it('does not hang up on silence while an emergency is being arranged', async () => {
    const ctx = await started({ silence: { promptSec: 0.02, prompts: 1 } });
    ctx.gemini.h.inputTranscript('I have terrible chest pain');
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1), { timeout: 2000 });
    await playedTurn(ctx);
    await wait(80);
    expect(ctx.gemini.texts).not.toContain(buildSilenceCheckCue('Auntie Mei', true));
    const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
    expect(call.conversation?.endedBy ?? 'emergency').toBe('emergency');
  });

  it('answers unknown tools with an error', async () => {
    const ctx = await started();
    ctx.gemini.h.toolCalls([{ id: 'x', name: 'book_taxi', args: {} }]);
    expect(ctx.gemini.tools[0]).toMatchObject({ response: { status: 'error', retryable: false } });
    expect(ctx.socket.closed).toBe(false);
  });

  it('still finishes when saving fails', async () => {
    const ctx = await started();
    ctx.recordings.fail = true;
    vi.spyOn(ctx.store, 'updateCall').mockRejectedValue(new Error('firestore down'));
    await ctx.session.finish('resident');
    expect(ctx.socket.closed).toBe(true);
    expect(ctx.session.currentState).toBe('done');
  });

  it('ignores events from Gemini after the call ended', async () => {
    const ctx = await started();
    await ctx.session.finish('resident');
    const sent = ctx.socket.sent.length;
    ctx.gemini.h.audio(loud24k());
    ctx.gemini.h.turnComplete();
    ctx.gemini.h.closed('late');
    expect(ctx.socket.sent).toHaveLength(sent);
    expect(ctx.live.sessions).toHaveLength(1);
  });
});

describe('VoiceCallSession: emergencies', () => {
  it('raises an I1 emergency from the senior’s words (including Singlish hedging) and advises 995', async () => {
    const ctx = await started();
    ctx.gemini.h.outputTranscript('How are you feeling?');
    ctx.gemini.h.inputTranscript('Aiyah, my chest');
    ctx.gemini.h.inputTranscript('a bit tight lah.');
    expect(ctx.gemini.texts).toContain(buildEmergencyReassuranceCue('Auntie Mei'));
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    expect(ctx.emergency.raised[0]).toMatchObject({ category: 'chest_pain', quote: 'Aiyah, my chest a bit tight lah.', callId: IDS.callId });

    ctx.gemini.h.toolCalls([{ id: 'f', name: 'end_call', args: {} }]);
    expect(ctx.gemini.tools.at(-1)!.response.message).toMatch(/already ending/);
    await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 1000 });
    const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
    expect(call.conversation?.endedBy).toBe('emergency');
  });

  describe('handing over to the bridge', () => {
    const marks = (ctx: Awaited<ReturnType<typeof started>>) => ctx.socket.ofType('mark').map((m) => m.mark.name as string);
    const slow = { timing: { emergencyFallbackMs: 5000, emergencyAnswerMs: 5000 } };

    it('waits for the reassurance, the answer to "when did it start" and the reply before handing over', async () => {
      const ctx = await started(slow);
      ctx.gemini.h.outputTranscript('How are you feeling?');
      ctx.gemini.h.inputTranscript('My chest hurts so much.');
      await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
      await tick();
      expect(marks(ctx).filter((m) => m.startsWith('end'))).toEqual([]);

      ctx.gemini.h.outputTranscript('I am contacting your care staff now. Please call nine nine five. When did it start?');
      await playedTurn(ctx);
      expect(ctx.session.currentState).toBe('active');

      ctx.gemini.h.inputTranscript('About half an hour ago.');
      ctx.gemini.h.outputTranscript('Thank you. Help is on the way; please stay on the line.');
      ctx.gemini.h.audio(loud24k());
      ctx.gemini.h.turnComplete();
      expect(ctx.session.currentState).toBe('active');
      await ctx.session.onMessage(markMessage(marks(ctx).at(-1)!));
      expect(ctx.session.currentState).toBe('done');
      const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
      expect(call.conversation?.endedBy).toBe('emergency');
      expect(call.transcript!.map((t) => t.text)).toContain('About half an hour ago.');
    });

    it('hands over when the senior does not answer the question in time', async () => {
      const ctx = await started({ timing: { emergencyFallbackMs: 5000, emergencyAnswerMs: 20 } });
      ctx.gemini.h.inputTranscript('My chest hurts so much.');
      await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
      await playedTurn(ctx);
      await vi.waitFor(() => expect(marks(ctx).at(-1)).toMatch(/^end/));
      await ctx.session.onMessage(markMessage(marks(ctx).at(-1)!));
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('emergency');
    });

    it('hands over at once if the record is written only after KopiChat has finished', async () => {
      const ctx = await started({ timing: { emergencyFallbackMs: 5000, emergencyAnswerMs: 10 } });
      let release!: () => void;
      ctx.emergency.gate = new Promise((r) => (release = r));
      ctx.gemini.h.inputTranscript('My chest hurts so much.');
      await playedTurn(ctx);
      await wait(30);
      expect(marks(ctx).filter((m) => m.startsWith('end'))).toEqual([]);
      release();
      await vi.waitFor(() => expect(marks(ctx).at(-1)).toMatch(/^end/));
    });

    it('still hands over when KopiChat never says anything', async () => {
      const ctx = await started({ timing: { emergencyFallbackMs: 40 } });
      ctx.gemini.h.inputTranscript('My chest hurts so much.');
      await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 1000 });
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('emergency');
    });

    it('does not let talking over the reassurance end the stream', async () => {
      const ctx = await started(slow);
      ctx.gemini.h.inputTranscript('My chest hurts so much.');
      await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
      ctx.gemini.h.audio(loud24k());
      ctx.gemini.h.interrupted();
      for (const m of marks(ctx)) await ctx.session.onMessage(markMessage(m));
      expect(ctx.session.currentState).toBe('active');
    });

    it('keeps a goodbye that was playing from hanging up before the emergency is recorded', async () => {
      const ctx = await started(slow);
      let release!: () => void;
      ctx.emergency.gate = new Promise((r) => (release = r));
      ctx.gemini.h.inputTranscript('I have to go now.');
      ctx.gemini.h.outputTranscript('Goodbye, Auntie Mei!');
      ctx.gemini.h.toolCalls([{ id: 'f', name: 'end_call', args: { reason: 'completed' } }]);
      const goodbye = marks(ctx).at(-1)!;
      ctx.gemini.h.inputTranscript('Oh, wait, my chest hurts so much.');
      await ctx.session.onMessage(markMessage(goodbye));
      expect(ctx.session.currentState).toBe('active');
      release();
      await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    });

    it('keeps the ending when Twilio sends stop during the hand-over', async () => {
      const ctx = await started(slow);
      ctx.gemini.h.inputTranscript('My chest hurts so much.');
      await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
      await ctx.session.onMessage(JSON.stringify({ event: 'stop' }));
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('emergency');
    });
  });

  it('tells Gemini not to repeat itself when the words and the tool both report it', async () => {
    const ctx = await started();
    ctx.gemini.h.toolCalls([{ id: 'e1', name: 'report_emergency', args: { quote: 'my chest', symptom: 'chest pain' } }]);
    ctx.gemini.h.inputTranscript('My chest hurts so much.');
    expect(ctx.gemini.texts).not.toContain(buildEmergencyReassuranceCue('Auntie Mei'));

    const other = await started();
    other.gemini.h.inputTranscript('My chest hurts so much.');
    other.gemini.h.toolCalls([{ id: 'e1', name: 'report_emergency', args: { quote: 'my chest', symptom: 'chest pain' } }]);
    expect(other.gemini.texts.filter((t) => t === buildEmergencyReassuranceCue('Auntie Mei'))).toHaveLength(1);
    expect(other.gemini.tools[0]).toMatchObject({ scheduling: 'WHEN_IDLE', response: { message: EMERGENCY_IN_PROGRESS_GUIDANCE } });
  });

  it('points the evidence at the start of the senior’s turn, not where its words arrived', async () => {
    const ctx = await started();
    const talk = async (ms: number) => {
      for (let i = 0; i < ms / 20; i++) await ctx.session.onMessage(mediaMessage());
    };
    await talk(1000);
    ctx.gemini.h.outputTranscript('How are you feeling?');
    await talk(3000);
    ctx.gemini.h.inputTranscript('My chest hurts so much.');
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    expect(ctx.emergency.raised[0]).toMatchObject({ startMs: 1000, endMs: 4000 });

    const other = await started();
    for (let i = 0; i < 50; i++) await other.session.onMessage(mediaMessage());
    other.gemini.h.outputTranscript('How are you?');
    for (let i = 0; i < 100; i++) await other.session.onMessage(mediaMessage());
    other.gemini.h.inputTranscript('Not great, I feel odd.');
    for (let i = 0; i < 50; i++) await other.session.onMessage(mediaMessage());
    other.gemini.h.toolCalls([{ id: 'e1', name: 'report_emergency', args: { quote: 'I feel odd', symptom: 'unwell' } }]);
    await vi.waitFor(() => expect(other.emergency.raised).toHaveLength(1));
    expect(other.emergency.raised[0]).toMatchObject({ startMs: 1000, endMs: 4000 });
  });

  it('fires once per category even when repeated', async () => {
    const ctx = await started();
    ctx.gemini.h.inputTranscript('Please help me.');
    ctx.gemini.h.outputTranscript('I am here.');
    ctx.gemini.h.inputTranscript('Please help me.');
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    expect(ctx.gemini.texts.filter((t) => t === buildEmergencyReassuranceCue('Auntie Mei'))).toHaveLength(1);
  });

  it('raises an emergency reported by the AI', async () => {
    const ctx = await started();
    ctx.gemini.h.toolCalls([{ id: 'e1', name: 'report_emergency', args: { quote: ' I feel so dizzy ', symptom: 'dizziness' } }]);
    expect(ctx.gemini.tools[0]).toMatchObject({ scheduling: 'INTERRUPT', response: { status: 'ok', message: EMERGENCY_TOOL_GUIDANCE } });
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    expect(ctx.emergency.raised[0]).toMatchObject({ category: 'reported_by_agent', quote: 'I feel so dizzy', symptom: 'dizziness', confidence: 0.8 });

    ctx.gemini.h.toolCalls([{ id: 'e2', name: 'report_emergency', args: {} }]);
    expect(ctx.gemini.tools[1]!.response.message).toMatch(/already/);
    expect(ctx.emergency.raised).toHaveLength(1);
  });

  it('uses a placeholder quote when the AI gives none', async () => {
    const ctx = await started();
    ctx.gemini.h.toolCalls([{ id: 'e1', name: 'report_emergency', args: { quote: '  ', symptom: 3 } }]);
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    expect(ctx.emergency.raised[0]).toMatchObject({ quote: 'Reported by KopiChat during the call', symptom: undefined });
  });

  it('retries recording the emergency', async () => {
    const ctx = await started();
    ctx.emergency.failures = 2;
    ctx.gemini.h.inputTranscript("I can't breathe");
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
  });

  it('keeps talking and allows a later retry when the emergency cannot be recorded', async () => {
    const ctx = await started({ timing: { emergencyAttempts: 2 } });
    ctx.emergency.failures = 2;
    ctx.gemini.h.inputTranscript("I can't breathe");
    await wait(30);
    expect(ctx.emergency.raised).toHaveLength(0);
    expect(ctx.socket.ofType('mark')).toHaveLength(0);
    expect(ctx.socket.closed).toBe(false);

    ctx.gemini.h.toolCalls([{ id: 'e', name: 'report_emergency', args: { quote: "I can't breathe", symptom: 'breathing' } }]);
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
  });

  it('overrides a pending goodbye', async () => {
    const ctx = await started();
    ctx.gemini.h.toolCalls([{ id: 'f', name: 'end_call', args: {} }]);
    ctx.gemini.h.inputTranscript('Wait, I think I am dying');
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 2000 });
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('emergency');
  });

  it('says that somebody is being reached, so the gateway probe holds off until the call is over', async () => {
    const ctx = await started();
    expect(ctx.emergencies.active).toBe(false);
    ctx.gemini.h.inputTranscript('My chest hurts so much.');
    expect(ctx.emergencies.active).toBe(true);
    await vi.waitFor(() => expect(ctx.session.currentState).toBe('done'), { timeout: 2000 });
    expect(ctx.emergencies.active).toBe(false);
  });

  it('stops saying so even when the emergency could not be recorded', async () => {
    const ctx = await started({ timing: { emergencyAttempts: 1 } });
    ctx.emergency.failures = 1;
    ctx.gemini.h.inputTranscript("I can't breathe");
    await wait(30);
    expect(ctx.emergency.raised).toHaveLength(0);
    expect(ctx.emergencies.active).toBe(true);
    await ctx.session.finish('resident');
    expect(ctx.emergencies.active).toBe(false);
  });
});

describe('VoiceCallSession: reconnects', () => {
  it('reconnects Gemini with the conversation so far', async () => {
    const ctx = await started();
    ctx.gemini.h.outputTranscript('How did you sleep?');
    ctx.gemini.h.inputTranscript('Very well.');
    ctx.gemini.h.closed('error: 1011');
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(2));
    const next = ctx.live.last;
    expect(next.setup.systemInstruction).toContain('KopiChat: How did you sleep?');
    expect(next.setup.systemInstruction).toContain('Auntie Mei: Very well.');
    expect(next.texts).toEqual([buildReconnectedCue('Auntie Mei')]);

    ctx.gemini.h.audio(loud24k());
    expect(ctx.socket.ofType('media')).toHaveLength(0);
    next.h.audio(loud24k());
    expect(ctx.socket.ofType('media')).toHaveLength(1);
  });

  it('resumes from the server handle instead of replaying the conversation', async () => {
    const ctx = await started();
    ctx.gemini.h.outputTranscript('How did you sleep?');
    ctx.gemini.h.inputTranscript('Very well.');
    ctx.gemini.h.resumable('handle-1');
    ctx.gemini.h.resumable('handle-2');
    ctx.gemini.h.closed('error: 1011');
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(2));
    const next = ctx.live.last;
    expect(next.setup.resumeHandle).toBe('handle-2');
    expect(next.setup.systemInstruction).not.toContain('Auntie Mei: Very well.');
    expect(next.texts).toEqual([]);
  });

  it('replays the conversation when the server will not take the handle', async () => {
    const ctx = await started();
    ctx.gemini.h.inputTranscript('Very well.');
    ctx.gemini.h.resumable('handle-1');
    ctx.live.rejectHandles = true;
    ctx.gemini.h.closed('error: 1011');
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(2));
    const next = ctx.live.last;
    expect(next.setup.resumeHandle).toBeUndefined();
    expect(next.setup.systemInstruction).toContain('Auntie Mei: Very well.');
    expect(next.texts).toEqual([buildReconnectedCue('Auntie Mei')]);
  });

  it('ignores a handle offered by a session that has already been replaced', async () => {
    const ctx = await started();
    const dead = ctx.gemini;
    dead.h.closed('x');
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(2));
    dead.h.resumable('stale');
    ctx.live.last.h.closed('y');
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(3));
    expect(ctx.live.last.setup.resumeHandle).toBeUndefined();
  });

  it('gives up after too many Gemini sessions', async () => {
    const ctx = await started({ timing: { maxLiveSessions: 2 } });
    ctx.gemini.h.closed('x');
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(2));
    ctx.live.last.h.closed('y');
    await vi.waitFor(() => expect(ctx.socket.closed).toBe(true));
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('gateway_error');
  });

  it('finishes instead of reconnecting when the call was already ending', async () => {
    const ctx = await started();
    askedToEnd(ctx);
    ctx.gemini.h.toolCalls([{ id: 'f', name: 'end_call', args: {} }]);
    ctx.gemini.h.closed('x');
    await vi.waitFor(() => expect(ctx.socket.closed).toBe(true));
    expect(ctx.live.sessions).toHaveLength(1);
  });

  it('closes a Gemini session that connects after the call ended', async () => {
    const ctx = await started();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const connect = ctx.live.connect.bind(ctx.live);
    vi.spyOn(ctx.live, 'connect').mockImplementation(async (s, h) => {
      await gate;
      return connect(s, h);
    });
    ctx.gemini.h.closed('x');
    await ctx.session.finish('resident');
    release();
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(2));
    await tick();
    expect(ctx.live.last.closed).toBe(true);
  });

  it('resumes a new media stream with the saved transcript', async () => {
    const ctx = await setup({
      call: {
        streams: 1,
        audioUri: 'gs://bucket/first.wav',
        transcript: [
          { speaker: 'agent', text: 'Have you eaten today?', startMs: 0, endMs: 2000 },
          { speaker: 'resident', text: 'Yes, chicken rice.', startMs: 2500, endMs: 4000 },
        ],
      },
    });
    await ctx.session.onMessage(startMessage());
    const gemini = ctx.live.last;
    expect(gemini.setup.systemInstruction).toContain('Auntie Mei: Yes, chicken rice.');
    expect(gemini.texts).toEqual([buildReconnectedCue('Auntie Mei')]);
    gemini.h.outputTranscript('Sorry about that.');
    await ctx.session.finish('agent');

    const call = (await ctx.store.getCall(IDS.residentId, IDS.callId))!;
    expect(call.streams).toBe(2);
    expect(call.transcript).toHaveLength(3);
    expect(call.transcript![2]).toMatchObject({ speaker: 'agent', text: 'Sorry about that.', startMs: 5000 });
    expect(call.audioUri).toBe('gs://bucket/first.wav');
    expect(call.extraAudioUris).toEqual([`gs://bucket/recordings/${IDS.residentId}/${IDS.callId}-s2.wav`]);
  });
});

describe('VoiceCallSession: what the logs can be asked afterwards', () => {
  const summaryOf = (ctx: Awaited<ReturnType<typeof started>>) =>
    ctx.logged.find((l) => l.msg === 'Gemini Live session summary')!.obj;

  it('counts the handles the server offered and the ones it could not resume from', async () => {
    const ctx = await started();
    ctx.gemini.h.resumable('handle-1');
    ctx.gemini.h.resumable('handle-2');
    ctx.gemini.h.notResumable();
    await ctx.session.finish('resident');
    const offered = ctx.logged.filter((l) => l.msg === 'Gemini Live offered a resumption handle');
    expect(offered).toHaveLength(1);
    expect(offered[0]!.obj).toMatchObject({ residentId: IDS.residentId, handleChars: 8 });
    expect(summaryOf(ctx)).toMatchObject({ handles: 2, unusableHandles: 1, sessions: 1 });
  });

  it('never writes a handle down, only how long it was', async () => {
    const ctx = await started();
    ctx.gemini.h.resumable('a-very-secret-looking-handle');
    await ctx.session.finish('resident');
    expect(JSON.stringify(ctx.logged)).not.toContain('a-very-secret-looking-handle');
  });

  it('says which of the two reconnect paths a call took', async () => {
    const resumed = await started();
    resumed.gemini.h.resumable('handle-1');
    resumed.gemini.h.closed('closed: 1006');
    await vi.waitFor(() => expect(resumed.live.sessions).toHaveLength(2));
    await resumed.session.finish('resident');
    expect(resumed.logged.map((l) => l.msg)).toContain('reconnected from a Gemini Live resumption handle');
    expect(summaryOf(resumed)).toMatchObject({ resumedFromHandle: 1, replayedTranscript: 0 });

    const replayed = await started();
    replayed.gemini.h.resumable('handle-1');
    replayed.live.rejectHandles = true;
    replayed.gemini.h.closed('closed: 1006');
    await vi.waitFor(() => expect(replayed.live.sessions).toHaveLength(2));
    await replayed.session.finish('resident');
    const fell = replayed.logged.find((l) => l.msg === 'reconnected by replaying the conversation, not from a handle')!;
    expect(fell.level).toBe('warn');
    expect(fell.obj).toMatchObject({ session: 2, offered: 1 });
    expect(summaryOf(replayed)).toMatchObject({ resumedFromHandle: 0, replayedTranscript: 1 });
  });

  it('reports the warning that the server is about to disconnect', async () => {
    const ctx = await started();
    ctx.gemini.h.goingAway('8s');
    await ctx.session.finish('resident');
    expect(ctx.logged.find((l) => l.msg === 'Gemini Live says it is about to close the session')!.obj).toMatchObject({ timeLeft: '8s' });
    expect(summaryOf(ctx)).toMatchObject({ goAways: 1 });
  });

  it('records how large the context grew, and when it got smaller instead', async () => {
    const ctx = await started();
    for (const promptTokens of [4_000, 11_000, 16_400, 8_300, 9_100]) ctx.gemini.h.usage({ promptTokens, totalTokens: promptTokens + 700 });
    ctx.gemini.h.usage({ promptTokens: 0, totalTokens: 0 });
    await ctx.session.finish('resident');
    expect(summaryOf(ctx)).toMatchObject({ peakPromptTokens: 16_400, contextShrinks: 1 });
  });

  it('still summarises a call that never got a conversation at all', async () => {
    const ctx = await setup();
    ctx.live.failures = 3;
    await ctx.session.onMessage(startMessage());
    expect(ctx.logged.find((l) => l.msg === 'Gemini Live session summary')!.obj).toMatchObject({ handles: 0, sessions: 1 });
  });
});

describe('VoiceCallSession: the forced drop', () => {
  const DROP = { residentId: IDS.residentId, afterSec: 0.15 } as const;

  it('is off unless it is configured', async () => {
    const ctx = await started();
    await wait(100);
    expect(ctx.gemini.dropped).toBe(false);
    expect(ctx.live.sessions).toHaveLength(1);
    expect(ctx.logged.some((l) => String(l.msg).includes('FORCE_LIVE_DROP'))).toBe(false);
  });

  it('drops the socket once and reconnects from the handle', async () => {
    const ctx = await started({ forcedLiveDrop: DROP });
    expect(ctx.logged.find((l) => String(l.msg).includes('FORCE_LIVE_DROP'))!.level).toBe('warn');
    ctx.gemini.h.resumable('handle-1');
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(2), { timeout: 2000 });
    expect(ctx.gemini.dropped).toBe(true);
    expect(ctx.live.last.setup.resumeHandle).toBe('handle-1');
    await wait(200);
    expect(ctx.live.sessions).toHaveLength(2);
    expect(ctx.live.last.dropped).toBe(false);
  });

  it('leaves every other resident alone', async () => {
    const ctx = await started({ forcedLiveDrop: { residentId: 'someone-else', afterSec: 0.05 } });
    await wait(100);
    expect(ctx.gemini.dropped).toBe(false);
    expect(ctx.live.sessions).toHaveLength(1);
  });

  it('does not interrupt a call that is arranging help', async () => {
    const ctx = await started({ forcedLiveDrop: { residentId: IDS.residentId, afterSec: 0.08 } });
    ctx.gemini.h.inputTranscript('I have terrible chest pain');
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1), { timeout: 2000 });
    await wait(80);
    expect(ctx.gemini.dropped).toBe(false);
    expect(ctx.live.sessions).toHaveLength(1);
  });
});

describe('VoiceCallSession: memory and analysis', () => {
  it('brings up plans from earlier calls and follows up a poor meal', async () => {
    const ctx = await setup();
    await ctx.store.addCalls([
      callDoc({
        id: '2026-10-01-1',
        startedAt: '2026-10-01T01:00:00.000Z',
        localDate: '2026-10-01',
        status: 'completed',
        analysisPending: false,
        analysis: {
          at: '2026-10-01T01:10:00.000Z',
          turns: 2,
          intake: { date: '2026-10-01', status: 'poor' },
          memory: { topics: ['the wet market'], plans: ['Rachel visits on Sunday'], likes: ['kopi-o kosong'] },
        },
      }),
    ]);
    await ctx.session.onMessage(startMessage());
    const instruction = ctx.live.last.setup.systemInstruction;
    expect(instruction).toContain('(2026-10-01) plan: Rachel visits on Sunday');
    expect(instruction).toContain('(2026-10-01) likes: kopi-o kosong');
    expect(instruction).toContain('had not been eating well');
  });

  it('starts anyway when earlier calls cannot be loaded', async () => {
    const ctx = await setup();
    vi.spyOn(ctx.store, 'listCalls').mockRejectedValueOnce(new Error('firestore down'));
    await ctx.session.onMessage(startMessage());
    expect(ctx.session.currentState).toBe('active');
    expect(ctx.live.last.setup.systemInstruction).not.toContain('Notes from earlier calls');
  });

  it('queues analysis once the transcript is saved', async () => {
    const ctx = await setup();
    const queued: string[] = [];
    ctx.deps.analysis = {
      request: async (residentId, callId, key) => {
        queued.push(`${residentId}/${callId}/${key}`);
      },
    };
    await ctx.session.onMessage(startMessage());
    await ctx.session.finish('resident');
    expect(queued).toEqual([`${IDS.residentId}/${IDS.callId}/s1`]);
    expect(ctx.socket.closed).toBe(true);
  });

  it('still ends the call when analysis cannot be queued or the transcript cannot be saved', async () => {
    const ctx = await setup();
    ctx.deps.analysis = { request: async () => { throw new Error('tasks down'); } };
    await ctx.session.onMessage(startMessage());
    await ctx.session.finish('resident');
    expect(ctx.socket.closed).toBe(true);
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.analysisPending).toBe(true);

    const unsaved = await setup();
    const queued: string[] = [];
    unsaved.deps.analysis = { request: async () => { queued.push('x'); } };
    const update = unsaved.store.updateCall.bind(unsaved.store);
    let writes = 0;
    vi.spyOn(unsaved.store, 'updateCall').mockImplementation(async (residentId, callId, fn) => {
      if (++writes > 1) throw new Error('firestore down');
      return update(residentId, callId, fn);
    });
    await unsaved.session.onMessage(startMessage());
    await unsaved.session.finish('resident');
    expect(queued).toEqual([]);
    expect(unsaved.socket.closed).toBe(true);
  });
});

describe('VoiceCallSession: reporting whether the gateway works', () => {
  const SPEND_CAP = 'closed: 1008 Spend cap breached for project: projects/871712096742 for service: aiplatform.googleapis.com';

  it('stops trying when the fault will meet every attempt the same way', async () => {
    const ctx = await setup();
    ctx.live.failures = 3;
    ctx.live.failWith = SPEND_CAP;
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.failures).toBe(2);
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.endedBy).toBe('gateway_error');
  });

  it('still retries a transient connect failure', async () => {
    const ctx = await setup();
    ctx.live.failures = 2;
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.sessions).toHaveLength(1);
    expect((await ctx.store.getGatewayBreaker())?.failures ?? 0).toBe(0);
  });

  it('does not reopen a session the server closed for a systemic reason', async () => {
    const ctx = await started();
    ctx.gemini.h.closed(SPEND_CAP);
    await vi.waitFor(() => expect(ctx.socket.closed).toBe(true));
    expect(ctx.live.sessions).toHaveLength(1);
  });

  it('writes down what Vertex AI said, so the next call is not placed blind', async () => {
    const ctx = await started();
    ctx.gemini.h.closed(SPEND_CAP);
    await vi.waitFor(() => expect(ctx.socket.closed).toBe(true));
    const b = (await ctx.store.getGatewayBreaker())!;
    expect(b).toMatchObject({ failures: 1, fault: 'systemic' });
    expect(b.reason).toContain('Spend cap breached');
  });

  it('records a transient fault as transient, so one dropped socket stops nothing', async () => {
    const ctx = await started({ timing: { maxLiveSessions: 1 } });
    ctx.gemini.h.closed('closed: 1006');
    await vi.waitFor(() => expect(ctx.socket.closed).toBe(true));
    expect(await ctx.store.getGatewayBreaker()).toMatchObject({ failures: 1, fault: 'transient' });
  });

  it('clears the fault when a call holds a conversation', async () => {
    const ctx = await started();
    await ctx.store.mutateGatewayBreaker((b) => ({ ...b, failures: 1, fault: 'systemic', lastFailedAt: '2026-10-02T00:00:00.000Z' }));
    await ctx.session.finish('agent');
    expect(await ctx.store.getGatewayBreaker()).toMatchObject({ failures: 0 });
  });

  it('says nothing either way when no session was ever established', async () => {
    const ctx = await setup();
    await ctx.session.finish('resident');
    expect(await ctx.store.getGatewayBreaker()).toBeNull();
  });

  it('raises the emergency even on a call that then reports the gateway broken', async () => {
    const ctx = await started();
    ctx.gemini.h.inputTranscript('I think I am having a heart attack');
    await vi.waitFor(() => expect(ctx.emergency.raised).toHaveLength(1));
    ctx.gemini.h.closed(SPEND_CAP);
    await vi.waitFor(() => expect(ctx.socket.closed).toBe(true));
    expect(ctx.emergency.raised).toHaveLength(1);
  });
});

describe('stepped no-response checks', () => {
  it('waits for playback, checks at 2.5/4/5 seconds, then flags continued silence under I1', async () => {
    vi.useFakeTimers();
    const ctx = await started({ silence: { intervalsSec: [2.5, 4, 5], promptSec: 5, prompts: 3 } });
    ctx.deps.noResponse = new SilenceEscalationHandler({ store: ctx.store, appBaseUrl: 'https://app.example', newId: () => 'silence-case' });
    try {
      ctx.gemini.h.audio(loud24k());
      ctx.gemini.h.turnComplete();
      await vi.advanceTimersByTimeAsync(10000);
      expect(ctx.gemini.texts.filter((t) => t === buildSilenceCheckCue('Auntie Mei', false))).toHaveLength(0);
      await ctx.session.onMessage(markMessage(await endMark(ctx)));
      for (const [i, sec] of [2.5, 4, 5].entries()) {
        await vi.advanceTimersByTimeAsync(sec * 1000 - 1);
        expect(ctx.gemini.texts.filter((t) => t === buildSilenceCheckCue('Auntie Mei', false))).toHaveLength(i);
        await vi.advanceTimersByTimeAsync(1);
        expect(ctx.gemini.texts.filter((t) => t === buildSilenceCheckCue('Auntie Mei', false))).toHaveLength(i + 1);
        await playedTurn(ctx);
      }
      await vi.advanceTimersByTimeAsync(4999);
      expect(ctx.gemini.texts).not.toContain(buildSilenceSignOffCue('Auntie Mei'));
      await vi.advanceTimersByTimeAsync(151);
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation).toMatchObject({ endedBy: 'silent_after_greeting', noResponseEscalated: true });
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation?.noResponseCaseId).toMatch(/^silence-[0-9a-f]{64}$/);
      expect((await ctx.store.listCasesByResident(IDS.residentId))[0]).toMatchObject({ rule: 'I1', autoUrgency: 'emergency' });
      expect(ctx.emergency.raised).toHaveLength(0);
    } finally {
      await ctx.session.finish('resident');
      vi.useRealTimers();
    }
  });

  it('cancels a pending silence ending when a late reply arrives', async () => {
    vi.useFakeTimers();
    const ctx = await started({ silence: { promptSec: 1, prompts: 1 } });
    try {
      await playedTurn(ctx);
      await vi.advanceTimersByTimeAsync(1000);
      await playedTurn(ctx);
      await vi.advanceTimersByTimeAsync(1000);
      ctx.gemini.h.inputTranscript('Yes, I can hear you');
      await vi.advanceTimersByTimeAsync(200);
      expect(ctx.session.currentState).toBe('active');
      await ctx.session.finish('resident');
      expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation).not.toHaveProperty('noResponseEscalated');
    } finally {
      await ctx.session.finish('resident');
      vi.useRealTimers();
    }
  });

  it('cancels the clock on audible input before its transcript arrives', async () => {
    vi.useFakeTimers();
    const ctx = await started({ silence: { promptSec: 1, prompts: 1 } });
    try {
      await playedTurn(ctx);
      await vi.advanceTimersByTimeAsync(900);
      for (let i = 0; i < 6; i++) await ctx.session.onMessage(mediaMessage(0x80));
      await vi.advanceTimersByTimeAsync(1000);
      expect(ctx.gemini.texts).not.toContain(buildSilenceCheckCue('Auntie Mei', false));
    } finally {
      await ctx.session.finish('resident');
      vi.useRealTimers();
    }
  });
});

it('does not infer no response when a model turn has no audio to play', async () => {
  vi.useFakeTimers();
  const ctx = await started({ silence: { promptSec: 1, prompts: 1 } });
  try {
    ctx.gemini.h.turnComplete();
    await ctx.session.onMessage(markMessage(await endMark(ctx)));
    await vi.advanceTimersByTimeAsync(10000);
    expect(ctx.gemini.texts).not.toContain(buildSilenceCheckCue('Auntie Mei', false));
    expect(await ctx.store.listCasesByResident(IDS.residentId)).toEqual([]);
  } finally {
    await ctx.session.finish('resident');
    vi.useRealTimers();
  }
});

it('does not let end_call skip the checks or erase an exhausted-silence ending', async () => {
  vi.useFakeTimers();
  const ctx = await started({ silence: { promptSec: 1, prompts: 1 } });
  const end = { id: 'end-silence', name: 'end_call', args: { reason: 'completed' } };
  try {
    await playedTurn(ctx);
    await vi.advanceTimersByTimeAsync(1000);
    ctx.gemini.h.toolCalls([end]);
    expect(ctx.gemini.tools.at(-1)!.response.status).toBe('error');
    expect(ctx.session.currentState).toBe('active');
    await playedTurn(ctx);
    await vi.advanceTimersByTimeAsync(1000);
    ctx.gemini.h.toolCalls([end]);
    expect(ctx.gemini.tools.at(-1)!.response.status).toBe('ok');
    await vi.advanceTimersByTimeAsync(151);
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.conversation).toMatchObject({ endedBy: 'silent_after_greeting', noResponseEscalated: true });
  } finally {
    await ctx.session.finish('resident');
    vi.useRealTimers();
  }
});

describe('approved staff follow-up question handed to a call', () => {
  const QUESTION = 'Did you sleep well last night?';
  const approved = {
    id: 'f1',
    topics: ['sleep' as const],
    question: QUESTION,
    summary: 'Checks how they slept.',
    status: 'approved' as const,
    createdAt: '2026-10-01T00:00:00.000Z',
    createdBy: { uid: 'staff-1', name: 'Wei Ming' },
    approvedAt: '2026-10-01T00:05:00.000Z',
    approvedBy: { uid: 'staff-1', name: 'Wei Ming' },
    attempts: 0,
  };
  const putCase = (ctx: Awaited<ReturnType<typeof setup>>, rule: 'I2' | 'I1' = 'I2') =>
    ctx.store.putCase({
      id: 'case-1',
      orgId: 'org-1',
      residentId: IDS.residentId,
      rule,
      autoUrgency: 'watch',
      status: 'open',
      detections: [],
      firstDetectedAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
      notifications: [],
      followUps: [approved],
    });

  it('puts the approved question into the prompt and marks it asked in this call', async () => {
    const ctx = await setup();
    await putCase(ctx);
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.last.setup.systemInstruction).toContain(`"${QUESTION}"`);
    const saved = (await ctx.store.getCase('case-1'))!.followUps![0]!;
    expect(saved).toMatchObject({ status: 'asked', attempts: 1, askedCallId: IDS.callId });
    await ctx.session.finish('resident');
  });

  it('does not ask on a call staff requested, which belongs to the moment and not to the schedule', async () => {
    const ctx = await setup({ call: { trigger: 'staff', requestedBy: 'staff-1' } });
    await putCase(ctx);
    await ctx.session.onMessage(startMessage());
    expect(ctx.live.last.setup.systemInstruction).not.toContain(QUESTION);
    expect((await ctx.store.getCase('case-1'))!.followUps![0]!.status).toBe('approved');
    await ctx.session.finish('resident');
  });

  it('does not ask for an emergency case, or one that is not approved yet', async () => {
    const emergency = await setup();
    await putCase(emergency, 'I1');
    await emergency.session.onMessage(startMessage());
    expect(emergency.live.last.setup.systemInstruction).not.toContain(QUESTION);
    await emergency.session.finish('resident');

    const waiting = await setup();
    await putCase(waiting);
    await waiting.store.mutateCase('case-1', (c) => ({ case: { ...c, followUps: [{ ...approved, status: 'proposed' }] }, events: [] }));
    await waiting.session.onMessage(startMessage());
    expect(waiting.live.last.setup.systemInstruction).not.toContain(QUESTION);
    await waiting.session.finish('resident');
  });

  it('still makes the call, and says so in the log, when the question cannot be read', async () => {
    const ctx = await setup();
    ctx.store.listCasesByResident = async () => {
      throw new Error('firestore unavailable');
    };
    await ctx.session.onMessage(startMessage());
    expect(ctx.session.currentState).toBe('active');
    expect(ctx.live.last.setup.systemInstruction).not.toContain(QUESTION);
    expect(ctx.logged.some((l) => l.level === 'warn' && l.obj.err === 'firestore unavailable')).toBe(true);
    await ctx.session.finish('resident');
  });

  it('hands the same question to a stream that reconnects, and counts it once', async () => {
    const ctx = await setup();
    await putCase(ctx);
    await ctx.session.onMessage(startMessage());
    await ctx.session.finish('resident');
    const again = await setup();
    await again.store.putCase((await ctx.store.getCase('case-1'))!);
    await again.session.onMessage(startMessage());
    expect(again.live.last.setup.systemInstruction).toContain(`"${QUESTION}"`);
    expect((await again.store.getCase('case-1'))!.followUps![0]).toMatchObject({ attempts: 1, askedCallId: IDS.callId });
    await again.session.finish('resident');
  });
});
