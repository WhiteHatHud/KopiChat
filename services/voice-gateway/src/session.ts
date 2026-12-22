import { randomUUID, timingSafeEqual } from 'node:crypto';
import {
  AcuteSymptomWatcher,
  categorizeVoiceError,
  containsAgentGoodbye,
  formatZonedCalendarDate,
  isBriefFarewellAck,
  isCallConsentValid,
  logVoiceFailure,
  pickDailyCheckItems,
  resetVoiceBreaker,
  seniorRequestedHangup,
  type ScreenItem,
  type Turn,
} from '@kopichat/core';
import {
  checkCallMediaExpiry,
  reserveNextFollowUp,
  type CallRecord,
  type CallStatus,
  type ConversationEnd,
  type EndChecks,
  type Resident,
  type Store,
} from '@kopichat/store';
import { errorCode } from './errorCode.js';
import { joinPcmChunks, muLawToPcm16, pcm16ToMuLaw, RateDownsampler24To8, RateUpsampler8To16 } from './audio.js';
import type { ActiveEmergencyTracker, AcuteEscalationInput, AcuteEscalator } from './emergency.js';
import type { LiveConnector, LiveHandlers, LiveSession, ToolCall, ToolScheduling } from './live.js';
import type { SilenceEscalator } from './noResponse.js';
import {
  buildEmergencyReassuranceCue,
  buildEmergencyToolGuidance,
  buildGreetingCue,
  buildReconnectedCue,
  buildResumeConversationCue,
  buildSilenceCheckCue,
  buildSilenceSignOffCue,
  buildTimeLimitCue,
  closingDeniedGuidance,
  composeKopiChatPrompt,
  EMERGENCY_IN_PROGRESS_GUIDANCE,
  extractPriorCallContext,
  spokenGoodbyeGuidance,
  type CallMemoryContext,
} from './prompt.js';
import { StereoCallRecorder } from './recorder.js';

export interface RecordingSink {
  /** Returns the gs:// URI. */
  save(path: string, wav: Buffer): Promise<string>;
}

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface AnalysisRequester {
  /** Schedules the post-call analysis; `key` distinguishes the media streams of one call. */
  request(residentId: string, callId: string, key: string): Promise<void>;
}

export interface VoiceSessionDeps {
  store: Store;
  live: LiveConnector;
  emergency: AcuteEscalator;
  /**
   * Where this call announces that somebody is being reached, so the health probe holds off.
   */
  emergencies?: ActiveEmergencyTracker;
  noResponse?: SilenceEscalator;
  recordings: RecordingSink;
  /** Without it the analysis worker's sweep picks the call up. */
  analysis?: AnalysisRequester;
  log: Logger;
  /**
   * Server-generated id of this connection. Until admission the `start` fields are client-supplied,
   * not ids, so a refusal is logged by this id only. Generated here when the caller gives none.
   */
  reqId?: string;
  config: {
    maxConversationSec: number;
    silence: { promptSec: number; prompts: number; intervalsSec?: number[] };
    /** See `VoiceGatewayConfig.forcedLiveDrop`. Absent in every deployment that is not being tested. */
    forcedLiveDrop?: { residentId: string; afterSec: number };
  };
  /** Overridable for tests. */
  timing?: Partial<VoiceSessionTiming>;
}

export interface VoiceSessionTiming {
  /** Seconds before the limit at which the AI is asked to wrap up. */
  wrapUpLeadSec: number;
  /** Give up waiting for the goodbye to finish playing. */
  endFallbackMs: number;
  /** After an emergency, close the stream even if the reassurance has not finished. */
  emergencyFallbackMs: number;
  /** After the reassurance has played, how long the senior has to start saying when it began. */
  emergencyAnswerMs: number;
  liveConnectAttempts: number;
  liveRetryDelayMs: number;
  /** Gemini sessions per media stream (first plus reconnects). */
  maxLiveSessions: number;
  emergencyAttempts: number;
  emergencyRetryDelayMs: number;
}

const DEFAULT_TIMING: VoiceSessionTiming = {
  wrapUpLeadSec: 45,
  endFallbackMs: 15_000,
  emergencyFallbackMs: 35_000,
  emergencyAnswerMs: 8_000,
  liveConnectAttempts: 3,
  liveRetryDelayMs: 300,
  maxLiveSessions: 3,
  emergencyAttempts: 5,
  emergencyRetryDelayMs: 500,
};

/** Audio sent to Gemini in 40 ms chunks (20–100 ms recommended). */
const SEND_SAMPLES = 640;
/** Audio buffered while Gemini connects (about 3 s). */
const MAX_PENDING_SAMPLES = 16_000 * 3;

export interface MediaStreamSocket {
  send(data: string): void;
  close(): void;
}

type State = 'waiting' | 'active' | 'finishing' | 'done';

/**
 * Endings that an emergency may still overwrite. The goodbye is still playing at this point, so if
 * the senior says something alarming on the way out, that is what the call ended for.
 */
const REPLACEABLE_END: ReadonlySet<ConversationEnd> = new Set(['agent', 'time_limit', 'silent_after_greeting', 'stopped_responding']);

