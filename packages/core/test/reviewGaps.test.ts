import { describe, expect, it } from 'vitest';
import { ANALYSIS_FAILURE_LABELS, formatIncompleteReviewNotice, type AnalysisFailure } from '../src/reviewGaps.js';

describe('formatIncompleteReviewNotice', () => {
  it('returns null when there are no gaps', () => {
    expect(formatIncompleteReviewNotice([])).toBeNull();
  });

  it('names meals (I2) and body pain (I5) as unchecked when review fails, and I1 as checked by rules only', () => {
    const t = formatIncompleteReviewNotice([{ part: 'review', failure: 'model_unavailable' }])!;
    expect(t.notChecked).toContain('Meals and drinks (I2)');
    expect(t.notChecked).toContain('body pain and aches (I5)');
    expect(t.notChecked).toContain('callback requests');
    expect(t.checked).toContain('(I1)');
    expect(t.checked).toContain('keyword rules only');
  });

  it('keeps I2 and I5 checked when only stereo voice analysis fails', () => {
    const t = formatIncompleteReviewNotice([{ part: 'voice', failure: 'recording_unreadable' }])!;
    expect(t.notChecked).toContain('(I3)');
    expect(t.notChecked).not.toContain('(I2)');
    expect(t.checked).toContain('meals and drinks (I2)');
    expect(t.checked).toContain('body pain (I5)');
  });

  it('covers combined failures and provides labels for every failure type', () => {
    const gaps = [
      { part: 'review', failure: 'model_rejected' },
      { part: 'voice', failure: 'recording_missing' },
    ] as const;
    expect(formatIncompleteReviewNotice(gaps)!.notChecked).toContain('speech baseline (I3)');
    const failures: AnalysisFailure[] = [
      'model_unavailable',
      'model_rejected',
      'model_invalid_output',
      'recording_missing',
      'recording_unreadable',
      'unknown',
    ];
    for (const f of failures) expect(ANALYSIS_FAILURE_LABELS[f]).toBeTruthy();
  });
});
