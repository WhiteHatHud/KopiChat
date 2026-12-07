import { describe, expect, it } from 'vitest';
import {
  MIN_BASELINE_SAMPLES,
  buildCallSpeechMetrics,
  computePersonalBaseline,
  evaluateSpeechShift,
  formatSpeechDirection,
  formatSpeechShiftDetail,
  hesitationPerHundredWords,
  medianReplyGapMs,
  midpointValue,
  movingLexicalRatio,
  personalNormalBand,
  splitSpeechWords,
  type CallSpeechSample,
  type SpeechFeatures,
  type Turn,
} from '../src/speechBaseline.js';

const START = '2026-08-01T00:00:00.000Z';
const day = (n: number) => new Date(Date.parse(START) + n * 86_400_000 + 9 * 3_600_000).toISOString();

function sample(n: number, features: Partial<SpeechFeatures>, usable = true): CallSpeechSample {
  return {
    callId: `c${n}`,
    at: day(n),
    features: { lexicalDiversity: 0.7, repairRate: 2, responseLatencyMs: 900, topicCoherence: 0.85, ...features },
    usable,
    exclusionReasons: usable ? [] : ['background_noise'],
  };
}

function baselineSamples(): CallSpeechSample[] {
  const jitter = [0, 0.01, -0.01, 0.02, -0.02, 0.005, -0.005, 0.015, -0.015, 0];
  return Array.from({ length: 20 }, (_, i) =>
    sample(i, {
      lexicalDiversity: 0.7 + jitter[i % 10]!,
      repairRate: 2 + jitter[i % 10]! * 20,
      responseLatencyMs: 900 + jitter[i % 10]! * 5000,
      topicCoherence: 0.85 + jitter[i % 10]!,
    }),
  );
}

describe('speech feature extraction (I3)', () => {
  it('tokenizes English/Singlish speech, computes MATTR, hesitation rate, and reply gaps', () => {
    expect(splitSpeechWords("I don’t know, it's FINE lah!")).toEqual(['i', "don't", 'know', "it's", 'fine', 'lah']);
    expect(movingLexicalRatio([])).toBeNull();
    expect(movingLexicalRatio(['a', 'b', 'a', 'b'])).toBe(0.5);
    expect(movingLexicalRatio(Array.from({ length: 120 }, (_, i) => `w${i % 10}`))).toBeCloseTo(10 / 50, 5);

    const text = 'Um I went to the the mar- market, wait lah, I mean the hawker centre';
    expect(hesitationPerHundredWords(text)).toBeCloseTo((5 / splitSpeechWords(text).length) * 100, 5);
    expect(hesitationPerHundredWords('')).toBeNull();

    const turns: Turn[] = [
      { speaker: 'agent', text: 'Hi', startMs: 0, endMs: 1000 },
      { speaker: 'resident', text: 'Hello', startMs: 1800, endMs: 2500 },
      { speaker: 'agent', text: 'How are you?', startMs: 2600, endMs: 3500 },
      { speaker: 'resident', text: 'Fine', startMs: 5500, endMs: 6000 },
      { speaker: 'agent', text: 'Good', startMs: 9600, endMs: 10000 },
      { speaker: 'resident', text: 'Yes', startMs: 11000, endMs: 11500 },
    ];
    expect(medianReplyGapMs(turns)).toBe(1000);
    expect(midpointValue([4, 1, 3, 2])).toBe(2.5);
  });

  it('extracts per-call metrics and excludes noisy, short, or temporary-illness calls', () => {
    const longText = Array.from({ length: 80 }, (_, i) => `word${i % 40}`).join(' ');
    const turns: Turn[] = [
      { speaker: 'agent', text: 'Good morning', startMs: 0, endMs: 1000 },
      { speaker: 'resident', text: longText, startMs: 1500, endMs: 30000 },
    ];
    expect(buildCallSpeechMetrics('c1', day(0), turns, 0.9, { audioQuality: 0.9 }).usable).toBe(true);
    expect(
      buildCallSpeechMetrics('c2', day(0), turns, 0.9, { audioQuality: 0.3, noisy: true, temporaryCondition: true }).exclusionReasons,
    ).toEqual(['poor_audio', 'background_noise', 'temporary_condition']);
    expect(buildCallSpeechMetrics('c3', day(0), turns, 0.9, {}, 'unavailable').measuredFrom).toBe('text_only');
  });
});

describe('personal baseline & shift evaluation (I3)', () => {
  const baseline = computePersonalBaseline(baselineSamples(), START)!;

  it('requires enough usable calls inside the 28-day baseline window', () => {
    expect(computePersonalBaseline(baselineSamples().slice(0, MIN_BASELINE_SAMPLES - 1), START)).toBeNull();
    expect(baseline.callCount).toBe(20);
  });

  it('flags worsening shifts, stays silent on stable/improving baselines, and formats non-diagnostic copy', () => {
    expect(evaluateSpeechShift([], null).status).toBe('no_baseline');
    expect(evaluateSpeechShift([sample(30, {}), sample(31, {})], baseline).status).toBe('insufficient_recent');

    const stable = [30, 31, 32, 33, 34].map((n) => sample(n, {}));
    expect(evaluateSpeechShift([...baselineSamples(), ...stable], baseline).urgency).toBeNull();

    const worse = [30, 31, 32, 33, 34].map((n, i) =>
      sample(n, { responseLatencyMs: 1400 + i * 400, lexicalDiversity: 0.6 - i * 0.02, topicCoherence: 0.6 - i * 0.03 }),
    );
    const r = evaluateSpeechShift([...baselineSamples(), ...worse], baseline);
    expect(r).toMatchObject({ urgency: 'action', trend: 'worsening', recentCallIds: ['c30', 'c31', 'c32', 'c33', 'c34'] });

    expect(formatSpeechShiftDetail({ feature: 'responseLatencyMs', adverseZ: 3, baselineMean: 900, recentMean: 2000 })).toMatch(
      /Response time/,
    );
    expect(formatSpeechDirection('worsening')).toBe('getting worse over recent calls');
    expect(formatSpeechDirection('stable')).toBeNull();
    expect(personalNormalBand('responseLatencyMs', { mean: 1000, std: 200, n: 8 })).toEqual({
      mean: 1000,
      low: 600,
      high: 1400,
      n: 8,
    });
  });
});
