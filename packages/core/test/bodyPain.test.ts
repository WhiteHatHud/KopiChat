import { describe, expect, it } from 'vitest';
import {
  PAIN_GUIDANCE_LABELS,
  evaluateBodyPain,
  scanBodyPainUtterance,
  type PainObservation,
} from '../src/bodyPain.js';

describe('scanBodyPainUtterance (I5)', () => {
  it('detects mild aches and recommends gentle senior exercises', () => {
    const signals = scanBodyPainUtterance('My knees feel a bit stiff after walking to the market.');
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      area: 'knee',
      severity: 'mild',
      suggestedGuidance: 'gentle_exercises',
    });
  });

  it('detects Singlish and severe complaints and recommends connecting to a doctor', () => {
    const singlish = scanBodyPainUtterance('Aiyah, my lower back very pain lah, cannot sleep last night.');
    expect(singlish[0]).toMatchObject({
      area: 'back',
      severity: 'severe',
      suggestedGuidance: 'connect_doctor',
    });

    const swelling = scanBodyPainUtterance('My knee is swollen and hurts a lot, hard to walk.');
    expect(swelling[0]).toMatchObject({
      area: 'knee',
      severity: 'severe',
      suggestedGuidance: 'connect_doctor',
    });
  });

  it('detects multiple body regions and general body soreness', () => {
    const multi = scanBodyPainUtterance('My shoulder is stiff and my leg cramps kept waking me up.');
    expect(multi.map((s) => s.area).sort()).toEqual(['leg', 'shoulder']);

    const general = scanBodyPainUtterance('Whole body aching today after raining.');
    expect(general[0]).toMatchObject({ area: 'general_body', severity: 'mild' });
  });

  it('ignores denials, distant past anecdotes, and other people', () => {
    expect(scanBodyPainUtterance('No knee pain today, feeling great!')).toEqual([]);
    expect(scanBodyPainUtterance('I had back pain years ago when I was working.')).toEqual([]);
    expect(scanBodyPainUtterance('My neighbour said his shoulder hurts a lot.')).toEqual([]);
  });
});

describe('evaluateBodyPain (I5 longitudinal)', () => {
  const obs = (date: string, severity: PainObservation['severity'], extra: Partial<PainObservation> = {}): PainObservation => ({
    date,
    severity,
    ...extra,
  });

  it('returns null urgency when no pain was reported or latest call is pain-free', () => {
    expect(evaluateBodyPain([]).urgency).toBeNull();
    expect(evaluateBodyPain([obs('2026-10-01', 'mild', { area: 'knee' }), obs('2026-10-02', 'none')]).urgency).toBeNull();
  });

  it('monitors single-day mild soreness and suggests gentle exercises', () => {
    const res = evaluateBodyPain([obs('2026-10-01', 'mild', { area: 'shoulder' })]);
    expect(res).toMatchObject({
      painDays: 1,
      area: 'shoulder',
      severity: 'mild',
      urgency: 'watch',
      guidance: 'gentle_exercises',
      followUpNextCall: true,
    });
    expect(res.summary).toContain('gentle stretching');
  });

  it('escalates persistent 2-day mild aches or moderate pain to review soon and doctor referral', () => {
    const twoDays = evaluateBodyPain([
      obs('2026-10-01', 'mild', { area: 'knee' }),
      obs('2026-10-02', 'mild', { area: 'knee' }),
    ]);
    expect(twoDays).toMatchObject({ painDays: 2, urgency: 'action', guidance: 'connect_doctor' });

    const moderate = evaluateBodyPain([obs('2026-10-01', 'moderate', { area: 'back' })]);
    expect(moderate).toMatchObject({ painDays: 1, urgency: 'action', guidance: 'connect_doctor' });
  });

  it('escalates severe, activity-limiting multi-day, or 4+ day pain to review today (urgent)', () => {
    expect(evaluateBodyPain([obs('2026-10-01', 'severe', { area: 'hip' })])).toMatchObject({
      urgency: 'urgent',
      guidance: 'connect_doctor',
    });

    const reportedLong = evaluateBodyPain([obs('2026-10-01', 'mild', { area: 'back', reportedPainDays: 4 })]);
    expect(reportedLong).toMatchObject({ painDays: 4, urgency: 'urgent', guidance: 'connect_doctor' });

    const limiting = evaluateBodyPain([
      obs('2026-10-01', 'mild', { area: 'knee', limitsDailyActivity: true }),
      obs('2026-10-02', 'mild', { area: 'knee', limitsDailyActivity: true }),
    ]);
    expect(limiting).toMatchObject({ urgency: 'urgent', guidance: 'connect_doctor' });
  });

  it('provides non-empty guidance labels', () => {
    expect(PAIN_GUIDANCE_LABELS.gentle_exercises).toMatch(/exercise|stretching/i);
    expect(PAIN_GUIDANCE_LABELS.connect_doctor).toMatch(/GP|polyclinic/i);
  });
});
