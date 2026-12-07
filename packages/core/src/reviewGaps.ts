/**
 * Tracks partial post-call analysis failures so AAC staff never mistake an unreviewed call
 * for a healthy call with no concerns.
 */
export type AnalysisPart = 'review' | 'voice';

export type AnalysisFailure =
  | 'model_unavailable'
  | 'model_rejected'
  | 'model_invalid_output'
  | 'recording_missing'
  | 'recording_unreadable'
  | 'unknown';

export interface AnalysisGap {
  part: AnalysisPart;
  failure: AnalysisFailure;
}

export const ANALYSIS_FAILURE_LABELS: Record<AnalysisFailure, string> = {
  model_unavailable: 'AI model temporarily unavailable',
  model_rejected: 'AI model refused the request',
  model_invalid_output: 'AI model returned unusable output',
  recording_missing: 'Recording could not be fetched',
  recording_unreadable: 'Recording could not be read',
  unknown: 'Unexpected error',
};

export interface AnalysisGapText {
  notChecked: string;
  checked: string;
}

/**
 * Plain-language notice explaining which KopiChat impacts (I1–I5) were checked and which were missed.
 */
export function formatIncompleteReviewNotice(gaps: readonly AnalysisGap[]): AnalysisGapText | null {
  const review = gaps.some((g) => g.part === 'review');
  const voice = gaps.some((g) => g.part === 'voice');
  if (!review && !voice) return null;
  if (review && voice) {
    return {
      notChecked:
        'Meals and drinks (I2), speech baseline (I3), body pain and aches (I5), the call summary, check-in questions, and callback requests have not been checked.',
      checked: 'Acute emergencies (I1) were checked by keyword rules only.',
    };
  }
  if (review) {
    return {
      notChecked:
        'Meals and drinks (I2), topic coherence (I3), body pain and aches (I5), the call summary, check-in questions, and callback requests have not been checked.',
      checked: 'Acute emergencies (I1) were checked by keyword rules only.',
    };
  }
  return {
    notChecked: 'Response time and self-repairs from the stereo recording (I3) have not been measured.',
    checked: 'Acute emergencies (I1), meals and drinks (I2), body pain (I5), and the call summary were checked as usual.',
  };
}
