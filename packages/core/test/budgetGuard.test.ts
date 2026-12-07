import { describe, expect, it } from 'vitest';
import {
  USD,
  computeCallHoldMicros,
  currentBudgetMonth,
  estimateReviewMicros,
  estimateVoiceCallMicros,
  evaluateMonthlyBudget,
  expireAbandonedHolds,
  finalizeBudgetHold,
  formatCurrencyUsd,
  holdBudgetMicros,
  initMonthlyBudget,
  loadBudgetSettings,
  recordDirectSpend,
  totalCommittedMicros,
  type SpendLedger,
  type SpendPolicy,
} from '../src/budgetGuard.js';

const NOW = new Date('2026-10-08T05:00:00.000Z');
const policy: SpendPolicy = { capMicros: 100 * USD, stopAtFraction: 0.9, leaseMaxAgeMs: 6 * 3_600_000 };
const prices = loadBudgetSettings({}).prices;
const ledger = (over: Partial<SpendLedger> = {}): SpendLedger => ({ ...initMonthlyBudget('2026-10', NOW.toISOString()), ...over });
const lease = (id: string, micros: number, at = NOW.toISOString()) => ({ id, micros, at });

describe('budgetGuard arithmetic', () => {
  it('computes voice and post-call review costs and rounds upward', () => {
    expect(estimateVoiceCallMicros(60, prices)).toBe(prices.liveMicrosPerMin);
    expect(estimateVoiceCallMicros(30, prices)).toBe(prices.liveMicrosPerMin / 2);
    expect(estimateVoiceCallMicros(-5, prices)).toBe(0);
    expect(estimateReviewMicros(1_000_000, 0, prices)).toBe(prices.analysisInMicrosPerMillion);
    expect(estimateReviewMicros(0, 1_000_000, prices)).toBe(prices.analysisOutMicrosPerMillion);
    expect(estimateReviewMicros(1, 1, prices)).toBe(9);
    expect(computeCallHoldMicros(480, prices)).toBeGreaterThan(estimateVoiceCallMicros(480, prices));
  });

  it('loads list-price defaults and validates env overrides', () => {
    const d = loadBudgetSettings({});
    expect(d.prices.analysisInMicrosPerMillion).toBe(1.5 * USD);
    expect(d.prices.analysisOutMicrosPerMillion).toBe(7.5 * USD);
    expect(d.policy).toEqual({ capMicros: 70 * USD, stopAtFraction: 0.9, leaseMaxAgeMs: 6 * 3_600_000 });
    expect(d.policy.capMicros * d.policy.stopAtFraction).toBeLessThan(70 * USD);

    const custom = loadBudgetSettings({ AI_MONTHLY_CAP_USD: '12.5', GEMINI_PRICE_IN_PER_M: '1', AI_SPEND_STOP_FRACTION: '0.5' });
    expect(custom.policy.capMicros).toBe(12_500_000);
    expect(custom.prices.analysisInMicrosPerMillion).toBe(USD);
    expect(() => loadBudgetSettings({ AI_MONTHLY_CAP_USD: '-1' })).toThrow(/non-negative/);
    expect(() => loadBudgetSettings({ AI_SPEND_STOP_FRACTION: '1.5' })).toThrow(/at most 1/);

    expect(currentBudgetMonth(new Date('2026-01-31T23:59:59.000Z'))).toBe('2026-01');
    expect(formatCurrencyUsd(1_234_567)).toBe('$1.23');
  });
});

describe('monthly spend ceiling', () => {
  it('enforces stopAtFraction, holds, settlements, stale write-offs, and direct charges', () => {
    const l = ledger({ spentMicros: 10 * USD, leases: [lease('a', 5 * USD)] });
    expect(totalCommittedMicros(l)).toBe(15 * USD);
    expect(evaluateMonthlyBudget(l, policy)).toMatchObject({ spentMicros: 10 * USD, reservedMicros: 5 * USD, paused: false });
    expect(evaluateMonthlyBudget(ledger({ spentMicros: 90 * USD }), policy).paused).toBe(true);

    const near = ledger({ spentMicros: 89 * USD });
    expect(holdBudgetMicros(near, lease('big', 2 * USD), policy, NOW)).toBeNull();
    expect(holdBudgetMicros(near, lease('small', 1 * USD), policy, NOW)?.leases.map((x) => x.id)).toEqual(['small']);

    const held = holdBudgetMicros(ledger(), lease('c1', 5 * USD), policy, NOW)!;
    expect(holdBudgetMicros(held, lease('c1', 5 * USD), policy, NOW)!.leases).toHaveLength(1);
    expect(finalizeBudgetHold(held, 'c1', 2 * USD, NOW)).toMatchObject({ spentMicros: 2 * USD, leases: [] });
    expect(finalizeBudgetHold(held, 'c1', undefined, NOW).spentMicros).toBe(5 * USD);

    const old = new Date(NOW.getTime() - 7 * 3_600_000).toISOString();
    const swept = expireAbandonedHolds(ledger({ leases: [lease('stale', 3 * USD, old), lease('live', 1 * USD)] }), NOW, policy);
    expect(swept.spentMicros).toBe(3 * USD);
    expect(swept.leases.map((x) => x.id)).toEqual(['live']);

    expect(recordDirectSpend(ledger({ spentMicros: 95 * USD }), 2 * USD, NOW).spentMicros).toBe(97 * USD);
    expect(recordDirectSpend(ledger({ spentMicros: 95 * USD }), 0, NOW).spentMicros).toBe(95 * USD);
  });
});
