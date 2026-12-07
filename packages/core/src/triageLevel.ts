export const TRIAGE_LEVELS = ['emergency', 'urgent', 'action', 'watch'] as const;
export type TriageLevel = (typeof TRIAGE_LEVELS)[number];

const LEVEL_WEIGHT: Record<TriageLevel, number> = {
  emergency: 4,
  urgent: 3,
  action: 2,
  watch: 1,
};

export const TRIAGE_LABELS: Record<TriageLevel, string> = {
  emergency: 'Immediate action',
  urgent: 'Review today',
  action: 'Review soon',
  watch: 'Monitor',
};

/**
 * Operational instruction paired with each triage level for AAC care staff and community nurses.
 */
export const TRIAGE_GUIDANCE: Record<TriageLevel, string> = {
  emergency: 'Possible immediate danger to life or health. Act now or call 995.',
  urgent: 'Needs checking today: contact the senior directly.',
  action: 'Follow up within the next few days.',
  watch: 'No action needed yet. Continue monitoring on upcoming calls.',
};

/** Compact action phrasing displayed across queue lane headers. */
export const TRIAGE_SHORT_ACTIONS: Record<TriageLevel, string> = {
  emergency: 'act now',
  urgent: 'check today',
  action: 'within a few days',
  watch: 'monitor for now',
};

export function triageWeight(level: TriageLevel): number {
  return LEVEL_WEIGHT[level];
}

/** Positive when `a` requires faster response than `b`. */
export function rankTriageLevels(a: TriageLevel, b: TriageLevel): number {
  return LEVEL_WEIGHT[a] - LEVEL_WEIGHT[b];
}

export function higherTriageLevel(a: TriageLevel, b: TriageLevel): TriageLevel {
  return rankTriageLevels(a, b) >= 0 ? a : b;
}

export function isTriageLevel(value: unknown): value is TriageLevel {
  return typeof value === 'string' && (TRIAGE_LEVELS as readonly string[]).includes(value);
}
