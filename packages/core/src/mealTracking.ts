import type { TriageLevel } from './triageLevel.js';

export type IntakeStatus = 'normal' | 'poor' | 'unknown';

export interface IntakeObservation {
  /** Senior-local calendar date in Singapore (YYYY-MM-DD). */
  date: string;
  status: IntakeStatus;
  /** Consecutive missed-meal days reported during that call (e.g. "haven't eaten properly for 3 days"). */
  reportedPoorDays?: number;
  /**
   * Hydration tracked separately from meals — critical in Singapore's tropical climate where
   * dehydration rapidly leads to dizziness, falls, or acute kidney injury in seniors.
   */
  fluids?: IntakeStatus;
}

export interface NutritionAssessment {
  poorIntakeDays: number;
  poorFluidDays: number;
  urgency: TriageLevel | null;
  /** Prompt KopiChat to check in on meals and hydration again during tomorrow's call. */
  followUpNextCall: boolean;
}

const DAY_MS = 86_400_000;

function calendarDayIndex(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid date: ${date}`);
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) throw new Error(`Invalid date: ${date}`);
  return Math.round(t / DAY_MS);
}

type IntakeKind = 'food' | 'fluids';

function readIntakeStatus(o: IntakeObservation, kind: IntakeKind): IntakeStatus {
  return kind === 'food' ? o.status : (o.fluids ?? 'unknown');
}

function reportedStreakLength(o: IntakeObservation, kind: IntakeKind): number {
  return kind === 'food' ? Math.max(1, o.reportedPoorDays ?? 1) : 1;
}

function observationWeight(o: IntakeObservation, kind: IntakeKind): number {
  return readIntakeStatus(o, kind) === 'poor' ? 1 + reportedStreakLength(o, kind) : 0;
}

/**
 * Counts consecutive days of poor food or fluid intake ending at the most recent observation.
 * A single missed-call day does not reset the streak so gaps do not hide ongoing skipped meals.
 */
function countConsecutivePoorDays(observations: IntakeObservation[], kind: IntakeKind): number {
  const byDay = new Map<number, IntakeObservation>();
  for (const o of observations) {
    if (readIntakeStatus(o, kind) === 'unknown') continue;
    const d = calendarDayIndex(o.date);
    const prev = byDay.get(d);
    if (!prev || observationWeight(o, kind) > observationWeight(prev, kind)) byDay.set(d, o);
  }
  const days = [...byDay.keys()].sort((a, b) => b - a);
  const latestDay = days[0];
  if (latestDay === undefined) return 0;

  let streak = 0;
  let best = 0;
  let expected = latestDay;
  for (const d of days) {
    const o = byDay.get(d)!;
    if (readIntakeStatus(o, kind) !== 'poor' || expected - d > 1) break;
    streak += 1;
    best = Math.max(best, streak - 1 + reportedStreakLength(o, kind));
    expected = d - 1;
  }
  return best;
}

export function streakSkippedMeals(observations: IntakeObservation[]): number {
  return countConsecutivePoorDays(observations, 'food');
}

export function streakLowHydration(observations: IntakeObservation[]): number {
  return countConsecutivePoorDays(observations, 'fluids');
}

/** I2: evaluates skipped meals and low hydration across recent calls. */
export function evaluateNutritionSignal(observations: IntakeObservation[]): NutritionAssessment {
  const poorIntakeDays = streakSkippedMeals(observations);
  const poorFluidDays = streakLowHydration(observations);
  let urgency: TriageLevel | null = null;
  if (poorIntakeDays >= 2 || poorFluidDays >= 2 || (poorIntakeDays >= 1 && poorFluidDays >= 1)) {
    urgency = 'urgent';
  } else if (poorFluidDays === 1) {
    urgency = 'action';
  } else if (poorIntakeDays === 1) {
    urgency = 'watch';
  }
  return { poorIntakeDays, poorFluidDays, urgency, followUpNextCall: poorIntakeDays > 0 || poorFluidDays > 0 };
}
