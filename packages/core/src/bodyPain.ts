import { cleanSpokenText } from './acuteSymptoms.js';
import type { TriageLevel } from './triageLevel.js';

/**
 * I5 — Body Pain & Aches tracking for Singapore seniors.
 *
 * Captures everyday musculoskeletal complaints (knees, lower back, joints, shoulders, legs, neck)
 * that are NOT acute emergencies (chest pain, thunderclap headache, or being unable to get up
 * after a fall remain strictly under I1). Guides AAC care staff and KopiChat toward either:
 * - `gentle_exercises`: mild, occasional stiffness/soreness where light senior-safe mobility prompts help
 * - `connect_doctor`: persistent, worsening, or moderate/severe pain warranting a polyclinic/GP or community nurse check
 */

export type BodyPainArea =
  | 'knee'
  | 'back'
  | 'shoulder'
  | 'neck'
  | 'joint'
  | 'leg'
  | 'hip'
  | 'foot'
  | 'arm'
  | 'general_body';

export type PainSeverity = 'none' | 'mild' | 'moderate' | 'severe';

export type PainGuidance = 'gentle_exercises' | 'connect_doctor';

export const PAIN_GUIDANCE_LABELS: Record<PainGuidance, string> = {
  gentle_exercises: 'Suggest gentle senior-friendly stretching or light exercises',
  connect_doctor: 'Recommend connecting with a GP, polyclinic, or community nurse',
};

export interface BodyPainSignal {
  area: BodyPainArea;
  severity: Exclude<PainSeverity, 'none'>;
  quote: string;
  matched: string;
  confidence: number;
  suggestedGuidance: PainGuidance;
}

export interface PainObservation {
  /** Senior-local calendar date (YYYY-MM-DD). */
  date: string;
  severity: PainSeverity;
  area?: BodyPainArea;
  /** Senior mentioned pain interfering with walking, sleeping, or daily HDB chores. */
  limitsDailyActivity?: boolean;
  /** Senior reported how many days the ache has lasted ("back aching for 4 days already"). */
  reportedPainDays?: number;
}

export interface BodyPainAssessment {
  painDays: number;
  area: BodyPainArea | null;
  severity: PainSeverity;
  urgency: TriageLevel | null;
  guidance: PainGuidance | null;
  summary: string;
  followUpNextCall: boolean;
}

const SAME_SENTENCE = '[^.!?]';

