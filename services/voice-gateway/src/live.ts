import {
  Behavior,
  FunctionResponseScheduling,
  Modality,
  Type,
  type AutomaticActivityDetection,
  type FunctionDeclaration,
  type GoogleGenAI,
  type LiveServerMessage,
  type Session,
} from '@google/genai';
import { bytesToInt16Pcm, int16PcmToBytes } from './audio.js';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type ToolScheduling = 'INTERRUPT' | 'WHEN_IDLE' | 'SILENT';

/** Events from the model, already decoded. */
export interface LiveHandlers {
  /**
   * The server accepted the session and will take audio.
   * Optional because only the background health probe needs this event explicitly.
   */
  ready?(): void;
  audio(pcm24k: Int16Array): void;
  inputTranscript(text: string): void;
  outputTranscript(text: string): void;
  interrupted(): void;
  turnComplete(): void;
  toolCalls(calls: ToolCall[]): void;
  /** Most recent resumable handle the server offered to restore the conversation from. */
  resumable(handle: string): void;
  /** Server offered a handle mid-generation that cannot safely be resumed from. */
  notResumable(): void;
  /** Token usage reported for the completed turn (full session context). */
  usage(tokens: { promptTokens: number; totalTokens: number }): void;
  /** Server announced it will close the connection shortly (normal path for transparent resumption). */
  goingAway(timeLeft: string | undefined): void;
  /** The session ended unexpectedly; not called after `close()`. */
  closed(reason: string): void;
}

export interface LiveSession {
  sendAudio(pcm16k: Int16Array): void;
  /** Instruction from the system (not senior speech). */
  sendText(text: string): void;
  respondToTool(call: ToolCall, response: Record<string, unknown>, scheduling: ToolScheduling): void;
  close(): void;
  /**
   * Closes the socket the way a network fault would, allowing `closed` to fire and session
   * resumption to be verified.
   */
  drop(): void;
}

export interface LiveSetup {
  systemInstruction: string;
  /** From a previous session of the same call; the server restores the conversation from it. */
  resumeHandle?: string;
  /** Optional BCP-47 language tag when overriding the voice model's default locale. */
  languageCode?: string;
}

/**
 * Sliding-window context compression trigger so an ordinary 3–5 minute check-in stays untouched
 * while an extended call is shortened cleanly at a turn boundary.
 */
const COMPRESSION = { triggerTokens: '16000', slidingWindow: { targetTokens: '8000' } };

export interface LiveConnector {
  connect(setup: LiveSetup, handlers: LiveHandlers): Promise<LiveSession>;
}

export const LIVE_AGENT_TOOLS: FunctionDeclaration[] = [
  {
    name: 'report_emergency',
    description:
      'Call immediately when the senior describes a possible acute medical emergency happening now, for example chest pain or ' +
      'pressure, trouble breathing, being unable to move or get up, face drooping, slurred speech or sudden weakness, ' +
      'fainting, heavy bleeding, feeling they are dying, or asking for help.',
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        quote: { type: Type.STRING, description: "The senior's own words, verbatim." },
        symptom: { type: Type.STRING, description: 'Short description of the problem, e.g. "chest pain".' },
      },
      required: ['quote', 'symptom'],
    },
  },
  {
    name: 'end_call',
    description:
      'Hang up. Only after the senior has said they want to finish, or said yes to "Would you like to end our call now?", and you have said goodbye. ' +
      'For the wrong person or voicemail, call it straight away with that reason. The call is only ended if the senior really asked.',
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        reason: { type: Type.STRING, enum: ['completed', 'resident_request', 'wrong_person', 'voicemail'] },
      },
      required: ['reason'],
    },
  },
];

