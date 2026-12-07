import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SpeechCompareCard } from '../src/components/SpeechCompareCard';
import type { ComparedAnswer, SpeechComparison } from '../src/types';

vi.mock('../src/auth', () => ({ useAuth: () => ({ token: async () => 'token' }) }));

const answer = (callId: string, at: string, more: Partial<ComparedAnswer> = {}): ComparedAnswer => ({
  callId,
  at,
  answer: 'Often',
  quote: 'Often, I suppose.',
  startMs: 1000,
  endMs: 4000,
  responseMs: 1200,
  ...more,
});

const comparison = (usual: ComparedAnswer, recent: ComparedAnswer): SpeechComparison => ({
  callId: recent.callId,
  at: recent.at,
  changes: [{ feature: 'repairRate', label: 'Self-corrections and hesitations are more frequent than usual', baselineMean: 2, recentMean: 6 }],
  averagedOver: 5,
  recentCalls: 5,
  recentRecordings: 5,
  usualCalls: 8,
  usualRecordings: 8,
  questions: [{ itemId: 'uls3.left_out', question: 'How often do you feel left out?', usual, usualFromBaseline: true, recent }],
  message: null,
});

describe('SpeechCompareCard', () => {
  const render = (c: SpeechComparison) => renderToStaticMarkup(createElement(SpeechCompareCard, { residentId: 'res-1', comparison: c, name: 'Uncle Tan' }));

  it('lists the stops and restarts heard in each answer, without marking them as a change', () => {
    const html = render(
      comparison(
        answer('u', '2026-10-01T02:00:00.000Z', { repairs: [] }),
        answer('r', '2026-11-20T02:00:00.000Z', { repairs: [{ kind: 'false_start', quote: 'of- often' }, { kind: 'repetition', quote: 'I I suppose' }] }),
      ),
    );
    expect(html).toContain('No stops or restarts heard');
    expect(html).toContain('2 stops and restarts heard');
    expect(html).toContain('“of- often” (false start)');
    expect(html).toContain('“I I suppose” (repeated word)');
    expect(html).not.toContain('speech-side-concern');
    expect(html).not.toContain('speech-answer-concern');
  });

  it('says nothing about stops and restarts for answers nobody listened to', () => {
    const html = render(comparison(answer('u', '2026-10-01T02:00:00.000Z'), answer('r', '2026-11-20T02:00:00.000Z')));
    expect(html).not.toMatch(/stops? (and|or) restarts? heard/);
    expect(html).not.toContain('speech-answer-repairs');
  });
});
