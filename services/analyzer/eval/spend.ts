/**
 * The monthly AI spend ledger, as the evaluation scripts see it.
 *
 * Writing to Firestore rather than to a throwaway in-memory store ensures every eval run's Gemini
 * usage is reflected in the shared monthly spend ledger. The run stops to show the current spend
 * if routine calls are already paused, and goes ahead on `--ignore-budget`, recording spend either way.
 */
import {
  currentBudgetMonth,
  estimateReviewMicros,
  evaluateMonthlyBudget,
  formatCurrencyUsd,
  initMonthlyBudget,
  loadBudgetSettings,
  recordDirectSpend,
  type SpendSettings,
  type SpendStatus,
} from '@kopichat/core';
import { FirestoreStore, type Store } from '@kopichat/store';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

export class EvalSpend {
  /** Recorded by this run, so the report can say what it cost rather than only estimating it. */
  spentMicros = 0;
  /** Charges whose write failed. Reported rather than swallowed, since the month is now short. */
  lostMicros = 0;
  private pending = 0;
  private writing: Promise<void> | null = null;

  constructor(
    private readonly store: Store,
    readonly settings: SpendSettings,
    /** The month as it stood when the run started, for the line the script prints. */
    readonly before: SpendStatus,
  ) {}

  /**
   * Records tokens that have already been spent, coalescing writes onto one in-flight mutation.
   */
  record(tokens: { in: number; out: number }): void {
    const micros = estimateReviewMicros(tokens.in, tokens.out, this.settings.prices);
    if (micros <= 0) return;
    this.spentMicros += micros;
    this.pending += micros;
    this.writing ??= this.drain();
  }

  private async drain(): Promise<void> {
    while (this.pending > 0) {
      const micros = this.pending;
      this.pending = 0;
      const now = new Date();
      try {
        await this.store.mutateSpendLedger(currentBudgetMonth(now), (l) => recordDirectSpend(l, micros, now));
      } catch {
        this.lostMicros += micros;
      }
    }
    this.writing = null;
  }

  /** Settles up before the script exits, so the last few requests are not lost to the process end. */
  async flush(): Promise<void> {
    await this.writing;
    if (this.pending > 0) await this.drain();
  }

  /** One line for the run's closing output. */
  describe(): string {
    const lost = this.lostMicros > 0 ? `, ${formatCurrencyUsd(this.lostMicros)} NOT recorded (ledger write failed)` : '';
    return `recorded ${formatCurrencyUsd(this.spentMicros)} to the ${this.before.month} ledger${lost}`;
  }
}

/** Raised instead of running, so the caller prints it and exits rather than spending. */
export class BudgetRefused extends Error {}

/** Why this run must not go ahead, or null. */
export function budgetRefusal(status: SpendStatus, stopAtFraction: number, ignoreBudget: boolean): string | null {
  if (!status.paused || ignoreBudget) return null;
  return (
    `${status.month} AI spend is ${formatCurrencyUsd(status.committedMicros)} of ${formatCurrencyUsd(status.capMicros)} ` +
    `(${Math.round(status.usedFraction * 100)}%), past the ${Math.round(stopAtFraction * 100)}% stop. ` +
    "Check-in calls have already stopped, and what is left is the margin that keeps Google's own spend cap from " +
    'cutting off a call that is already ringing. Raise AI_MONTHLY_CAP_USD, or re-run with --ignore-budget if this ' +
    'eval matters more than that margin.'
  );
}

/** Opens the real ledger and decides whether this run may proceed. */
export async function openEvalSpend(opts: { project: string; ignoreBudget: boolean }): Promise<EvalSpend> {
  const settings = loadBudgetSettings(process.env);
  const db = getFirestore(initializeApp({ projectId: opts.project }, `eval-spend-${Date.now()}`));
  db.settings({ ignoreUndefinedProperties: true });
  const store = new FirestoreStore(db);
  const month = currentBudgetMonth(new Date());

  let status: SpendStatus;
  try {
    const ledger = (await store.getSpendLedger(month)) ?? initMonthlyBudget(month, new Date().toISOString());
    status = evaluateMonthlyBudget(ledger, settings.policy);
  } catch (err) {
    if (!opts.ignoreBudget) {
      throw new BudgetRefused(
        `Cannot read the ${month} spend ledger (${(err as Error).message}). An eval run costs S$5-10 and none of it would be recorded. Re-run with --ignore-budget to spend anyway.`,
      );
    }
    status = evaluateMonthlyBudget(initMonthlyBudget(month, new Date().toISOString()), settings.policy);
  }

  const refusal = budgetRefusal(status, settings.policy.stopAtFraction, opts.ignoreBudget);
  if (refusal) throw new BudgetRefused(refusal);
  return new EvalSpend(store, settings, status);
}

/** The banner every eval prints before spending anything, so the month is on screen either way. */
export function spendBanner(s: EvalSpend): string {
  const b = s.before;
  return `month ${b.month}: ${formatCurrencyUsd(b.committedMicros)} of ${formatCurrencyUsd(b.capMicros)} committed (${Math.round(b.usedFraction * 100)}%), ${formatCurrencyUsd(b.availableMicros)} left before calls stop`;
}
