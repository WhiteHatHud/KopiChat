import { activeTriageLevel } from './caseWorkflow.js';
import type { Case, ImpactId, VulnerabilityProfile } from './domain.js';
import { rankTriageLevels, type TriageLevel } from './triageLevel.js';

export const IMPACT_LABELS: Record<ImpactId, string> = {
  I1: 'Acute symptoms',
  I2: 'Nutrition & meals',
  I3: 'Speech & cognitive baseline',
  I4: 'Silence / no response',
  I5: 'Body pain & aches',
};

export interface PriorityFactor {
  key: 'confidence' | 'overlap' | 'change' | 'trend' | 'vulnerability' | 'elapsed';
  points: number;
  text: string;
}

export interface PrioritizedCase {
  case: Case;
  urgency: TriageLevel;
  score: number;
  factors: PriorityFactor[];
  /** One-glance triage rationale for AAC care staff. */
  reason: string;
}

function latestField<K extends keyof Case['detections'][number]>(c: Case, key: K) {
  for (let i = c.detections.length - 1; i >= 0; i--) {
    const v = c.detections[i]![key];
    if (v !== undefined) return v;
  }
  return undefined;
}

function caseHeadline(c: Case): string {
  if (c.rule === 'I1') {
    const noResponse = c.detections.at(-1)?.noResponse;
    if (noResponse) {
      return noResponse === 'stopped_responding'
        ? 'Stopped responding partway through the call'
        : 'Answered the phone but never spoke';
    }
    return 'Reported acute symptoms';
  }
  if (c.rule === 'I2') {
    const days = (latestField(c, 'poorIntakeDays') as number | undefined) ?? 1;
    return days >= 2 ? `Barely eating for ${days} days in a row` : 'Barely ate on one day';
  }
  if (c.rule === 'I4') {
    return latestField(c, 'noResponse') === 'stopped_responding'
      ? 'Stopped responding partway through the call'
      : 'Answered the phone but never spoke';
  }
  if (c.rule === 'I5') {
    const area = latestField(c, 'painArea') as string | undefined;
    const days = (latestField(c, 'painDays') as number | undefined) ?? 1;
    const guidance = latestField(c, 'painGuidance');
    const areaLabel = area && area !== 'general_body' ? `${area} pain or soreness` : 'body pain or aches';
    const duration = days >= 2 ? ` over ${days} days` : '';
    const path = guidance === 'connect_doctor' ? ' (connect with doctor/polyclinic)' : ' (gentle exercises suggested)';
    return `Reported ${areaLabel}${duration}${path}`;
  }
  return latestField(c, 'trend') === 'worsening'
    ? 'Speech has changed from their usual pattern and is getting worse'
    : 'Speech has changed from their usual pattern';
}

/**
 * Ranks a case within its triage level using confidence, overlapping impact signals,
 * magnitude/persistence of change, senior vulnerability, and elapsed time.
 */
export function scoreTriageCase(
  c: Case,
  openCasesOfResident: Case[],
  vulnerability: VulnerabilityProfile,
  now: Date,
): PrioritizedCase {
  const factors: PriorityFactor[] = [];

  const confidence = Math.max(0, ...c.detections.map((d) => d.confidence));
  factors.push({ key: 'confidence', points: confidence * 3, text: confidence < 0.5 ? 'Lower confidence' : '' });

  const others = [
    ...new Set(
      openCasesOfResident
        .filter((o) => o.id !== c.id && o.residentId === c.residentId && o.status !== 'closed')
        .map((o) => o.rule),
    ),
  ].filter((r) => r !== c.rule);
  if (others.length) {
    factors.push({
      key: 'overlap',
      points: 2 * others.length,
      text: `Also shows: ${others.sort().map((r) => IMPACT_LABELS[r]).join(', ')}`,
    });
  }

  const mealDays = (latestField(c, 'poorIntakeDays') as number | undefined) ?? 0;
  const painDays = (latestField(c, 'painDays') as number | undefined) ?? 0;
  const magnitude = (latestField(c, 'changeMagnitude') as number | undefined) ?? 0;
  const changePoints =
    Math.min(2, Math.max(0, mealDays - 1) * 0.5) +
    Math.min(1.5, Math.max(0, painDays - 1) * 0.5) +
    Math.min(2, (magnitude / 4) * 2);
  if (changePoints > 0) factors.push({ key: 'change', points: changePoints, text: '' });
  if (latestField(c, 'trend') === 'worsening') factors.push({ key: 'trend', points: 1, text: '' });

  if (!vulnerability.hasCloseSupporter) factors.push({ key: 'vulnerability', points: 1.5, text: 'No close supporter' });
  if (vulnerability.livesAlone) factors.push({ key: 'vulnerability', points: 0.5, text: 'Lives alone' });
  if (vulnerability.needsCare) factors.push({ key: 'vulnerability', points: 1, text: 'Needs care' });
  if (vulnerability.chronicConditions.length) {
    factors.push({
      key: 'vulnerability',
      points: Math.min(1.5, 0.5 * vulnerability.chronicConditions.length),
      text: `Chronic conditions (${vulnerability.chronicConditions.join(', ')})`,
    });
  }

  const hours = Math.max(0, (now.getTime() - Date.parse(c.firstDetectedAt)) / 3_600_000);
  factors.push({ key: 'elapsed', points: Math.min(2, hours / 24), text: hours >= 12 ? `${Math.floor(hours)}h since detection` : '' });

  const score = Math.round(factors.reduce((a, f) => a + f.points, 0) * 1000) / 1000;
  const reason = [caseHeadline(c), ...factors.map((f) => f.text).filter(Boolean)].join('. ');
  return { case: c, urgency: activeTriageLevel(c), score, factors, reason };
}

/** Orders the AAC staff triage queue: highest urgency first, then score, then oldest detection. */
export function orderTriageQueue(items: PrioritizedCase[]): PrioritizedCase[] {
  return [...items].sort(
    (a, b) =>
      rankTriageLevels(b.urgency, a.urgency) ||
      b.score - a.score ||
      Date.parse(a.case.firstDetectedAt) - Date.parse(b.case.firstDetectedAt),
  );
}
