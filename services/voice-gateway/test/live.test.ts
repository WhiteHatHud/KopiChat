import { Behavior, EndSensitivity, FunctionResponseScheduling, Modality, type LiveServerMessage } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { int16PcmToBytes } from '../src/audio.js';
import { LIVE_AGENT_TOOLS, routeLiveServerMessage, VertexLiveClient, type LiveHandlers } from '../src/live.js';

function handlers() {
  return {
    audio: vi.fn(),
    inputTranscript: vi.fn(),
    outputTranscript: vi.fn(),
    interrupted: vi.fn(),
    turnComplete: vi.fn(),
    toolCalls: vi.fn(),
    resumable: vi.fn(),
    notResumable: vi.fn(),
    usage: vi.fn(),
    goingAway: vi.fn(),
    closed: vi.fn(),
  } satisfies LiveHandlers;
}

function fakeAi() {
  const session = { sendRealtimeInput: vi.fn(), sendToolResponse: vi.fn(), close: vi.fn() };
  let params: any;
  const ai = {
    live: {
      connect: vi.fn(async (p: any) => {
        params = p;
        return session;
      }),
    },
  };
  return { ai: ai as any, session, params: () => params };
}

describe('LIVE_AGENT_TOOLS', () => {
  it('declares non-blocking report_emergency and end_call', () => {
    expect(LIVE_AGENT_TOOLS.map((t) => t.name)).toEqual(['report_emergency', 'end_call']);
    expect(LIVE_AGENT_TOOLS.every((t) => t.behavior === Behavior.NON_BLOCKING)).toBe(true);
    expect(LIVE_AGENT_TOOLS[0]!.parameters?.required).toEqual(['quote', 'symptom']);
  });
});

describe('VertexLiveClient', () => {
  it('omits realtime configuration by default and retains explicit VAD settings on reconnect', async () => {
    const { ai, params } = fakeAi();
    await new VertexLiveClient(ai, 'gemini-3.8-live', 'Aoede').connect({ systemInstruction: '' }, handlers());
    expect(params().config).not.toHaveProperty('realtimeInputConfig');
    const detection = { silenceDurationMs: 2500, endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_LOW };
    const connector = new VertexLiveClient(ai, 'gemini-3.8-live', 'Aoede', detection);
    for (const resumeHandle of [undefined, 'resumable-1']) {
      await connector.connect({ systemInstruction: '', resumeHandle }, handlers());
      expect(params().config.realtimeInputConfig).toEqual({ automaticActivityDetection: detection });
    }
  });

  it('gives up on a handshake that hangs, and closes the session if it turns up later without reporting it', async () => {
    const session = { sendRealtimeInput: vi.fn(), sendToolResponse: vi.fn(), close: vi.fn() };
    let open!: (s: typeof session) => void;
    let callbacks: any;
    const ai = { live: { connect: vi.fn((p: any) => { callbacks = p.callbacks; return new Promise((r) => (open = r)); }) } } as any;
    const h = handlers();
    await expect(new VertexLiveClient(ai, 'm', 'v', undefined, 20).connect({ systemInstruction: '' }, h)).rejects.toThrow(/timed out/);
    callbacks.onerror({ message: 'late' });
    open(session);
    await new Promise((r) => setTimeout(r, 0));
    expect(session.close).toHaveBeenCalled();
    expect(h.closed).not.toHaveBeenCalled();
  });

  it('connects with audio output, transcription, the voice and the tools', async () => {
    const { ai, params } = fakeAi();
    await new VertexLiveClient(ai, 'gemini-3.8-live', 'Aoede').connect({ systemInstruction: 'be kind' }, handlers());
    const p = params();
    expect(p.model).toBe('gemini-3.8-live');
    expect(p.config).toMatchObject({
      responseModalities: [Modality.AUDIO],
      systemInstruction: 'be kind',
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      tools: [{ functionDeclarations: LIVE_AGENT_TOOLS }],
    });
  });

  it('asks for transparent resumption and a sliding context window', async () => {
    const { ai, params } = fakeAi();
    await new VertexLiveClient(ai, 'm', 'v').connect({ systemInstruction: '' }, handlers());
    expect(params().config.sessionResumption).toEqual({ transparent: true });
    const w = params().config.contextWindowCompression;
    expect(Number(w.slidingWindow.targetTokens)).toBeLessThan(Number(w.triggerTokens));
  });

  it('passes a previous handle back to the server', async () => {
    const { ai, params } = fakeAi();
    await new VertexLiveClient(ai, 'm', 'v').connect({ systemInstruction: '', resumeHandle: 'h1' }, handlers());
    expect(params().config.sessionResumption).toEqual({ transparent: true, handle: 'h1' });
  });

  it('sends 16 kHz PCM audio, text and tool responses', async () => {
    const { ai, session } = fakeAi();
    const live = await new VertexLiveClient(ai, 'm', 'v').connect({ systemInstruction: '' }, handlers());
    const pcm = new Int16Array([1, -2, 3]);
    live.sendAudio(pcm);
    expect(session.sendRealtimeInput).toHaveBeenCalledWith({ audio: { data: int16PcmToBytes(pcm).toString('base64'), mimeType: 'audio/pcm;rate=16000' } });
    live.sendText('[System] hi');
    expect(session.sendRealtimeInput).toHaveBeenCalledWith({ text: '[System] hi' });
    live.respondToTool({ id: 'f1', name: 'end_call', args: {} }, { status: 'ok' }, 'SILENT');
    expect(session.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: [{ id: 'f1', name: 'end_call', response: { status: 'ok' }, scheduling: FunctionResponseScheduling.SILENT }],
    });
  });

  it('routes messages and reports unexpected closes, but not our own', async () => {
    const { ai, session, params } = fakeAi();
    const h = handlers();
    const live = await new VertexLiveClient(ai, 'm', 'v').connect({ systemInstruction: '' }, h);
    const cb = params().callbacks;
    cb.onmessage({ serverContent: { turnComplete: true } });
    expect(h.turnComplete).toHaveBeenCalled();
    cb.onerror({ message: 'boom' });
    expect(h.closed).toHaveBeenCalledWith('error: boom');
    cb.onclose({ code: 1011, reason: 'internal' });
    expect(h.closed).toHaveBeenCalledWith('closed: 1011 internal');
    cb.onerror({});
    expect(h.closed).toHaveBeenCalledWith('error: unknown');

    h.closed.mockClear();
    live.close();
    expect(session.close).toHaveBeenCalled();
    cb.onclose({ code: 1000 });
    cb.onerror({ message: 'late' });
    expect(h.closed).not.toHaveBeenCalled();
  });

  it('drops the socket without claiming the close as ours', async () => {
    const { ai, session, params } = fakeAi();
    const h = handlers();
    const live = await new VertexLiveClient(ai, 'm', 'v').connect({ systemInstruction: '' }, h);
    live.drop();
    expect(session.close).toHaveBeenCalled();
    params().callbacks.onclose({ code: 1000, reason: '' });
    expect(h.closed).toHaveBeenCalledWith('closed: 1000');
  });
});

