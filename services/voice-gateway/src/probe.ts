/**
 * Background health probe that verifies whether Gemini Live will accept sessions again after
 * the shared voice circuit breaker trips, without ringing any senior to test it.
 */
import { acquireVoiceProbePermit, logVoiceFailure, resetVoiceBreaker, type GatewayBreaker, type GatewayPolicy } from '@kopichat/core';
import type { Store } from '@kopichat/store';
import type { ActiveEmergencyTracker } from './emergency.js';
import type { LiveConnector, LiveHandlers, LiveSession } from './live.js';
import type { Logger } from './session.js';

const PROBE_INSTRUCTION = 'Connection test. Do not speak.';
const PROBE_TIMEOUT_MS = 15_000;

const IGNORED: LiveHandlers = {
  audio: () => {},
  inputTranscript: () => {},
  outputTranscript: () => {},
  interrupted: () => {},
  turnComplete: () => {},
  toolCalls: () => {},
  resumable: () => {},
  notResumable: () => {},
  usage: () => {},
  goingAway: () => {},
  closed: () => {},
};

export type HealthProbeOutcome =
  | { outcome: 'skipped'; reason: 'not_due' | 'emergency' | 'in_flight' }
  | { outcome: 'recovered' }
  | { outcome: 'still_down'; reason: string }
  /** The server neither accepted the session nor refused it, which says nothing either way. */
  | { outcome: 'inconclusive' };

export interface HealthProbeDeps {
  store: Store;
  live: LiveConnector;
  emergencies: ActiveEmergencyTracker;
  policy: GatewayPolicy;
  log: Logger;
  now?: () => Date;
  timeoutMs?: number;
}

type Attempt = { kind: 'ready' } | { kind: 'refused'; reason: string } | { kind: 'silent' };

export class VoiceGatewayProbe {
  private inFlight = false;
  private timer?: NodeJS.Timeout;

  constructor(private readonly deps: HealthProbeDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.run().catch((err: Error) => this.deps.log.error({ err: err.message }, 'gateway probe failed'));
    }, Math.min(60_000, this.deps.policy.cooldownMs));
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async run(): Promise<HealthProbeOutcome> {
    const now = this.deps.now ?? (() => new Date());
    if (this.deps.emergencies.active) return { outcome: 'skipped', reason: 'emergency' };
    if (this.inFlight) return { outcome: 'skipped', reason: 'in_flight' };
    const claimed = await this.deps.store.mutateGatewayBreaker((b) => acquireVoiceProbePermit(b, now(), this.deps.policy));
    if (!claimed) return { outcome: 'skipped', reason: 'not_due' };
    this.inFlight = true;
    try {
      const attempt = await this.attempt();
      if (attempt.kind === 'ready') {
        await this.deps.store.mutateGatewayBreaker((b) => resetVoiceBreaker(b, now()));
        this.deps.log.warn({ down: downFor(claimed, now()) }, 'Gemini Live accepted a probe session; check-in calls can go out again');
        return { outcome: 'recovered' };
      }
      if (attempt.kind === 'refused') {
        await this.deps.store.mutateGatewayBreaker((b) => logVoiceFailure(b, attempt.reason, now()));
        this.deps.log.warn({ reason: attempt.reason }, 'Gemini Live refused a probe session; check-in calls stay stopped');
        return { outcome: 'still_down', reason: attempt.reason };
      }
      this.deps.log.warn({ timeoutMs: this.timeout() }, 'Gemini Live neither accepted nor refused a probe session');
      return { outcome: 'inconclusive' };
    } finally {
      this.inFlight = false;
    }
  }

  private timeout(): number {
    return this.deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  }

  private async attempt(): Promise<Attempt> {
    let settle!: (a: Attempt) => void;
    const answer = new Promise<Attempt>((resolve) => {
      settle = resolve;
    });
    const clock = setTimeout(() => settle({ kind: 'silent' }), this.timeout());
    let session: LiveSession | undefined;
    let finished = false;
    void this.deps.live
      .connect(
        { systemInstruction: PROBE_INSTRUCTION },
        { ...IGNORED, ready: () => settle({ kind: 'ready' }), closed: (reason) => settle({ kind: 'refused', reason }) },
      )
      .then(
        (s) => {
          if (finished) s.close();
          else session = s;
        },
        (err: Error) => settle({ kind: 'refused', reason: err.message }),
      );
    try {
      return await answer;
    } finally {
      finished = true;
      clearTimeout(clock);
      session?.close();
    }
  }
}

/** Seconds the breaker has been tripped, for the log line announcing recovery. */
function downFor(b: GatewayBreaker, now: Date): number {
  return Math.round((now.getTime() - Date.parse(b.since ?? b.updatedAt)) / 1000);
}
