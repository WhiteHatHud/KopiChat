import { describe, expect, it } from 'vitest';
import { orderTriageQueue, scoreTriageCase } from '../src/queueRanking.js';
import { caseOf, detection, supported, vulnerable } from './fixtures.js';

const NOW = new Date('2026-10-01T10:00:00.000Z');

describe('scoreTriageCase', () => {
  it('builds clear Singapore English triage reasons for I1–I5', () => {
    const i1 = caseOf({ rule: 'I1', autoUrgency: 'emergency' });
    expect(scoreTriageCase(i1, [i1], vulnerable, NOW).reason).toBe(
      'Reported acute symptoms. No close supporter. Lives alone. Needs care. Chronic conditions (heart disease, diabetes)',
    );

    const i2 = caseOf({
      firstDetectedAt: '2026-09-30T08:00:00.000Z',
      detections: [detection({ poorIntakeDays: 3, confidence: 0.4 })],
    });
    const i3 = caseOf({ id: 'case-2', rule: 'I3' });
    expect(scoreTriageCase(i2, [i2, i3], supported, NOW).reason).toBe(
      'Barely eating for 3 days in a row. Lower confidence. Also shows: Speech & cognitive baseline. 26h since detection',
    );
    expect(scoreTriageCase(caseOf(), [], supported, NOW).reason).toBe('Barely ate on one day');
  });

  it('describes I3 trends, I4 silence modes, and I5 body pain guidance', () => {
    const i3 = caseOf({ rule: 'I3', detections: [detection({ rule: 'I3', changeMagnitude: 2.5, trend: 'worsening' })] });
    expect(scoreTriageCase(i3, [], supported, NOW).reason).toMatch(/getting worse/);

    const i4Stopped = caseOf({ rule: 'I4', detections: [detection({ rule: 'I4', noResponse: 'stopped_responding' })] });
    expect(scoreTriageCase(i4Stopped, [], supported, NOW).reason).toBe('Stopped responding partway through the call');

    const i5Exercise = caseOf({
      rule: 'I5',
      detections: [detection({ rule: 'I5', painArea: 'knee', painDays: 1, painGuidance: 'gentle_exercises' })],
    });
    expect(scoreTriageCase(i5Exercise, [], supported, NOW).reason).toContain('knee pain or soreness (gentle exercises suggested)');

    const i5Doctor = caseOf({
      rule: 'I5',
      detections: [detection({ rule: 'I5', painArea: 'back', painDays: 3, painGuidance: 'connect_doctor' })],
    });
    expect(scoreTriageCase(i5Doctor, [], supported, NOW).reason).toContain('back pain or soreness over 3 days (connect with doctor/polyclinic)');
  });

  it('weights confidence, overlap, streak/pain duration, vulnerability, and elapsed time', () => {
    const lo = scoreTriageCase(caseOf({ detections: [detection({ confidence: 0.3 })] }), [], supported, NOW);
    const hi = scoreTriageCase(caseOf({ detections: [detection({ confidence: 0.9 })] }), [], supported, NOW);
    expect(hi.score).toBeGreaterThan(lo.score);

    const c = caseOf();
    const alone = scoreTriageCase(c, [c], supported, NOW);
    const overlap = scoreTriageCase(
      c,
      [c, caseOf({ id: 'x', rule: 'I3' }), caseOf({ id: 'y', rule: 'I3' }), caseOf({ id: 'z', residentId: 'res-2', rule: 'I1' })],
      supported,
      NOW,
    );
    expect(overlap.score - alone.score).toBeCloseTo(2, 5);

    const pain1 = scoreTriageCase(caseOf({ rule: 'I5', detections: [detection({ rule: 'I5', painDays: 1 })] }), [], supported, NOW);
    const pain3 = scoreTriageCase(caseOf({ rule: 'I5', detections: [detection({ rule: 'I5', painDays: 3 })] }), [], supported, NOW);
    expect(pain3.score).toBeGreaterThan(pain1.score);

    expect(scoreTriageCase(c, [], vulnerable, NOW).score).toBeGreaterThan(scoreTriageCase(c, [], supported, NOW).score);
    expect(scoreTriageCase(caseOf({ autoUrgency: 'urgent', staffUrgency: 'action' }), [], supported, NOW).urgency).toBe('action');
  });
});

describe('orderTriageQueue', () => {
  it('orders by urgency, then score, then oldest detection', () => {
    const mk = (id: string, autoUrgency: 'emergency' | 'urgent' | 'watch', first: string, v = supported) =>
      scoreTriageCase(caseOf({ id, autoUrgency, firstDetectedAt: first }), [], v, NOW);
    const items = [
      mk('watch', 'watch', '2026-10-01T09:00:00.000Z', vulnerable),
      mk('urgent-new', 'urgent', '2026-10-01T09:59:00.000Z'),
      mk('urgent-vuln', 'urgent', '2026-10-01T09:59:00.000Z', vulnerable),
      mk('emergency', 'emergency', '2026-10-01T09:59:00.000Z'),
    ];
    expect(orderTriageQueue(items).map((i) => i.case.id)).toEqual(['emergency', 'urgent-vuln', 'urgent-new', 'watch']);

    const a = { ...scoreTriageCase(caseOf({ id: 'a', firstDetectedAt: '2026-10-01T09:00:00.000Z' }), [], supported, NOW), score: 1 };
    const b = { ...scoreTriageCase(caseOf({ id: 'b', firstDetectedAt: '2026-10-01T08:00:00.000Z' }), [], supported, NOW), score: 1 };
    expect(orderTriageQueue([a, b]).map((i) => i.case.id)).toEqual(['b', 'a']);
  });
});
