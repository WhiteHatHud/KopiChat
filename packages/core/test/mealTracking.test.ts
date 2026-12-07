import { describe, expect, it } from 'vitest';
import {
  evaluateNutritionSignal,
  streakLowHydration,
  streakSkippedMeals,
  type IntakeObservation,
  type IntakeStatus,
} from '../src/mealTracking.js';

const poor = (date: string, reportedPoorDays?: number): IntakeObservation => ({ date, status: 'poor', reportedPoorDays });
const normal = (date: string): IntakeObservation => ({ date, status: 'normal' });
const unknown = (date: string): IntakeObservation => ({ date, status: 'unknown' });

describe('unreviewed (unknown) meal days', () => {
  it('does not reset an ongoing streak of skipped meals', () => {
    expect(streakSkippedMeals([poor('2026-09-30'), unknown('2026-10-01'), poor('2026-10-02')])).toBe(2);
    expect(streakSkippedMeals([poor('2026-09-30'), normal('2026-10-01'), poor('2026-10-02')])).toBe(1);
    expect(evaluateNutritionSignal([poor('2026-09-30'), unknown('2026-10-01'), poor('2026-10-02')]).urgency).toBe('urgent');
    expect(streakSkippedMeals([poor('2026-10-01'), unknown('2026-10-02')])).toBe(1);
    expect(streakSkippedMeals([unknown('2026-10-01'), unknown('2026-10-02')])).toBe(0);
    expect(streakSkippedMeals([poor('2026-09-29'), unknown('2026-09-30'), unknown('2026-10-01'), poor('2026-10-02')])).toBe(1);
  });
});

describe('streakSkippedMeals (I2)', () => {
  it('counts consecutive poor meal days regardless of input order or month boundary', () => {
    expect(streakSkippedMeals([])).toBe(0);
    expect(streakSkippedMeals([poor('2026-10-01'), normal('2026-10-02')])).toBe(0);
    expect(streakSkippedMeals([poor('2026-10-02')])).toBe(1);
    expect(streakSkippedMeals([poor('2026-10-02'), normal('2026-09-30'), poor('2026-10-01')])).toBe(2);
    expect(streakSkippedMeals([poor('2026-09-30'), poor('2026-10-01')])).toBe(2);
    expect(streakSkippedMeals([poor('2026-09-28'), poor('2026-10-02')])).toBe(1);
    expect(streakSkippedMeals([poor('2026-10-02', 3)])).toBe(3);
    expect(streakSkippedMeals([poor('2026-10-01', 2), poor('2026-10-02')])).toBe(3);
    expect(streakSkippedMeals([normal('2026-10-02'), poor('2026-10-02')])).toBe(1);
  });

  it('rejects malformed dates', () => {
    expect(() => streakSkippedMeals([poor('2026/10/01')])).toThrow(/Invalid date/);
    expect(() => streakSkippedMeals([poor('2026-13-45')])).toThrow(/Invalid date/);
  });
});

describe('evaluateNutritionSignal (I2 food & hydration)', () => {
  const dry = (date: string, status: IntakeStatus = 'unknown'): IntakeObservation => ({ date, status, fluids: 'poor' });
  const wet = (date: string, status: IntakeStatus = 'unknown'): IntakeObservation => ({ date, status, fluids: 'normal' });

  it('maps food and hydration streaks to triage levels', () => {
    expect(evaluateNutritionSignal([normal('2026-10-02')])).toEqual({
      poorIntakeDays: 0,
      poorFluidDays: 0,
      urgency: null,
      followUpNextCall: false,
    });
    expect(evaluateNutritionSignal([poor('2026-10-02')])).toEqual({
      poorIntakeDays: 1,
      poorFluidDays: 0,
      urgency: 'watch',
      followUpNextCall: true,
    });
    expect(evaluateNutritionSignal([poor('2026-10-01'), poor('2026-10-02')]).urgency).toBe('urgent');
    expect(streakLowHydration([wet('2026-10-01'), dry('2026-10-02')])).toBe(1);
    expect(streakLowHydration([dry('2026-10-01'), dry('2026-10-02')])).toBe(2);
    expect(evaluateNutritionSignal([dry('2026-10-02', 'normal')])).toMatchObject({ poorFluidDays: 1, urgency: 'action', followUpNextCall: true });
    expect(evaluateNutritionSignal([dry('2026-10-01', 'normal'), dry('2026-10-02', 'normal')]).urgency).toBe('urgent');
    expect(evaluateNutritionSignal([dry('2026-10-02', 'poor')])).toMatchObject({ poorIntakeDays: 1, poorFluidDays: 1, urgency: 'urgent' });
  });
});
