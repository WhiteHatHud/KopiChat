import { describe, expect, it } from 'vitest';
import { activeTriageLevel, mergeSignalsIntoCases } from '../src/caseWorkflow.js';
import { caseOf, detection, idGen } from './fixtures.js';

describe('mergeSignalsIntoCases', () => {
  it('creates a new case when none is open', () => {
    const { cases, changes } = mergeSignalsIntoCases([], [detection()], idGen());
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ id: 'new-1', rule: 'I2', autoUrgency: 'watch', status: 'open' });
    expect(changes).toEqual([expect.objectContaining({ type: 'created', caseId: 'new-1', from: null, to: 'watch' })]);
  });

  it('merges same senior and impact area into one open case', () => {
    const { cases, changes } = mergeSignalsIntoCases(
      [caseOf()],
      [detection({ detectedAt: '2026-10-02T09:05:00.000Z', summary: 'Barely ate again' })],
      idGen(),
    );
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections).toHaveLength(2);
    expect(cases[0]!.updatedAt).toBe('2026-10-02T09:05:00.000Z');
    expect(changes[0]).toMatchObject({ type: 'updated', from: 'watch', to: 'watch' });
  });

  it('keeps different impact areas (including I5) and different seniors in separate cases', () => {
    const { cases } = mergeSignalsIntoCases(
      [caseOf()],
      [
        detection({ rule: 'I3', urgency: 'action' }),
        detection({ rule: 'I5', urgency: 'watch', painArea: 'knee', painGuidance: 'gentle_exercises' }),
        detection({ residentId: 'res-2' }),
      ],
      idGen(),
    );
    expect(cases.map((c) => `${c.residentId}/${c.rule}`)).toEqual(['res-1/I2', 'res-1/I3', 'res-1/I5', 'res-2/I2']);
  });

  it('opens a new case when previous is closed and merges into in_progress', () => {
    const closed = mergeSignalsIntoCases([caseOf({ status: 'closed' })], [detection()], idGen());
    expect(closed.cases).toHaveLength(2);
    expect(closed.changes[0]!.type).toBe('created');
    expect(mergeSignalsIntoCases([caseOf({ status: 'in_progress' })], [detection()], idGen()).cases).toHaveLength(1);
  });

  it('escalates automatically but never lowers triage level automatically', () => {
    const up = mergeSignalsIntoCases([caseOf()], [detection({ urgency: 'urgent', poorIntakeDays: 2 })], idGen());
    expect(up.cases[0]!.autoUrgency).toBe('urgent');
    expect(up.changes[0]).toMatchObject({ type: 'escalated', from: 'watch', to: 'urgent' });

    const down = mergeSignalsIntoCases([caseOf({ autoUrgency: 'urgent' })], [detection({ urgency: 'watch' })], idGen());
    expect(down.cases[0]!.autoUrgency).toBe('urgent');
    expect(down.changes[0]).toMatchObject({ type: 'updated', from: 'urgent', to: 'urgent' });
  });

  it('clears staff override only when detection escalates above it', () => {
    const lowered = caseOf({ autoUrgency: 'urgent', staffUrgency: 'watch' });
    const same = mergeSignalsIntoCases([lowered], [detection({ urgency: 'watch' })], idGen());
    expect(activeTriageLevel(same.cases[0]!)).toBe('watch');

    const higher = mergeSignalsIntoCases([lowered], [detection({ urgency: 'urgent' })], idGen());
    expect(higher.cases[0]!.staffUrgency).toBeUndefined();
    expect(activeTriageLevel(higher.cases[0]!)).toBe('urgent');
    expect(higher.changes[0]).toMatchObject({ type: 'escalated', from: 'watch', to: 'urgent' });
  });

  it('forces I1 to emergency and clamps confidence to 0..1', () => {
    const { cases } = mergeSignalsIntoCases([], [detection({ rule: 'I1', urgency: 'watch', confidence: 1.7 })], idGen());
    expect(cases[0]!.autoUrgency).toBe('emergency');
    expect(cases[0]!.detections[0]!.confidence).toBe(1);
    const neg = mergeSignalsIntoCases([], [detection({ confidence: -1 })], idGen());
    expect(neg.cases[0]!.detections[0]!.confidence).toBe(0);
  });

  it('does not mutate inputs and handles same-batch escalations', () => {
    const original = caseOf();
    mergeSignalsIntoCases([original], [detection({ urgency: 'urgent' })], idGen());
    expect(original.detections).toHaveLength(1);

    const batch = mergeSignalsIntoCases([], [detection(), detection({ urgency: 'urgent', detectedAt: '2026-10-01T08:00:00.000Z' })], idGen());
    expect(batch.cases).toHaveLength(1);
    expect(batch.changes.map((c) => c.type)).toEqual(['created', 'escalated']);
  });
});