const AREA_PATTERNS: { area: BodyPainArea; regex: RegExp }[] = [
  {
    area: 'knee',
    regex: new RegExp(
      `\\bknees?\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|stiff|swollen|hurts?|hurting|weak)\\b|\\b(pain|ache|aching|sore(?:ness)?|stiff(?:ness)?)\\b${SAME_SENTENCE}{0,20}?\\b(?:in|on) my knees?\\b`,
      'g',
    ),
  },
  {
    area: 'back',
    regex: new RegExp(
      `\\b(?:lower |upper )?back\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|stiff|hurts?|hurting|tight)\\b|\\b(backache|back pain)\\b|\\b(pain|ache|aching|sore(?:ness)?|stiff(?:ness)?)\\b${SAME_SENTENCE}{0,20}?\\b(?:in|on) my (?:lower |upper )?back\\b`,
      'g',
    ),
  },
  {
    area: 'shoulder',
    regex: new RegExp(
      `\\bshoulders?\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|stiff|frozen|hurts?|hurting|tight)\\b|\\b(pain|ache|aching|sore(?:ness)?|stiff(?:ness)?)\\b${SAME_SENTENCE}{0,20}?\\b(?:in|on) my shoulders?\\b`,
      'g',
    ),
  },
  {
    area: 'neck',
    regex: new RegExp(
      `\\bneck\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|stiff|hurts?|hurting|tight)\\b|\\bstiff neck\\b`,
      'g',
    ),
  },
  {
    area: 'joint',
    regex: new RegExp(
      `\\b(?:joints?|arthritis|rheumatism|gout)\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|stiff|swollen|flaring|acting up|hurts?|hurting)\\b|\\bjoint (?:pain|ache|stiffness)\\b`,
      'g',
    ),
  },
  {
    area: 'leg',
    regex: new RegExp(
      `\\b(?:legs?|calves|calf|thighs?)\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|cramp(?:s|ing)?|stiff|hurts?|hurting)\\b|\\bleg cramps?\\b`,
      'g',
    ),
  },
  {
    area: 'hip',
    regex: new RegExp(`\\bhips?\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|stiff|hurts?|hurting)\\b`, 'g'),
  },
  {
    area: 'foot',
    regex: new RegExp(
      `\\b(?:feet|foot|ankles?|heels?)\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|swollen|stiff|hurts?|hurting)\\b`,
      'g',
    ),
  },
  {
    area: 'arm',
    regex: new RegExp(
      `\\b(?:wrists?|elbows?|hands?|fingers?)\\b${SAME_SENTENCE}{0,25}?\\b(pain(?:ful)?|ache|aches|aching|sore|stiff|hurts?|hurting)\\b`,
      'g',
    ),
  },
  {
    area: 'general_body',
    regex: /\b(body (?:all |very |so )?(?:ache|aches|aching|sore|pain(?:ful)?|stiff)|(?:whole|all over my) body (?:aches?|hurts?|sore|pain(?:ful)?)|aches and pains|muscles? (?:are |feel )?(?:very |a bit )?(?:sore|aching|stiff|tight))\b/g,
  },
];

const SEVERE_CUES = /\b(very pain(?:ful)?|so pain(?:ful)?|unbearable|cannot walk|can't walk|cannot sleep|can't sleep|swollen|terrible|really bad|getting worse|whole week|cannot bend|can't bend|gao lat)\b/;
const MODERATE_CUES = /\b(quite (?:sore|painful|stiff|bad)|aching a lot|hurts? a lot|few days|since (?:yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|last week)|trouble walking|hard to walk)\b/;
const NEGATION_BEFORE = /\b(no|not|never|don't|doesn't|didn't|without|gone|better|no more)\b/;
const THIRD_PERSON = /\b(he|she|they|my (?:friend|husband|wife|son|daughter|neighbou?r|sister|brother|uncle|auntie))\b/;
const DISTANT_PAST = /\b(years? ago|months? ago|last year|used to|when i was)\b/;
const STILL_NOW = /\b(still|today|now|this morning|lately|recently|these days)\b/;
const SENTENCE_BREAK = /[.!?]/g;

function sentenceContaining(text: string, idx: number): { sentence: string; before: string } {
  let start = 0;
  SENTENCE_BREAK.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SENTENCE_BREAK.exec(text)) !== null && m.index < idx) start = m.index + 1;
  SENTENCE_BREAK.lastIndex = idx;
  const endMatch = SENTENCE_BREAK.exec(text);
  const end = endMatch ? endMatch.index : text.length;
  return { sentence: text.slice(start, end), before: text.slice(start, idx) };
}

/**
 * Deterministic detector for non-acute body pain, joint aches, and soreness (including Singlish).
 */
