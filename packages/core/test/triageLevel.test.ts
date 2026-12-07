import { describe, expect, it } from 'vitest';
import { CASE_STATUS_LABELS, CASE_STATUSES } from '../src/caseWorkflow.js';
import * as core from '../src/index.js';
import {
  TRIAGE_GUIDANCE,
  TRIAGE_LABELS,
  TRIAGE_LEVELS,
  TRIAGE_SHORT_ACTIONS,
  higherTriageLevel,
  isTriageLevel,
  rankTriageLevels,
  triageWeight,
} from '../src/triageLevel.js';

describe('triageLevel', () => {
  it('orders emergency > urgent > action > watch', () => {
    expect(TRIAGE_LEVELS.map(triageWeight)).toEqual([4, 3, 2, 1]);
    expect(rankTriageLevels('emergency', 'watch')).toBeGreaterThan(0);
    expect(rankTriageLevels('watch', 'action')).toBeLessThan(0);
    expect(rankTriageLevels('urgent', 'urgent')).toBe(0);
    expect(higherTriageLevel('watch', 'urgent')).toBe('urgent');
    expect(higherTriageLevel('emergency', 'action')).toBe('emergency');
  });

  it('validates triage levels and provides Singapore guidance including 995', () => {
    expect(isTriageLevel('urgent')).toBe(true);
    expect(isTriageLevel('critical')).toBe(false);
    expect(isTriageLevel(3)).toBe(false);
    expect(TRIAGE_LABELS).toEqual({
      emergency: 'Immediate action',
      urgent: 'Review today',
      action: 'Review soon',
      watch: 'Monitor',
    });
    expect(TRIAGE_GUIDANCE.emergency).toContain('995');
    expect(new Set(TRIAGE_LEVELS.map((u) => TRIAGE_GUIDANCE[u])).size).toBe(TRIAGE_LEVELS.length);
    expect(new Set(TRIAGE_LEVELS.map((u) => TRIAGE_SHORT_ACTIONS[u])).size).toBe(TRIAGE_LEVELS.length);
  });

  it('labels case statuses cleanly and exports KopiChat core API', () => {
    expect(CASE_STATUSES).toEqual(['open', 'in_progress', 'closed']);
    expect(CASE_STATUS_LABELS.in_progress).toBe('In progress');
    for (const s of CASE_STATUSES) expect(CASE_STATUS_LABELS[s]).not.toContain('_');
    expect(typeof core.scanAcuteSymptoms).toBe('function');
    expect(typeof core.evaluateBodyPain).toBe('function');
    expect(typeof core.mergeSignalsIntoCases).toBe('function');
    expect(typeof core.composeCaseAlerts).toBe('function');
  });
});
