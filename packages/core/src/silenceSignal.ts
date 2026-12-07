import type { Detection } from './domain.js';
import type { TriageLevel } from './triageLevel.js';

/**
 * Escalates to I1 when a senior answers the phone and remains unresponsive through every configured
 * check-in prompt. Framed strictly as an observation rather than a medical diagnosis.
 */
export function createSilenceEscalation(residentId: string, kind: SilencePattern, at: string): Detection {
  return {
    residentId,
    rule: 'I1',
    urgency: 'emergency',
    confidence: 1,
    noResponse: kind,
    summary: 'No response after all check-in prompts. Contact the senior right away; the cause is unknown.',
    evidence: [],
    detectedAt: at,
  };
}

/**
 * I4 captures silence as a clinical signal when speech-dependent rules (I1/I2/I3/I5) receive no words.
 */
export type SilencePattern =
  /** Answered the telephone but never spoke through the greeting and follow-up prompts. */
  | 'silent_after_greeting'
  /** Answered and spoke initially, then stopped replying for the remainder of the call. */
  | 'stopped_responding';

export interface SilenceAssessment {
  /** Null when a one-off trail-off does not yet justify opening a triage case. */
  urgency: TriageLevel | null;
  /** Single-sentence factual observation for AAC care staff. */
  summary: string;
}

/**
 * I4: evaluates call silence. Answering without speaking warrants same-day verification (`urgent`);
 * trailing off partway through is monitored (`watch`) once it recurs within recent calls.
 */
export function evaluateSilenceSignal(kind: SilencePattern, recentSameEndings = 1): SilenceAssessment {
  const repeats = Math.max(1, recentSameEndings);
  const run = repeats >= 2 ? ` This has happened on ${repeats} recent calls.` : '';
  if (kind === 'silent_after_greeting') {
    return {
      urgency: 'urgent',
      summary: `Answered the call but never spoke, through the greeting and two prompts.${run}`,
    };
  }
  return {
    urgency: repeats >= 2 ? 'watch' : null,
    summary: `Answered and talked, then stopped replying for the rest of the call.${run}`,
  };
}
