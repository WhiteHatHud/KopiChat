import type { Case, CaseStatus, Detection } from './domain.js';
import { higherTriageLevel, rankTriageLevels, type TriageLevel } from './triageLevel.js';

export const CASE_STATUSES = ['open', 'in_progress', 'closed'] as const satisfies readonly CaseStatus[];

export const CASE_STATUS_LABELS: Record<CaseStatus, string> = {
  open: 'Not started',
  in_progress: 'In progress',
  closed: 'Done',
};

export type CaseChangeType = 'created' | 'escalated' | 'updated';

export interface CaseChange {
  type: CaseChangeType;
  caseId: string;
  from: TriageLevel | null;
  to: TriageLevel;
  detection: Detection;
}

export function activeTriageLevel(c: Pick<Case, 'autoUrgency' | 'staffUrgency'>): TriageLevel {
  return c.staffUrgency ?? c.autoUrgency;
}

function clampSignal(d: Detection): Detection {
  const confidence = Math.min(1, Math.max(0, d.confidence));
  // I1 acute symptoms always force immediate action regardless of secondary scoring.
  return d.rule === 'I1' ? { ...d, urgency: 'emergency', confidence } : { ...d, confidence };
}

/**
 * Merges incoming impact signals into open cases (one active case per senior + impact area).
 * Automatic detections may only escalate triage level; de-escalation is strictly staff-controlled.
 */
export function mergeSignalsIntoCases(
  existing: Case[],
  detections: Detection[],
  newId: () => string,
): { cases: Case[]; changes: CaseChange[] } {
  const cases = existing.map((c) => ({ ...c, detections: [...c.detections], notifications: [...c.notifications] }));
  const changes: CaseChange[] = [];

  for (const raw of detections) {
    const d = clampSignal(raw);
    const open = cases.find((c) => c.residentId === d.residentId && c.rule === d.rule && c.status !== 'closed');
    if (!open) {
      const c: Case = {
        id: newId(),
        residentId: d.residentId,
        rule: d.rule,
        autoUrgency: d.urgency,
        status: 'open',
        detections: [d],
        firstDetectedAt: d.detectedAt,
        updatedAt: d.detectedAt,
        notifications: [],
      };
      cases.push(c);
      changes.push({ type: 'created', caseId: c.id, from: null, to: d.urgency, detection: d });
      continue;
    }
    const before = activeTriageLevel(open);
    open.detections.push(d);
    open.autoUrgency = higherTriageLevel(open.autoUrgency, d.urgency);
    if (open.staffUrgency && rankTriageLevels(d.urgency, open.staffUrgency) > 0) delete open.staffUrgency;
    if (d.detectedAt > open.updatedAt) open.updatedAt = d.detectedAt;
    const after = activeTriageLevel(open);
    changes.push({
      type: rankTriageLevels(after, before) > 0 ? 'escalated' : 'updated',
      caseId: open.id,
      from: before,
      to: after,
      detection: d,
    });
  }
  return { cases, changes };
}
