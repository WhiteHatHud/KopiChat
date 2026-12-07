import { describe, expect, it } from 'vitest';
import { compareResponseLatency, evaluateMetricShift, summarizeAnswerRepairs } from '../src/speech';

describe('speech shift markers', () => {
  it('marks a slower answer as a concern, with the direction and how much', () => {
    expect(evaluateMetricShift({ feature: 'responseLatencyMs', baselineMean: 1200, recentMean: 2400 })).toEqual({
      tone: 'concern',
      arrow: '↑',
      words: 'slower than usual',
      percent: '+100%',
    });
  });

  it('reads the direction per measure: less varied words are a concern, more varied are not', () => {
    expect(evaluateMetricShift({ feature: 'lexicalDiversity', baselineMean: 0.7, recentMean: 0.5 })).toMatchObject({
      tone: 'concern',
      arrow: '↓',
      words: 'less varied than usual',
      percent: '−29%',
    });
    expect(evaluateMetricShift({ feature: 'lexicalDiversity', baselineMean: 0.5, recentMean: 0.7 })).toMatchObject({ tone: 'better', arrow: '↑' });
    expect(evaluateMetricShift({ feature: 'repairRate', baselineMean: 4, recentMean: 2 })).toMatchObject({ tone: 'better', words: 'fewer than usual' });
  });

  it('calls a very small move about the same, and does not invent a percentage from zero', () => {
    expect(evaluateMetricShift({ feature: 'responseLatencyMs', baselineMean: 1000, recentMean: 1020 })).toEqual({
      tone: 'same',
      arrow: '→',
      words: 'about the same as usual',
      percent: '',
    });
    expect(evaluateMetricShift({ feature: 'repairRate', baselineMean: 0, recentMean: 3 })).toMatchObject({ tone: 'concern', percent: '' });
  });

  it('shows an unknown measure as changed, without judging it', () => {
    expect(evaluateMetricShift({ feature: 'mystery', baselineMean: 1, recentMean: 2 })).toEqual({ tone: 'unknown', arrow: '↑', words: 'changed', percent: '' });
  });

  it('compares how long the recent answer took with the usual one', () => {
    expect(compareResponseLatency(1000, 3100)).toEqual({ tone: 'concern', text: '2.1 s slower than the usual answer' });
    expect(compareResponseLatency(3000, 1500)).toEqual({ tone: 'better', text: '1.5 s quicker than the usual answer' });
    expect(compareResponseLatency(1000, 1300)).toBeNull();
    expect(compareResponseLatency(null, 1300)).toBeNull();
    expect(compareResponseLatency(undefined, 1300)).toBeNull();
    expect(compareResponseLatency(1000, null)).toBeNull();
  });

  it('lists the stops and restarts heard in one answer, as said, and nothing when nobody listened', () => {
    expect(summarizeAnswerRepairs([{ kind: 'false_start', quote: 'of- often' }, { kind: 'repetition', quote: 'I I suppose' }])).toEqual({
      count: '2 stops and restarts heard',
      heard: ['“of- often” (false start)', '“I I suppose” (repeated word)'],
    });
    expect(summarizeAnswerRepairs([{ kind: 'filler', quote: 'well, um, I' }])).toEqual({ count: '1 stop or restart heard', heard: ['“well, um, I” (filler)'] });
    expect(summarizeAnswerRepairs([])).toEqual({ count: 'No stops or restarts heard', heard: [] });
    expect(summarizeAnswerRepairs(undefined)).toBeNull();
  });
});