function tokensMatch(expected: string | undefined, given: unknown): boolean {
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Media streams one call may open: the first plus reconnects. Keep in step with `MAX_STREAMS` in
 * services/telephony/src/bridge.ts, which stops asking for more at the same number. The gateway
 * enforces it as well, so a stream that Twilio did not ask for cannot be added to a call.
 */
export const MAX_STREAMS_PER_CALL = 3;

/** A stream is only for a call that is still being placed or is live (ADR 0006). */
const LIVE_CALL_STATUSES: ReadonlySet<CallStatus> = new Set(['scheduled', 'in_progress']);

/**
 * Whether this stream is the connection attempt the call allows (ADR 0008). A call with a
 * `connection` admits only its current attempt, once. A call from before attempts has none, and
 * only a stream that names none is admitted to it.
 */
function attemptAdmissible(c: CallRecord, attemptId: string | undefined): boolean {
  if (!c.connection) return attemptId === undefined;
  return attemptId !== undefined && c.connection.currentId === attemptId && c.connection.admittedId !== attemptId;
}

/** Totals across the call's media streams; absent while no check has ever held a call open. */
function addEndChecks(before: EndChecks | undefined, now: EndChecks): EndChecks | undefined {
  const sum = {
    refused: (before?.refused ?? 0) + now.refused,
    noFarewell: (before?.noFarewell ?? 0) + now.noFarewell,
    reopened: (before?.reopened ?? 0) + now.reopened,
  };
  return sum.refused + sum.noFarewell + sum.reopened ? sum : undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tidy = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * One Twilio media stream bridged to a Gemini Live session.
 * Twilio → μ-law 8 kHz → PCM 16 kHz → Gemini; Gemini → PCM 24 kHz → μ-law 8 kHz → Twilio.
 */
export class VoiceCallSession {
  private state: State = 'waiting';
  private readonly reqId: string;
  private readonly t: VoiceSessionTiming;
  private ids?: { residentId: string; callId: string };
  private resident?: Resident;
  private streamSid = '';
  private streamNo = 1;
  /** A stream slot was taken for this socket, so ending it must be recorded even before it is active. */
  private slotTaken = false;
  /** The connection attempt this socket answers (ADR 0008); absent for a call from before attempts. */
  private attemptId?: string;
  /** One `start` per socket: set as soon as one arrives, so a second cannot begin admission too. */
  private startSeen = false;
  /** How the socket ended before its start was admitted (a Twilio stop is not a drop), for the record once it is. */
  private earlyEnd?: ConversationEnd;
  private previousTurns: Turn[] = [];
  private prior?: CallMemoryContext;
  private items: readonly ScreenItem[] = [];
  /** One approved staff follow-up question this call was handed, to be put once. */
  private followUp?: string;
  /** Staff asked for this call outside the daily schedule. */
  private unscheduled = false;
  private offsetMs = 0;

  private live?: LiveSession;
  private liveGeneration = 0;
  private liveSessions = 0;
  /** True once a session was established, so a senior who hung up first is not read as a fault. */
  private liveReady = false;
  /** The Live API's own words for the latest failure; decides whether to retry. */
  private liveFailure?: string;
  /** Latest point the Live API said it could restore this conversation from. */
  private resumeHandle?: string;
  private readonly liveStats = {
    handles: 0,
    unusableHandles: 0,
    resumedFromHandle: 0,
    replayedTranscript: 0,
    goAways: 0,
    peakPromptTokens: 0,
    contextShrinks: 0,
  };
  private lastPromptTokens = 0;
  private forcedDropArmed = false;
  private pending: Int16Array[] = [];
  private pendingSamples = 0;
  private outgoing: Int16Array[] = [];
  private outgoingSamples = 0;

  private readonly recorder = new StereoCallRecorder();
  private readonly up = new RateUpsampler8To16();
  private readonly down = new RateDownsampler24To8();
  private watcher = new AcuteSymptomWatcher();
  private readonly turns: Turn[] = [];

  private emergency: 'none' | 'raising' | 'raised' | 'failed' = 'none';
  /**
   * Where KopiChat is in telling the senior that help is coming: the reassurance (which ends by
   * asking when it started), then the senior's answer, then KopiChat's reply to it.
   */
  private emergencyTalk: 'none' | 'reassuring' | 'awaiting_answer' | 'answered' | 'done' = 'none';
  /** The mark after the reassurance; its echo means the senior has heard the question. */
  private reassuranceMark?: string;
  /** The current turn's first audio came after the emergency began, so it is about the emergency. */
  private turnBeganInEmergency = false;
  private announced = false;
  private endReason?: ConversationEnd;
  private hangupMark?: string;
  private markSeq = 0;
  /** The system asked for the goodbye (time limit), so end_call needs no word from the senior. */
  private wrapUpSent = false;
  /** Turns KopiChat has left to actually say goodbye after the senior asked to finish. */
  private farewellTurns = 0;
  /** The ending is one the senior asked for, so the senior can take it back by talking. */
  private reopenable = false;
  /** What the senior has said since the goodbye began. */
  private sinceGoodbye = '';
  /** KopiChat is part-way through a turn: some audio or words arrived, and it has not completed. */
  private modelTurnOpen = false;
  /**
   * An end_call the senior did ask for, received while KopiChat was still speaking with no goodbye in
   * the words heard so far. Held until the turn completes so a trailing goodbye is not duplicated.
   */
  private pendingEnd?: { call: ToolCall; live: LiveSession | undefined };
  /** How often the checks kept the call open, so it can be counted across calls afterwards. */
  private readonly endChecks: EndChecks = { refused: 0, noFarewell: 0, reopened: 0 };
  private timers: NodeJS.Timeout[] = [];
  /** Separate from `timers` because it is restarted every time either side stops speaking. */
  private silenceTimer?: NodeJS.Timeout;
  private silencePrompts = 0;
  private silenceMark?: string;
  private silenceEscalated = false;
  private endGeneration = 0;
  private voicedFrames = 0;
  private turnHadAudio = false;
  private heardResident = false;

  constructor(
    private readonly deps: VoiceSessionDeps,
    private readonly socket: MediaStreamSocket,
  ) {
    this.t = { ...DEFAULT_TIMING, ...deps.timing };
    this.reqId = deps.reqId ?? randomUUID();
  }

  get currentState(): State {
    return this.state;
  }

  async onMessage(raw: string): Promise<void> {
    let msg: { event?: string; start?: any; streamSid?: string; media?: any; mark?: any };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.event) {
      case 'start':
        return this.onStart(msg).catch((err: unknown) => {
          // Before admission the ids are the client's. A store error can embed them (a Firestore
          // invalid-path message does), so it is logged by label only and the stream fails closed.
          if (this.slotTaken) throw err;
          this.deps.log.warn({ reqId: this.reqId, reason: 'start_error' }, 'rejected media stream');
          if (this.state === 'waiting') {
            this.state = 'done';
            this.socket.close();
          }
        });
      case 'media':
        return this.onMedia(msg.media);
      case 'mark':
        return this.onMark(msg.mark?.name);
      case 'stop':
        return this.finish(this.endReason ?? 'resident');
    }
  }

  /**
   * The socket closed without a `stop` from Twilio. Nothing here says the senior chose to leave, so
   * it is a dropped stream unless the gateway had already chosen an ending (ADR 0006).
   */
  async onSocketClosed(): Promise<void> {
    await this.finish(this.endReason ?? 'stream_dropped');
  }

  private async onStart(msg: { start?: any; streamSid?: string }): Promise<void> {
    if (this.state !== 'waiting' || this.startSeen) return;
    this.startSeen = true;
    const start = msg.start ?? {};
    const p = (start.customParameters ?? {}) as Record<string, unknown>;
    const residentId = typeof p.residentId === 'string' ? p.residentId : '';
    const callId = typeof p.callId === 'string' ? p.callId : '';
    this.streamSid = start.streamSid ?? msg.streamSid ?? '';
    const callSid = typeof start.callSid === 'string' ? start.callSid : '';
    const attemptId = typeof p.attemptId === 'string' && p.attemptId ? p.attemptId : undefined;

    const [call, resident] = residentId && callId
      ? await Promise.all([this.deps.store.getCall(residentId, callId), this.deps.store.getResident(residentId)])
      : [null, null];
    // The socket ended during the reads: no slot may be taken for it.
    if (this.state !== 'waiting') return;
    if (
      !call ||
      !attemptAdmissible(call, attemptId) ||
      !LIVE_CALL_STATUSES.has(call.status) ||
      (call.streams ?? 0) >= MAX_STREAMS_PER_CALL ||
      call.mediaExpiredAt ||
      !resident?.active ||
      !isCallConsentValid(resident.callConsent, call.consentRevision) ||
      !tokensMatch(call.streamToken, p.streamToken) ||
      // A stream names its Twilio call, and once the call has an id it has to be that one.
      !callSid ||
      (call.providerCallId && call.providerCallId !== callSid)
    ) {
      this.deps.log.warn({ reqId: this.reqId, reason: 'admission_refused' }, 'rejected media stream');
      this.state = 'done';
      this.socket.close();
      return;
    }

    this.ids = { residentId, callId };
    this.resident = resident;
    this.watcher = new AcuteSymptomWatcher();
    // The checks above read a copy, so the slot is taken again here, where reading and counting are
    // one step: of two simultaneous starts for the last slot only one gets it.
    let admitted = false;
    const updated = await this.deps.store.updateCall(residentId, callId, (c) => {
      // A transaction may run this more than once; only the run that wrote counts.
      admitted = false;
      // The socket may have ended while this write waited its turn; then it takes nothing.
      if (this.state !== 'waiting') return null;
      // Everything the first read decided is decided again on the current record: the status
      // webhook may have bound a Twilio id, or the token or media state may have changed since.
      if (
        !attemptAdmissible(c, attemptId) ||
        !LIVE_CALL_STATUSES.has(c.status) ||
        (c.streams ?? 0) >= MAX_STREAMS_PER_CALL ||
        c.mediaExpiredAt ||
        !tokensMatch(c.streamToken, p.streamToken) ||
        (c.providerCallId && c.providerCallId !== callSid)
      ) {
        return null;
      }
      admitted = true;
      return {
        ...c,
        streams: (c.streams ?? 0) + 1,
        ...(c.connection ? { connection: { ...c.connection, admittedId: attemptId! } } : {}),
        ...(!c.providerCallId ? { providerCallId: callSid } : {}),
      };
    });
    if (!admitted && this.state !== 'waiting') return;
    if (!admitted) {
      this.deps.log.warn({ reqId: this.reqId, reason: 'slot_refused' }, 'rejected media stream');
      this.state = 'done';
      this.socket.close();
      return;
    }
    this.streamNo = updated.streams ?? 1;
    this.attemptId = attemptId;
    // From here the call has used a stream, so however this one ends has to be written down.
    this.slotTaken = true;
    if (this.state !== 'waiting') {
      // The socket closed while the slot was being taken, and `finish` had nothing to record yet.
      await this.recordEndBeforeStart(residentId, callId);
      return;
    }
    this.previousTurns = call.transcript ?? [];
    // A reconnected stream must not treat the quiet after the drop as a senior who never spoke.
    this.heardResident = this.previousTurns.some((t) => t.speaker === 'resident');
    this.offsetMs = this.previousTurns.length ? this.previousTurns[this.previousTurns.length - 1]!.endMs + 1000 : 0;
    this.unscheduled = call.trigger === 'staff';
    // The rotation runs on the calendar, so a resumed stream asks the same questions as the first.
    // The set questions belong to the daily call; an extra call staff asked for is about now.
    this.items = this.unscheduled
      ? []
      : pickDailyCheckItems(
          resident.serviceStartedAt.slice(0, 10),
          call.localDate ?? formatZonedCalendarDate(new Date(), resident.timeZone),
        );
    // Reserve at most one approved staff follow-up question in a transaction.
    if (!this.unscheduled) {
      try {
        const claimed = await reserveNextFollowUp(this.deps.store, residentId, callId, new Date());
        if (claimed) {
          this.followUp = claimed.followUp.question;
          this.deps.log.info({ ...this.ids, caseId: claimed.caseId, followUp: claimed.followUp.id }, 'follow-up question handed to the call');
        }
      } catch (err) {
        this.deps.log.warn({ ...this.ids, err: (err as Error).message }, 'could not load the follow-up question');
      }
    }
    try {
      const recent = await this.deps.store.listCalls(residentId, { limit: 8 });
      this.prior = extractPriorCallContext(recent.filter((c) => c.id !== callId));
    } catch (err) {
      this.deps.log.warn({ ...this.ids, err: (err as Error).message }, 'could not load earlier calls');
    }
    // The senior hung up (or the start timed out) while the reads above were in flight.
    if (this.state !== 'waiting') return;
    this.state = 'active';
    this.deps.log.info({ ...this.ids, stream: this.streamNo }, 'media stream started');

    const remainingSec = Math.max(1, this.deps.config.maxConversationSec - Math.floor(this.offsetMs / 1000));
    this.timer((remainingSec - Math.min(this.t.wrapUpLeadSec, remainingSec / 2)) * 1000, () => {
      if (this.emergencyActive || this.endReason) return;
      this.wrapUpSent = true;
      this.live?.sendText(buildTimeLimitCue(this.name));
    });
    this.timer(remainingSec * 1000, () => {
      if (!this.emergencyActive) this.requestEnd('time_limit');
    });

    await this.connectLive(this.previousTurns.length > 0);
  }

  /** While help is being arranged the call must not end by itself. */
  private get emergencyActive(): boolean {
    return this.emergency === 'raising' || this.emergency === 'raised';
  }

  private get name(): string {
    return this.resident?.preferredName ?? 'there';
  }

  private timer(ms: number, fn: () => void): void {
    this.timers.push(setTimeout(fn, ms));
  }

  /**
   * Starts the clock on silence once KopiChat has stopped talking so an unresponsive call does not
   * silently run to the time limit.
   */
  private armSilence(): void {
    this.clearSilence();
    if (this.state !== 'active' || !this.live || this.endReason || this.emergencyActive) return;
    const { intervalsSec, promptSec } = this.deps.config.silence;
    const delay = intervalsSec?.[Math.min(this.silencePrompts, intervalsSec.length - 1)] ?? promptSec;
    this.silenceTimer = setTimeout(() => this.onSilence(), delay * 1000);
  }

  private clearSilence(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = undefined;
  }

  private onSilence(): void {
    this.silenceTimer = undefined;
    if (this.state !== 'active' || this.endReason || this.emergencyActive) return;
    if (++this.silencePrompts <= this.deps.config.silence.prompts) {
      this.live?.sendText(buildSilenceCheckCue(this.name, this.heardResident, this.unscheduled));
      // The next interval begins after this prompt is actually played.
      return;
    }
    const reason: ConversationEnd = this.heardResident ? 'stopped_responding' : 'silent_after_greeting';
    this.deps.log.warn({ ...this.ids, reason, prompts: this.silencePrompts - 1 }, 'no answer from the senior');
    this.silenceEscalated = true;
    this.live?.sendText(buildSilenceSignOffCue(this.name));
    this.requestEnd(reason);
  }

  private clockMs(): number {
    return this.offsetMs + this.recorder.elapsedMs;
  }

  private async connectLive(resume: boolean): Promise<void> {
    if (this.liveSessions >= this.t.maxLiveSessions) return this.finish('gateway_error');
    this.liveSessions++;
    const generation = ++this.liveGeneration;
    const handlers = this.handlers(generation);
    // With a handle the server still holds the conversation; without one replay the transcript.
    const setupFor = (handle?: string) => ({
      systemInstruction: composeKopiChatPrompt(
        this.name,
        handle ? [] : [...this.previousTurns, ...this.transcript()],
        this.prior,
        this.items,
        { unscheduled: this.unscheduled, ...(this.followUp ? { followUp: this.followUp } : {}) },
      ),
      ...(handle ? { resumeHandle: handle } : {}),
    });
    let handle = resume ? this.resumeHandle : undefined;
    let session: LiveSession | undefined;
    for (let attempt = 0; attempt < this.t.liveConnectAttempts && !session; attempt++) {
      try {
        session = await this.deps.live.connect(setupFor(handle), handlers);
      } catch (err) {
        const reason = (err as Error).message;
        this.liveFailure = reason;
        this.deps.log.warn({ ...this.ids, attempt, resumed: Boolean(handle), err: reason }, 'Gemini Live connect failed');
        if (categorizeVoiceError(reason) === 'systemic') break;
        // A handle the server will not take is worse than none: drop it and replay the transcript.
        handle = undefined;
        if (attempt + 1 < this.t.liveConnectAttempts) await sleep(this.t.liveRetryDelayMs * (attempt + 1));
      }
    }
    if (!session) return this.finish('gateway_error');
    if (this.state !== 'active' || generation !== this.liveGeneration) {
      session.close();
      return;
    }
    this.live = session;
    this.liveReady = true;
    if (!resume) session.sendText(buildGreetingCue(this.name));
    else if (!handle) {
      this.liveStats.replayedTranscript++;
      // Warn rather than info: falling back to transcript replay loses live audio context (relevant to I3).
      this.deps.log.warn({ ...this.ids, session: this.liveSessions, offered: this.liveStats.handles }, 'reconnected by replaying the conversation, not from a handle');
      session.sendText(buildReconnectedCue(this.name));
    } else {
      this.liveStats.resumedFromHandle++;
      this.deps.log.info({ ...this.ids, session: this.liveSessions, handleChars: handle.length }, 'reconnected from a Gemini Live resumption handle');
      this.armSilence();
    }
    this.armForcedDrop();
    if (this.pending.length) {
      session.sendAudio(joinPcmChunks(this.pending));
      this.pending = [];
      this.pendingSamples = 0;
    }
  }

  /**
   * Closes the Live socket once on purpose when `FORCE_LIVE_DROP` targets this resident to test
   * server-side session resumption. Never fires during an active emergency.
   */
  private armForcedDrop(): void {
    const drop = this.deps.config.forcedLiveDrop;
    if (!drop || this.forcedDropArmed || !this.ids || drop.residentId !== this.ids.residentId) return;
    this.forcedDropArmed = true;
    const generation = this.liveGeneration;
    this.deps.log.warn({ ...this.ids, afterSec: drop.afterSec }, 'FORCE_LIVE_DROP is set: this call will have its Gemini Live socket closed on purpose');
    this.timer(drop.afterSec * 1000, () => {
      if (this.state !== 'active' || generation !== this.liveGeneration || this.endReason || this.emergency !== 'none') return;
      this.deps.log.warn({ ...this.ids }, 'closing the Gemini Live socket to test resumption');
      this.live?.drop();
    });
  }

  private handlers(generation: number): LiveHandlers {
    const current = () => generation === this.liveGeneration && this.state === 'active';
    return {
      audio: (pcm) => {
        if (!current()) return;
        this.modelTurnOpen = true;
        this.onModelAudio(pcm);
      },
      inputTranscript: (text) => current() && this.onResidentText(text),
      outputTranscript: (text) => {
        if (!current()) return;
        this.modelTurnOpen = true;
        this.appendTurn('agent', text);
      },
      interrupted: () => {
        if (!current()) return;
        this.modelTurnOpen = false;
        this.sendTwilio({ event: 'clear', streamSid: this.streamSid });
        this.recorder.clearOutbound();
        this.down.reset();
      },
      turnComplete: () => {
        if (!current()) return;
        this.modelTurnOpen = false;
        if (this.farewellTurns) this.onFarewellTurn();
        const name = `t${++this.markSeq}`;
        this.sendTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name } });
        if (this.turnHadAudio && this.turnBeganInEmergency) this.onEmergencyTurn(name);
        if (this.endReason && this.mayHangUp) this.hangupMark = name;
        else if (this.turnHadAudio) this.silenceMark = name;
        this.turnHadAudio = false;
        this.turnBeganInEmergency = false;
      },
      toolCalls: (calls) => current() && calls.forEach((c) => this.onToolCall(c)),
      resumable: (handle) => {
        if (!current()) return;
        if (!this.liveStats.handles) this.deps.log.info({ ...this.ids, handleChars: handle.length }, 'Gemini Live offered a resumption handle');
        this.liveStats.handles++;
        this.resumeHandle = handle;
      },
      notResumable: () => {
        if (current()) this.liveStats.unusableHandles++;
      },
      usage: ({ promptTokens }) => {
        if (!current() || promptTokens <= 0) return;
        if (promptTokens < this.lastPromptTokens) this.liveStats.contextShrinks++;
        this.lastPromptTokens = promptTokens;
        this.liveStats.peakPromptTokens = Math.max(this.liveStats.peakPromptTokens, promptTokens);
      },
      goingAway: (timeLeft) => {
        if (!current()) return;
        this.liveStats.goAways++;
        this.deps.log.warn({ ...this.ids, timeLeft }, 'Gemini Live says it is about to close the session');
      },
      closed: (reason) => {
        if (!current()) return;
        this.deps.log.warn({ ...this.ids, reason }, 'Gemini Live session closed unexpectedly');
        this.live = undefined;
        this.clearSilence();
        this.silenceMark = undefined;
        this.turnHadAudio = false;
        this.liveFailure = reason;
        if (this.endReason) return void this.finish(this.endReason);
        if (categorizeVoiceError(reason) === 'systemic') return void this.finish('gateway_error');
        void this.connectLive(true);
      },
    };
  }

  private onMedia(media: { track?: string; payload?: string } | undefined): void {
    if (this.state !== 'active' || !media?.payload || (media.track && media.track !== 'inbound')) return;
    const mulaw = Buffer.from(media.payload, 'base64');
    this.recorder.appendInbound(mulaw);
    const decoded = muLawToPcm16(mulaw);
    const rms = Math.sqrt(decoded.reduce((sum, n) => sum + n * n, 0) / Math.max(1, decoded.length));
    // Do not treat KopiChat's own voice echo during playback as a senior answering a prompt.
    this.voicedFrames = this.silenceTimer && rms >= 328 ? this.voicedFrames + decoded.length : 0;
    // 120 ms of audible input cancels the silence clock before a late transcript arrives.
    if (this.voicedFrames >= 960) this.residentActivity();
    const pcm = this.up.process(decoded);
    if (!this.live) {
      this.pending.push(pcm);
      this.pendingSamples += pcm.length;
      while (this.pendingSamples > MAX_PENDING_SAMPLES) this.pendingSamples -= this.pending.shift()!.length;
      return;
    }
    this.outgoing.push(pcm);
    this.outgoingSamples += pcm.length;
    if (this.outgoingSamples >= SEND_SAMPLES) {
      this.live.sendAudio(joinPcmChunks(this.outgoing));
      this.outgoing = [];
      this.outgoingSamples = 0;
    }
  }

  private onModelAudio(pcm24k: Int16Array): void {
    this.clearSilence();
    this.silenceMark = undefined;
    const mulaw = pcm16ToMuLaw(this.down.process(pcm24k));
    if (!mulaw.length) return;
    if (!this.turnHadAudio && this.emergencyTalk !== 'none') this.turnBeganInEmergency = true;
    this.turnHadAudio = true;
    this.sendTwilio({ event: 'media', streamSid: this.streamSid, media: { payload: mulaw.toString('base64') } });
    this.recorder.appendOutbound(mulaw);
    // More speech after the goodbye: wait for the next turn to finish before hanging up.
    if (this.endReason) this.hangupMark = undefined;
  }

  private async onMark(name: unknown): Promise<void> {
    if (typeof name === 'string' && name === this.silenceMark) {
      this.silenceMark = undefined;
      this.armSilence();
    }
    if (typeof name === 'string' && name === this.reassuranceMark) this.onReassuranceHeard();
    if (this.endReason && typeof name === 'string' && name === this.hangupMark) await this.finish(this.endReason);
  }

  /** An emergency ending waits for the reassurance, the senior's answer and KopiChat's reply. */
  private get mayHangUp(): boolean {
    return this.endReason !== 'emergency' || this.emergencyTalk === 'done';
  }

  /** A turn of KopiChat's that began after the emergency has finished; its mark then hangs up. */
  private onEmergencyTurn(mark: string): void {
    if (this.emergencyTalk === 'reassuring') this.reassuranceMark = mark;
    else if (this.emergencyTalk === 'answered') this.emergencyTalk = 'done';
  }

  private onReassuranceHeard(): void {
    this.reassuranceMark = undefined;
    if (this.emergencyTalk !== 'reassuring') return;
    this.emergencyTalk = 'awaiting_answer';
    this.timer(this.t.emergencyAnswerMs, () => {
      if (this.emergencyTalk === 'awaiting_answer') this.emergencyTalkOver();
    });
  }

  /** Nothing more to say before the bridge: hang up once whatever is playing has played. */
  private emergencyTalkOver(): void {
    this.emergencyTalk = 'done';
    if (this.endReason !== 'emergency' || this.state !== 'active') return;
    const name = `end${++this.markSeq}`;
    this.hangupMark = name;
    this.sendTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name } });
  }

  private residentActivity(): void {
    this.clearSilence();
    this.silenceMark = undefined;
    this.silencePrompts = 0;
    if (this.endReason === 'silent_after_greeting' || this.endReason === 'stopped_responding') {
      this.endReason = undefined;
      this.hangupMark = undefined;
      this.endGeneration++;
      this.silenceEscalated = false;
    }
  }

  private appendTurn(speaker: Turn['speaker'], text: string): Turn {
    const now = this.clockMs();
    const last = this.turns[this.turns.length - 1];
    if (last && last.speaker === speaker) {
      last.text += text;
      last.endMs = now;
      return last;
    }
    const turn: Turn = { speaker, text, startMs: now, endMs: now };
    this.turns.push(turn);
    return turn;
  }

  private transcript(): Turn[] {
    return this.turns.map((t) => ({ ...t, text: tidy(t.text) })).filter((t) => t.text);
  }

  private onResidentText(text: string): void {
    this.heardResident = true;
    this.residentActivity();
    if (this.turns[this.turns.length - 1]?.speaker !== 'resident') this.watcher.endTurn();
    const turn = this.appendTurn('resident', text);
    if (this.emergencyTalk === 'awaiting_answer') this.emergencyTalk = 'answered';
    if (this.reopenable && (this.farewellTurns > 0 || this.endReason === 'agent')) {
      this.sinceGoodbye += ` ${text}`;
      if (!isBriefFarewellAck(this.sinceGoodbye)) this.reopen();
    }
    const [signal] = this.watcher.push(text, { startMs: turn.startMs, endMs: turn.endMs });
    // Already being raised (Gemini reported it first): a second cue would have KopiChat repeat itself.
    if (signal && !this.emergencyActive) {
      this.live?.sendText(buildEmergencyReassuranceCue(this.name));
      void this.raiseEmergency({ quote: signal.quote, category: signal.category, confidence: signal.confidence, startMs: this.spokenFromMs(turn), endMs: turn.endMs });
    }
  }

  /**
   * Estimates where the senior's turn began in the recording by anchoring to the end of KopiChat's
   * preceding turn, compensating for ASR transcript lag.
   */
  private spokenFromMs(turn: Turn): number {
    const i = this.turns.indexOf(turn);
    const before = i > 0 ? this.turns[i - 1] : this.previousTurns.at(-1);
    return before?.speaker === 'agent' ? Math.min(before.endMs, turn.startMs) : turn.startMs;
  }

  /** The senior's latest words, what KopiChat said just before them, and what KopiChat said since. */
  private latestExchange(): { resident: string; agentBefore: string; agentSince: string } {
    const turns = [...this.previousTurns, ...this.transcript()];
    let i = turns.length - 1;
    while (i >= 0 && turns[i]!.speaker !== 'resident') i--;
    const before = turns.slice(0, Math.max(i, 0)).filter((t) => t.speaker === 'agent').at(-1);
    return {
      resident: i >= 0 ? turns[i]!.text : '',
      agentBefore: i >= 0 ? (before?.text ?? '') : '',
      agentSince: turns.slice(i + 1).filter((t) => t.speaker === 'agent').map((t) => t.text).join(' '),
    };
  }

  /**
   * A tool call alone is not consent to hang up. The call ends only when (a) the senior's latest
   * words ask to finish or agree to KopiChat's closing question, and (b) KopiChat has delivered a
   * spoken goodbye; the mark then waits for playback to complete.
   */
  private onEndCall(call: ToolCall): void {
    const live = this.live;
    const ok = (message: string, scheduling: 'SILENT' | 'WHEN_IDLE') =>
      live?.respondToTool(call, { status: 'ok', retryable: false, message }, scheduling);
    // While KopiChat is checking on an unresponsive senior, the model may not hang up prematurely.
    if (this.silencePrompts > 0 && !this.silenceEscalated && !this.emergencyActive) {
      live?.respondToTool(call, { status: 'error', retryable: false, message: 'The unanswered-check sequence is still running. Wait for the senior to answer; do not hang up yet.' }, 'SILENT');
      return;
    }
    if (this.silenceEscalated && this.endReason && !this.emergencyActive) {
      ok('The call will end now.', 'SILENT');
      return this.requestEnd(this.endReason);
    }
    if (this.emergencyActive || this.endReason) return void ok('The call is already ending.', 'SILENT');
    const reason = call.args.reason;
    if (reason === 'wrong_person' || reason === 'voicemail' || this.wrapUpSent) {
      ok('The call will end now.', 'SILENT');
      return this.requestEnd('agent');
    }
    const said = this.latestExchange();
    if (!seniorRequestedHangup(said.resident, said.agentBefore)) {
      this.endChecks.refused++;
      this.deps.log.info({ ...this.ids, check: 'no_request', reason }, 'end_call refused: the senior has not asked to finish');
      live?.respondToTool(call, { status: 'error', retryable: false, message: closingDeniedGuidance() }, 'WHEN_IDLE');
      return;
    }
    this.reopenable = true;
    this.sinceGoodbye = '';
    if (containsAgentGoodbye(said.agentSince)) {
      ok('The call will end now.', 'SILENT');
      return this.requestEnd('agent');
    }
    if (this.modelTurnOpen) {
      this.pendingEnd = { call, live };
      this.farewellTurns = 1;
      return;
    }
    this.farewellTurns = 2;
    ok(spokenGoodbyeGuidance(), 'WHEN_IDLE');
  }

  /** Answers an end_call held until its turn completed; dropped if Gemini has since reconnected. */
  private answerPendingEnd(status: 'ok' | 'error', message: string, scheduling: ToolScheduling): void {
    const pending = this.pendingEnd;
    this.pendingEnd = undefined;
    if (pending && pending.live === this.live) pending.live?.respondToTool(pending.call, { status, retryable: false, message }, scheduling);
  }

  /** KopiChat finished speaking after the senior asked to end: hang up only if that was a goodbye. */
  private onFarewellTurn(): void {
    if (this.emergencyActive) {
      this.farewellTurns = 0;
      this.answerPendingEnd('error', 'Not ended: help is being arranged.', 'SILENT');
      return;
    }
    if (containsAgentGoodbye(this.latestExchange().agentSince)) {
      this.farewellTurns = 0;
      this.answerPendingEnd('ok', 'The call will end now.', 'SILENT');
      return this.requestEnd('agent');
    }
    if (this.pendingEnd) {
      this.farewellTurns = 2;
      return this.answerPendingEnd('ok', spokenGoodbyeGuidance(), 'WHEN_IDLE');
    }
    if (--this.farewellTurns > 0) return;
    this.reopenable = false;
    this.endChecks.noFarewell++;
    this.deps.log.info({ ...this.ids, check: 'no_farewell' }, 'end_call held: KopiChat did not say goodbye');
  }

  /** The senior started talking during the goodbye: the call continues. */
  private reopen(): void {
    this.endChecks.reopened++;
    this.deps.log.info({ ...this.ids, check: 'reopened' }, 'ending taken back: the senior kept talking');
    this.farewellTurns = 0;
    this.reopenable = false;
    this.sinceGoodbye = '';
    this.answerPendingEnd('error', 'Not ended: the senior started talking again.', 'SILENT');
    if (this.endReason === 'agent') {
      this.endReason = undefined;
      this.hangupMark = undefined;
      this.endGeneration++;
    }
    this.live?.sendText(buildResumeConversationCue(this.name));
  }

  private onToolCall(call: ToolCall): void {
    const live = this.live;
    if (call.name === 'end_call') return this.onEndCall(call);
    if (call.name === 'report_emergency') {
      const quote = typeof call.args.quote === 'string' && call.args.quote.trim() ? call.args.quote.trim() : 'Reported by KopiChat during the call';
      const symptom = typeof call.args.symptom === 'string' ? call.args.symptom : undefined;
      if (this.emergencyActive) return void live?.respondToTool(call, { status: 'ok', retryable: false, message: EMERGENCY_IN_PROGRESS_GUIDANCE }, 'WHEN_IDLE');
      live?.respondToTool(call, { status: 'ok', retryable: false, message: buildEmergencyToolGuidance() }, 'INTERRUPT');
      const now = this.clockMs();
      const said = this.turns.findLast((t) => t.speaker === 'resident');
      void this.raiseEmergency({ quote, category: 'reported_by_agent', confidence: 0.8, symptom, startMs: said ? this.spokenFromMs(said) : now, endMs: now });
      return;
    }
    live?.respondToTool(call, { status: 'error', retryable: false, message: `Unknown tool ${call.name}. Do not call it again.` }, 'SILENT');
  }

  private async raiseEmergency(input: Omit<AcuteEscalationInput, 'resident' | 'callId'>): Promise<void> {
    if (this.emergencyActive || !this.resident || !this.ids) return;
    this.emergency = 'raising';
    this.emergencyTalk = 'reassuring';
    const interrupted = this.endReason && REPLACEABLE_END.has(this.endReason) ? this.endReason : undefined;
    if (interrupted) {
      this.endReason = undefined;
      this.hangupMark = undefined;
      this.endGeneration++;
    }
    this.announced = true;
    this.deps.emergencies?.enter();
    this.clearSilence();
    this.deps.log.warn({ ...this.ids, category: input.category }, 'EMERGENCY detected during call');
    for (let attempt = 0; attempt < this.t.emergencyAttempts; attempt++) {
      try {
        await this.deps.emergency.raise({ ...input, resident: this.resident, callId: this.ids.callId });
        this.emergency = 'raised';
        break;
      } catch (err) {
        this.deps.log.error({ ...this.ids, attempt, err: (err as Error).message }, 'failed to record emergency');
        if (attempt + 1 < this.t.emergencyAttempts) await sleep(this.t.emergencyRetryDelayMs * 2 ** attempt);
      }
    }
    if (this.emergency !== 'raised') {
      // Without the record the telephony service cannot bridge; keep the senior talking to KopiChat.
      this.emergency = 'failed';
      this.emergencyTalk = 'none';
      this.reassuranceMark = undefined;
      if (interrupted) this.requestEnd(interrupted);
      return;
    }
    this.endForEmergency();
  }

  /** Hands the stream to the bridge once KopiChat has finished reassuring the senior (`emergencyTalk`). */
  private endForEmergency(): void {
    if (this.state !== 'active' || (this.endReason && !REPLACEABLE_END.has(this.endReason))) return;
    this.clearSilence();
    this.endReason = 'emergency';
    this.hangupMark = undefined;
    const generation = ++this.endGeneration;
    this.timer(this.t.emergencyFallbackMs, () => {
      if (generation === this.endGeneration && this.endReason) void this.finish(this.endReason);
    });
    if (this.emergencyTalk === 'done') this.emergencyTalkOver();
  }

  /** Ends after the current speech has played (Twilio echoes the mark), or after a fallback delay. */
  private requestEnd(reason: ConversationEnd, fallbackMs = this.t.endFallbackMs): void {
    if (this.state !== 'active' || (this.endReason && !REPLACEABLE_END.has(this.endReason))) return;
    this.clearSilence();
    this.endReason = reason;
    const name = `end${++this.markSeq}`;
    this.hangupMark = name;
    this.sendTwilio({ event: 'mark', streamSid: this.streamSid, mark: { name } });
    const generation = ++this.endGeneration;
    this.timer(fallbackMs, () => {
      if (generation === this.endGeneration && this.endReason) void this.finish(this.endReason);
    });
  }

  private sendTwilio(msg: object): void {
    if (this.state === 'active') this.socket.send(JSON.stringify(msg));
  }

  /**
   * The socket ended after its slot was taken but before the stream was active. The ending is
   * written for this stream's slot, replacing an earlier stream's ending and never a later one's.
   */
  /**
   * This stream no longer speaks for the call: a newer attempt has been reserved (or, for a call
   * from before attempts, a later stream has already ended). Decided on the record being written.
   */
  private supersededOn(c: CallRecord): boolean {
    return c.connection ? c.connection.currentId !== this.attemptId : (c.conversation?.stream ?? 0) > this.streamNo;
  }

  private async recordEndBeforeStart(residentId: string, callId: string): Promise<void> {
    const stream = this.streamNo;
    try {
      await this.deps.store.updateCall(residentId, callId, (c) =>
        (c.connection ? this.supersededOn(c) || c.conversation?.attemptId === this.attemptId : (c.conversation?.stream ?? 0) >= stream)
          ? null
          : { ...c, conversation: { endedBy: this.earlyEnd ?? 'stream_dropped', at: new Date().toISOString(), stream, ...(this.attemptId ? { attemptId: this.attemptId } : {}) } },
      );
    } catch (err) {
      this.deps.log.error({ residentId, callId, code: errorCode(err) }, 'failed to record a stream that ended while starting');
    }
  }

  /**
   * Saves why the conversation ended before closing the socket: Twilio then asks the telephony
   * service what to do next, and that decision reads this record.
   */
  async finish(reason: ConversationEnd): Promise<void> {
    if (this.state === 'finishing' || this.state === 'done') return;
    const started = this.state === 'active' || this.slotTaken;
    this.state = 'finishing';
    if (this.announced) {
      this.announced = false;
      this.deps.emergencies?.leave();
    }
    for (const t of this.timers) clearTimeout(t);
    this.clearSilence();
    this.liveGeneration++;
    this.live?.close();
    this.live = undefined;
    if (!started || !this.ids) {
      this.earlyEnd = reason;
      this.state = 'done';
      this.socket.close();
      return;
    }
    const ids = this.ids;
    const at = new Date().toISOString();
    const transcript = [...this.previousTurns, ...this.transcript()];
    let saved = false;
    let raiseAlert = false;
    try {
      const org = this.resident ? await this.deps.store.getOrganization(this.resident.orgId) : null;
      let stale = false;
      let claimed = false;
      const silenceReason = this.silenceEscalated && !!this.resident && !!this.deps.noResponse && (reason === 'silent_after_greeting' || reason === 'stopped_responding');
      const alertKey = this.attemptId ?? `s${this.streamNo}`;
      const updated = await this.deps.store.updateCall(ids.residentId, ids.callId, (c): CallRecord | null => {
        // Decided on the current record before anything is written: a newer attempt has been
        // reserved, so this stream's late finish writes nothing to the conversation, transcript or
        // analysis flag, and may not raise an alert.
        stale = this.supersededOn(c);
        claimed = false;
        if (stale) return null;
        const checks = addEndChecks(c.conversation?.endChecks, this.endChecks);
        const keep = !checkCallMediaExpiry(c, org?.callMediaRetention, new Date(at)).expired;
        // The right to raise the alert is claimed in the write that records this ending, so only the
        // attempt whose ending is committed can raise it, and only once.
        const alert = keep && silenceReason && c.conversation?.silenceAlertAttemptId !== alertKey;
        claimed = alert;
        return {
          ...c,
          ...(keep ? { transcript } : {}),
          conversation: {
            endedBy: reason,
            at,
            stream: this.streamNo,
            ...(this.attemptId ? { attemptId: this.attemptId } : {}),
            ...(checks ? { endChecks: checks } : {}),
            ...(alert ? { silenceAlertAttemptId: alertKey } : {}),
            ...(this.silenceEscalated && (reason === 'silent_after_greeting' || reason === 'stopped_responding') ? { noResponseEscalated: true } : {}),
          },
          analysisPending: keep,
        };
      });
      saved = !stale && updated.analysisPending;
      raiseAlert = claimed;
    } catch (err) {
      this.deps.log.error({ ...ids, code: errorCode(err) }, 'failed to save transcript');
    }
    if (saved && raiseAlert && this.resident && this.deps.noResponse && (reason === 'silent_after_greeting' || reason === 'stopped_responding')) {
      try {
        const noResponseCaseId = await this.deps.noResponse.flag({ resident: this.resident, kind: reason, at, claim: { callId: ids.callId, ...(this.attemptId ? { attemptId: this.attemptId } : {}), stream: this.streamNo } });
        // Attached only while this stream's ending is still the latest.
        await this.deps.store.updateCall(ids.residentId, ids.callId, (c) =>
          this.supersededOn(c) ? null : { ...c, conversation: { ...c.conversation!, noResponseCaseId } },
        );
      } catch (err) {
        // The saved escalation marker lets post-call analysis make the flag if this write failed.
        this.deps.log.error({ ...ids, code: errorCode(err) }, 'failed to flag the unanswered checks');
      }
    }
    this.socket.close();
    if (saved && this.deps.analysis) {
      try {
        await this.deps.analysis.request(ids.residentId, ids.callId, `s${this.streamNo}`);
      } catch (err) {
        this.deps.log.error({ ...ids, code: errorCode(err) }, 'failed to queue analysis');
      }
    }
    this.deps.log.info({ ...ids, reason, turns: transcript.length, endChecks: this.endChecks }, 'conversation ended');
    this.deps.log.info({ ...ids, sessions: this.liveSessions, ...this.liveStats }, 'Gemini Live session summary');
    await this.reportGateway(reason);

    try {
      const call = await this.deps.store.getCall(ids.residentId, ids.callId);
      const org = this.resident ? await this.deps.store.getOrganization(this.resident.orgId) : null;
      if (!call || checkCallMediaExpiry(call, org?.callMediaRetention, new Date()).expired) {
        this.state = 'done';
        return;
      }
      const uri = await this.deps.recordings.save(`recordings/${ids.residentId}/${ids.callId}-s${this.streamNo}.wav`, this.recorder.toWav());
      await this.deps.store.updateCall(ids.residentId, ids.callId, (c) => ({
        ...c,
        ...(c.audioUri && c.audioUri !== uri ? { extraAudioUris: [...new Set([...(c.extraAudioUris ?? []), uri])] } : { audioUri: uri }),
        ...(c.mediaExpiredAt ? { mediaPurgeDueAt: new Date().toISOString() } : {}),
      }));
    } catch (err) {
      this.deps.log.error({ ...ids, err: (err as Error).message }, 'failed to save recording');
    }
    this.state = 'done';
  }

  /**
   * Reports whether Gemini Live could hold a conversation into the shared voice circuit breaker.
   * Never throws.
   */
  private async reportGateway(reason: ConversationEnd): Promise<void> {
    const failed = reason === 'gateway_error' && this.liveFailure !== undefined;
    if (!failed && !this.liveReady) return;
    const now = new Date();
    try {
      await this.deps.store.mutateGatewayBreaker((b) =>
        failed ? logVoiceFailure(b, this.liveFailure, now) : resetVoiceBreaker(b, now),
      );
    } catch (err) {
      this.deps.log.error({ ...this.ids, err: (err as Error).message }, 'failed to record gateway health');
    }
  }
}
