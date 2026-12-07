/**
 * Shared circuit breaker guarding the Gemini Live voice gateway across Cloud Run instances
 * so routine daily calls are not dialled when Vertex AI cannot hold a session.
 */

export type GatewayFault = 'systemic' | 'transient';

export interface GatewayBreaker {
  failures: number;
  fault?: GatewayFault;
  reason?: string;
  since?: string;
  lastFailedAt?: string;
  probedAt?: string;
  updatedAt: string;
}

export interface GatewayPolicy {
  transientFailures: number;
  cooldownMs: number;
  probeStaleMs: number;
}

const UNTESTED_COOLDOWNS = 4;
const DEFAULT_COOLDOWN_MS = 15 * 60_000;

export const DEFAULT_GATEWAY_POLICY: GatewayPolicy = {
  transientFailures: 3,
  cooldownMs: DEFAULT_COOLDOWN_MS,
  probeStaleMs: UNTESTED_COOLDOWNS * DEFAULT_COOLDOWN_MS,
};

export function createHealthyBreaker(at: string): GatewayBreaker {
  return { failures: 0, updatedAt: at };
}

const SYSTEMIC_ERROR_PATTERNS: readonly RegExp[] = [
  /^closed: 1008\b/,
  /spend[ _]cap/i,
  /billing/i,
  /quota/i,
  /resource[ _]exhausted/i,
  /permission[ _]denied/i,
  /unauthenticated/i,
  /api[ _]key/i,
  /does not have access/i,
  /not[ _]found/i,
  /not supported/i,
];

export function categorizeVoiceError(reason: string | undefined): GatewayFault {
  const r = reason?.trim();
  if (!r) return 'transient';
  return SYSTEMIC_ERROR_PATTERNS.some((p) => p.test(r)) ? 'systemic' : 'transient';
}

export function logVoiceFailure(b: GatewayBreaker, reason: string | undefined, now: Date): GatewayBreaker {
  const at = now.toISOString();
  return {
    failures: b.failures + 1,
    fault: categorizeVoiceError(reason),
    ...(reason?.trim() ? { reason: reason.trim() } : {}),
    since: b.failures === 0 || !b.since ? at : b.since,
    lastFailedAt: at,
    ...(b.probedAt ? { probedAt: b.probedAt } : {}),
    updatedAt: at,
  };
}

export function resetVoiceBreaker(b: GatewayBreaker, now: Date): GatewayBreaker {
  if (b.failures === 0 && !b.probedAt) return b;
  return createHealthyBreaker(now.toISOString());
}

export type GatewayVerdict = 'working' | 'probe' | 'down';

function isBreakerTripped(b: GatewayBreaker, policy: GatewayPolicy): boolean {
  if (b.failures === 0) return false;
  return b.fault === 'systemic' || b.failures >= policy.transientFailures;
}

function msSinceLastCheck(b: GatewayBreaker, now: Date): number {
  const last = Math.max(Date.parse(b.lastFailedAt ?? b.updatedAt), b.probedAt ? Date.parse(b.probedAt) : 0);
  return now.getTime() - last;
}

export function checkVoiceAvailability(b: GatewayBreaker | null | undefined, now: Date, policy: GatewayPolicy): GatewayVerdict {
  if (!b || !isBreakerTripped(b, policy)) return 'working';
  return msSinceLastCheck(b, now) >= policy.probeStaleMs ? 'probe' : 'down';
}

export function acquireVoiceCallPermit(
  b: GatewayBreaker | null | undefined,
  now: Date,
  policy: GatewayPolicy,
): GatewayBreaker | null {
  const current = b ?? createHealthyBreaker(now.toISOString());
  switch (checkVoiceAvailability(current, now, policy)) {
    case 'working':
      return current;
    case 'probe':
      return { ...current, probedAt: now.toISOString(), updatedAt: now.toISOString() };
    case 'down':
      return null;
  }
}

export function acquireVoiceProbePermit(
  b: GatewayBreaker | null | undefined,
  now: Date,
  policy: GatewayPolicy,
): GatewayBreaker | null {
  if (!b || !isBreakerTripped(b, policy) || msSinceLastCheck(b, now) < policy.cooldownMs) return null;
  return { ...b, probedAt: now.toISOString(), updatedAt: now.toISOString() };
}

export function loadVoiceBreakerConfig(env: Record<string, string | undefined>): GatewayPolicy {
  const raw = env.GATEWAY_COOLDOWN_SEC;
  const sec = raw === undefined || raw.trim() === '' ? DEFAULT_GATEWAY_POLICY.cooldownMs / 1000 : Number(raw);
  if (!Number.isInteger(sec) || sec < 60 || sec > 86_400) {
    throw new Error('GATEWAY_COOLDOWN_SEC must be an integer number of seconds between 60 and 86400');
  }
  const failRaw = env.GATEWAY_TRANSIENT_FAILURES;
  const failures = failRaw === undefined || failRaw.trim() === '' ? DEFAULT_GATEWAY_POLICY.transientFailures : Number(failRaw);
  if (!Number.isInteger(failures) || failures < 1 || failures > 20) {
    throw new Error('GATEWAY_TRANSIENT_FAILURES must be an integer between 1 and 20');
  }
  return { transientFailures: failures, cooldownMs: sec * 1000, probeStaleMs: sec * 1000 * UNTESTED_COOLDOWNS };
}
