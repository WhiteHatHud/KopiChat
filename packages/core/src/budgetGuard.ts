/**
 * Atomic monthly AI spend ceiling in integer micro-USD.
 * Holds worst-case call cost before placing routine check-in calls while never blocking I1 emergencies.
 */

export interface SpendLease {
  id: string;
  micros: number;
  at: string;
}

export interface SpendLedger {
  month: string;
  spentMicros: number;
  leases: SpendLease[];
  updatedAt: string;
}

export interface SpendPolicy {
  capMicros: number;
  stopAtFraction: number;
  leaseMaxAgeMs: number;
}

export interface SpendPrices {
  liveMicrosPerMin: number;
  analysisInMicrosPerMillion: number;
  analysisOutMicrosPerMillion: number;
}

export const DEFAULT_SPEND_POLICY: Omit<SpendPolicy, 'capMicros'> = {
  stopAtFraction: 0.9,
  leaseMaxAgeMs: 6 * 3_600_000,
};

export const USD = 1_000_000;

export function initMonthlyBudget(month: string, at: string): SpendLedger {
  return { month, spentMicros: 0, leases: [], updatedAt: at };
}

export function currentBudgetMonth(now: Date): string {
  return now.toISOString().slice(0, 7);
}

export function estimateVoiceCallMicros(durationSec: number, p: SpendPrices): number {
  return Math.ceil((Math.max(0, durationSec) / 60) * p.liveMicrosPerMin);
}

export function estimateReviewMicros(inTokens: number, outTokens: number, p: SpendPrices): number {
  const inCost = (Math.max(0, inTokens) / 1_000_000) * p.analysisInMicrosPerMillion;
  const outCost = (Math.max(0, outTokens) / 1_000_000) * p.analysisOutMicrosPerMillion;
  return Math.ceil(inCost + outCost);
}

export function computeCallHoldMicros(
  maxConversationSec: number,
  p: SpendPrices,
  estimatedAnalysisTokens = 20_000,
): number {
  return estimateVoiceCallMicros(maxConversationSec, p) + estimateReviewMicros(estimatedAnalysisTokens, estimatedAnalysisTokens / 2, p);
}

export function expireAbandonedHolds(l: SpendLedger, now: Date, policy: SpendPolicy): SpendLedger {
  const cutoff = now.getTime() - policy.leaseMaxAgeMs;
  const stale = l.leases.filter((x) => Date.parse(x.at) < cutoff);
  if (!stale.length) return l;
  return {
    ...l,
    spentMicros: l.spentMicros + stale.reduce((a, x) => a + x.micros, 0),
    leases: l.leases.filter((x) => Date.parse(x.at) >= cutoff),
    updatedAt: now.toISOString(),
  };
}

export function totalCommittedMicros(l: SpendLedger): number {
  return l.spentMicros + l.leases.reduce((a, x) => a + x.micros, 0);
}

export interface SpendStatus {
  month: string;
  capMicros: number;
  spentMicros: number;
  reservedMicros: number;
  committedMicros: number;
  availableMicros: number;
  usedFraction: number;
  paused: boolean;
}

export function evaluateMonthlyBudget(l: SpendLedger, policy: SpendPolicy): SpendStatus {
  const committed = totalCommittedMicros(l);
  const budget = Math.floor(policy.capMicros * policy.stopAtFraction);
  return {
    month: l.month,
    capMicros: policy.capMicros,
    spentMicros: l.spentMicros,
    reservedMicros: committed - l.spentMicros,
    committedMicros: committed,
    availableMicros: Math.max(0, budget - committed),
    usedFraction: policy.capMicros > 0 ? committed / policy.capMicros : 1,
    paused: committed >= budget,
  };
}

export function holdBudgetMicros(l: SpendLedger, lease: SpendLease, policy: SpendPolicy, now: Date): SpendLedger | null {
  const base = expireAbandonedHolds(l, now, policy);
  if (base.leases.some((x) => x.id === lease.id)) return base;
  if (evaluateMonthlyBudget(base, policy).availableMicros < lease.micros) return null;
  return { ...base, leases: [...base.leases, lease], updatedAt: now.toISOString() };
}

export function finalizeBudgetHold(l: SpendLedger, leaseId: string, actualMicros: number | undefined, now: Date): SpendLedger {
  const lease = l.leases.find((x) => x.id === leaseId);
  if (!lease) return l;
  return {
    ...l,
    spentMicros: l.spentMicros + (actualMicros ?? lease.micros),
    leases: l.leases.filter((x) => x.id !== leaseId),
    updatedAt: now.toISOString(),
  };
}

export function recordDirectSpend(l: SpendLedger, micros: number, now: Date): SpendLedger {
  if (micros <= 0) return l;
  return { ...l, spentMicros: l.spentMicros + micros, updatedAt: now.toISOString() };
}

export function formatCurrencyUsd(micros: number): string {
  return `$${(micros / USD).toFixed(2)}`;
}

export interface SpendSettings {
  prices: SpendPrices;
  policy: SpendPolicy;
}

function parseUsdMicros(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  const v = raw === undefined || raw.trim() === '' ? fallback : Number(raw);
  if (!Number.isFinite(v) || v < 0) throw new Error(`${name} must be a non-negative number of US dollars`);
  return Math.round(v * USD);
}

/** Reads shared Vertex AI list prices and monthly ceiling from environment variables. */
export function loadBudgetSettings(env: Record<string, string | undefined>): SpendSettings {
  const stopRaw = env.AI_SPEND_STOP_FRACTION;
  const stopAtFraction =
    stopRaw === undefined || stopRaw.trim() === '' ? DEFAULT_SPEND_POLICY.stopAtFraction : Number(stopRaw);
  if (!Number.isFinite(stopAtFraction) || stopAtFraction <= 0 || stopAtFraction > 1) {
    throw new Error('AI_SPEND_STOP_FRACTION must be greater than 0 and at most 1');
  }
  return {
    prices: {
      liveMicrosPerMin: parseUsdMicros(env, 'GEMINI_LIVE_PRICE_PER_MIN', 0.15),
      analysisInMicrosPerMillion: parseUsdMicros(env, 'GEMINI_PRICE_IN_PER_M', 1.5),
      analysisOutMicrosPerMillion: parseUsdMicros(env, 'GEMINI_PRICE_OUT_PER_M', 7.5),
    },
    // Default $70/month cap (~S$94) stops routine daily check-ins at 90% ($63) while keeping headroom for emergency alerts.
    policy: { ...DEFAULT_SPEND_POLICY, capMicros: parseUsdMicros(env, 'AI_MONTHLY_CAP_USD', 70), stopAtFraction },
  };
}