describe('routeLiveServerMessage', () => {
  it('decodes audio and forwards transcripts, interruptions and turn ends in order', () => {
    const h = handlers();
    const order: string[] = [];
    for (const k of Object.keys(h) as (keyof typeof h)[]) h[k].mockImplementation(() => order.push(k));
    const pcm = new Int16Array([100, -100]);
    routeLiveServerMessage(
      {
        serverContent: {
          inputTranscription: { text: 'hello' },
          interrupted: true,
          modelTurn: {
            parts: [
              { inlineData: { data: int16PcmToBytes(pcm).toString('base64'), mimeType: 'audio/pcm;rate=24000' } },
              { inlineData: { data: 'AAAA', mimeType: 'image/png' } },
              { text: 'ignored' },
            ],
          },
          outputTranscription: { text: 'hi there' },
          turnComplete: true,
        },
      } as LiveServerMessage,
      h,
    );
    expect(order).toEqual(['inputTranscript', 'interrupted', 'audio', 'outputTranscript', 'turnComplete']);
    expect([...h.audio.mock.calls[0]![0]]).toEqual([100, -100]);
    expect(h.inputTranscript).toHaveBeenCalledWith('hello');
    expect(h.outputTranscript).toHaveBeenCalledWith('hi there');
  });

  it('forwards tool calls with defaults for missing fields', () => {
    const h = handlers();
    routeLiveServerMessage({ toolCall: { functionCalls: [{ id: 'a', name: 'end_call', args: { reason: 'completed' } }, {}] } } as LiveServerMessage, h);
    expect(h.toolCalls).toHaveBeenCalledWith([
      { id: 'a', name: 'end_call', args: { reason: 'completed' } },
      { id: '', name: '', args: {} },
    ]);
  });

  it('keeps only the handles the server calls resumable, and says when it kept none', () => {
    const h = handlers();
    routeLiveServerMessage({ sessionResumptionUpdate: { newHandle: 'h1', resumable: true } } as LiveServerMessage, h);
    routeLiveServerMessage({ sessionResumptionUpdate: { newHandle: 'h2', resumable: false } } as LiveServerMessage, h);
    routeLiveServerMessage({ sessionResumptionUpdate: { resumable: true } } as LiveServerMessage, h);
    expect(h.resumable.mock.calls).toEqual([['h1']]);
    expect(h.notResumable).toHaveBeenCalledTimes(2);
  });

  it('forwards the token counts and the warning that the server is about to disconnect', () => {
    const h = handlers();
    routeLiveServerMessage({ usageMetadata: { promptTokenCount: 17_200, totalTokenCount: 17_900 } } as LiveServerMessage, h);
    routeLiveServerMessage({ usageMetadata: {} } as LiveServerMessage, h);
    routeLiveServerMessage({ goAway: { timeLeft: '10s' } } as LiveServerMessage, h);
    routeLiveServerMessage({ goAway: {} } as LiveServerMessage, h);
    expect(h.usage.mock.calls).toEqual([[{ promptTokens: 17_200, totalTokens: 17_900 }], [{ promptTokens: 0, totalTokens: 0 }]]);
    expect(h.goingAway.mock.calls).toEqual([['10s'], [undefined]]);
  });

  it('ignores empty messages', () => {
    const h = handlers();
    routeLiveServerMessage({} as LiveServerMessage, h);
    routeLiveServerMessage({ serverContent: {}, toolCall: { functionCalls: [] } } as unknown as LiveServerMessage, h);
    expect(Object.values(h).every((f) => f.mock.calls.length === 0)).toBe(true);
  });
});
