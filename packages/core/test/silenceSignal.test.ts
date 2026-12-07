import { describe, expect, it } from 'vitest';
import { createSilenceEscalation, evaluateSilenceSignal } from '../src/silenceSignal.js';

describe('evaluateSilenceSignal (I4)', () => {
  it('flags review today when senior answered and never spoke', () => {
    const a = evaluateSilenceSignal('silent_after_greeting');
    expect(a.urgency).toBe('urgent');
    expect(a.summary).toContain('never spoke');
    expect(evaluateSilenceSignal('silent_after_greeting', 3).urgency).toBe('urgent');
  });

  it('monitors repeated mid-call drop-offs while ignoring one-offs', () => {
    expect(evaluateSilenceSignal('stopped_responding').urgency).toBeNull();
    expect(evaluateSilenceSignal('stopped_responding', 0).urgency).toBeNull();
    const a = evaluateSilenceSignal('stopped_responding', 2);
    expect(a.urgency).toBe('watch');
    expect(a.summary).toContain('2 recent calls');
  });

  it('creates an I1 emergency escalation when all prompts are exhausted', () => {
    const d = createSilenceEscalation('res-1', 'silent_after_greeting', '2026-10-02T01:00:00.000Z');
    expect(d).toMatchObject({ residentId: 'res-1', rule: 'I1', urgency: 'emergency', noResponse: 'silent_after_greeting' });
  });
});