export function scanBodyPainUtterance(utterance: string): BodyPainSignal[] {
  const text = cleanSpokenText(utterance);
  if (!text) return [];
  const found = new Map<BodyPainArea, BodyPainSignal>();
  for (const { area, regex } of AREA_PATTERNS) {
    if (found.has(area)) continue;
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const { sentence, before } = sentenceContaining(text, m.index);
      const recentBefore = before.trim().split(/\s+/).slice(-5).join(' ');
      if (NEGATION_BEFORE.test(recentBefore)) continue;
      if (DISTANT_PAST.test(sentence) && !STILL_NOW.test(sentence)) continue;
      if (THIRD_PERSON.test(before) && !/\b(i|i'm|my)\b/.test(before.slice(-20))) continue;

      const severity: Exclude<PainSeverity, 'none'> = SEVERE_CUES.test(sentence)
        ? 'severe'
        : MODERATE_CUES.test(sentence)
          ? 'moderate'
          : 'mild';
      found.set(area, {
        area,
        severity,
        quote: utterance.trim(),
        matched: m[0],
        confidence: severity === 'mild' ? 0.75 : 0.88,
        suggestedGuidance: severity === 'mild' ? 'gentle_exercises' : 'connect_doctor',
      });
      break;
    }
  }
  return [...found.values()];
}

const DAY_MS = 86_400_000;

function dayNum(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid date: ${date}`);
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) throw new Error(`Invalid date: ${date}`);
  return Math.round(t / DAY_MS);
}

const SEVERITY_RANK: Record<PainSeverity, number> = { none: 0, mild: 1, moderate: 2, severe: 3 };

function formatAreaLabel(area: BodyPainArea | null): string {
  if (!area || area === 'general_body') return 'body aches';
  return `${area} pain or soreness`;
}

/**
 * I5: evaluates body pain and soreness across recent calls to decide whether to suggest gentle
 * mobility exercises or connect the senior with a GP / polyclinic / community nurse.
 */
export function evaluateBodyPain(observations: readonly PainObservation[]): BodyPainAssessment {
  const byDay = new Map<number, PainObservation>();
  for (const o of observations) {
    const d = dayNum(o.date);
    const prev = byDay.get(d);
    if (!prev || SEVERITY_RANK[o.severity] > SEVERITY_RANK[prev.severity]) byDay.set(d, o);
  }
  const days = [...byDay.keys()].sort((a, b) => b - a);
  const latestDay = days[0];
  if (latestDay === undefined) {
    return { painDays: 0, area: null, severity: 'none', urgency: null, guidance: null, summary: '', followUpNextCall: false };
  }

  const latest = byDay.get(latestDay)!;
  if (latest.severity === 'none') {
    return { painDays: 0, area: null, severity: 'none', urgency: null, guidance: null, summary: '', followUpNextCall: false };
  }

  let streak = 0;
  let painDays = 0;
  let expected = latestDay;
  let worstSeverity: PainSeverity = latest.severity;
  let limitsActivity = Boolean(latest.limitsDailyActivity);

  for (const d of days) {
    const o = byDay.get(d)!;
    if (o.severity === 'none' || expected - d > 2) break;
    streak += 1;
    const reported = Math.max(1, o.reportedPainDays ?? 1);
    painDays = Math.max(painDays, streak - 1 + reported);
    if (SEVERITY_RANK[o.severity] > SEVERITY_RANK[worstSeverity]) worstSeverity = o.severity;
    if (o.limitsDailyActivity) limitsActivity = true;
    expected = d - 1;
  }

  const area = latest.area ?? null;
  const areaText = formatAreaLabel(area);

  let urgency: TriageLevel = 'watch';
  let guidance: PainGuidance = 'gentle_exercises';

  if (worstSeverity === 'severe' || (limitsActivity && painDays >= 2) || painDays >= 4) {
    urgency = 'urgent';
    guidance = 'connect_doctor';
  } else if (worstSeverity === 'moderate' || painDays >= 2 || limitsActivity) {
    urgency = 'action';
    guidance = 'connect_doctor';
  }

  const daysPhrase = painDays >= 2 ? ` over ${painDays} days` : '';
  const summary =
    guidance === 'connect_doctor'
      ? `Reported persistent or limiting ${areaText}${daysPhrase}. Consider connecting with a GP, polyclinic, or community nurse.`
      : `Reported mild ${areaText}${daysPhrase}. Suggested gentle stretching and light exercises; monitor on upcoming calls.`;

  return {
    painDays,
    area,
    severity: worstSeverity,
    urgency,
    guidance,
    summary,
    followUpNextCall: true,
  };
}