/** Gemini Live API on Gemini Enterprise Agent Platform (Vertex AI), authenticated by the service account. */
export class VertexLiveClient implements LiveConnector {
  constructor(
    private readonly ai: Pick<GoogleGenAI, 'live'>,
    private readonly model: string,
    private readonly voice: string,
    private readonly activityDetection?: AutomaticActivityDetection,
    /** A handshake still open after this counts as a failed attempt, rather than silence on the line. */
    private readonly connectTimeoutMs = 10_000,
  ) {}

  async connect(setup: LiveSetup, handlers: LiveHandlers): Promise<LiveSession> {
    let closedByUs = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const connecting = this.ai.live.connect({
      model: this.model,
      config: {
        responseModalities: [Modality.AUDIO],
        systemInstruction: setup.systemInstruction,
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } },
          ...(setup.languageCode ? { languageCode: setup.languageCode } : {}),
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{ functionDeclarations: LIVE_AGENT_TOOLS }],
        ...(this.activityDetection ? { realtimeInputConfig: { automaticActivityDetection: this.activityDetection } } : {}),
        sessionResumption: { transparent: true, ...(setup.resumeHandle ? { handle: setup.resumeHandle } : {}) },
        contextWindowCompression: COMPRESSION,
      },
      callbacks: {
        onmessage: (m) => routeLiveServerMessage(m, handlers),
        onerror: (e) => {
          if (!closedByUs) handlers.closed(`error: ${(e as { message?: string }).message ?? 'unknown'}`);
        },
        onclose: (e) => {
          if (!closedByUs) handlers.closed(`closed: ${(e as { code?: number }).code ?? ''} ${(e as { reason?: string }).reason ?? ''}`.trim());
        },
      },
    });
    // The handlers are shared with the next attempt, so a late session must not report anything.
    connecting.then((late) => timedOut && late.close(), () => undefined);
    let session: Session;
    try {
      session = await Promise.race([
        connecting,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = closedByUs = true;
            reject(new Error(`Gemini Live connect timed out after ${this.connectTimeoutMs} ms`));
          }, this.connectTimeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return {
      sendAudio: (pcm) => session.sendRealtimeInput({ audio: { data: int16PcmToBytes(pcm).toString('base64'), mimeType: 'audio/pcm;rate=16000' } }),
      sendText: (text) => session.sendRealtimeInput({ text }),
      respondToTool: (call, response, scheduling) =>
        session.sendToolResponse({
          functionResponses: [{ id: call.id, name: call.name, response, scheduling: FunctionResponseScheduling[scheduling] }],
        }),
      close: () => {
        closedByUs = true;
        session.close();
      },
      drop: () => session.close(),
    };
  }
}

export function routeLiveServerMessage(m: LiveServerMessage, h: LiveHandlers): void {
  if (m.setupComplete) h.ready?.();
  const c = m.serverContent;
  if (c) {
    if (c.inputTranscription?.text) h.inputTranscript(c.inputTranscription.text);
    if (c.interrupted) h.interrupted();
    for (const part of c.modelTurn?.parts ?? []) {
      const data = part.inlineData?.data;
      if (data && part.inlineData?.mimeType?.startsWith('audio/')) h.audio(bytesToInt16Pcm(Buffer.from(data, 'base64')));
    }
    if (c.outputTranscription?.text) h.outputTranscript(c.outputTranscription.text);
    if (c.turnComplete) h.turnComplete();
  }
  const u = m.usageMetadata;
  if (u) h.usage({ promptTokens: u.promptTokenCount ?? 0, totalTokens: u.totalTokenCount ?? 0 });
  if (m.goAway) h.goingAway(m.goAway.timeLeft);
  const r = m.sessionResumptionUpdate;
  if (r) {
    if (r.resumable && r.newHandle) h.resumable(r.newHandle);
    else h.notResumable();
  }
  const calls = m.toolCall?.functionCalls ?? [];
  if (calls.length) {
    h.toolCalls(calls.map((f) => ({ id: f.id ?? '', name: f.name ?? '', args: (f.args ?? {}) as Record<string, unknown> })));
  }
}
