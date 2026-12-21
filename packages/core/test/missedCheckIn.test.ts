import { describe, expect, it } from 'vitest';
import {
  MISSED_LABELS,
  MISSED_MEANINGS,
  MISSED_REASONS,
  classifyMissedAttempt,
  isServiceSideMiss,
  summarizeMissedCheckIn,
} from '../src/missedCheckIn.js';

const at = (h: number) => `2026-10-08T0${h}:00:00.000Z`;

describe('classifyMissedAttempt', () => {
  it('treats connected calls (including silence) and in-flight calls as not missed', () => {
    expect(classifyMissedAttempt({ status: 'completed', endedBy: 'agent' })).toBeNull();
    expect(classifyMissedAttempt({ status: 'completed', endedBy: 'resident' })).toBeNull();
    expect(classifyMissedAttempt({ status: 'completed', endedBy: 'emergency' })).toBeNull();
    expect(classifyMissedAttempt({ status: 'completed', endedBy: 'silent_after_greeting' })).toBeNull();
    expect(classifyMissedAttempt({ status: 'completed', endedBy: 'stopped_responding' })).toBeNull();
    expect(classifyMissedAttempt({ status: 'scheduled' })).toBeNull();
    expect(classifyMissedAttempt({ status: 'in_progress' })).toBeNull();
  });

  it('treats a completed call whose stream dropped without a stop as a service fault, not a reached check-in', () => {
    expect(classifyMissedAttempt({ status: 'completed', endedBy: 'stream_dropped' })).toBe('service_fault');
    expect(summarizeMissedCheckIn([{ status: 'completed', endedBy: 'stream_dropped', at: at(1) }])).toMatchObject({ reason: 'service_fault' });
  });

  it('distinguishes service-side misses from senior no-answer', () => {
    expect(classifyMissedAttempt({ status: 'no_answer' })).toBe('no_answer');
    expect(classifyMissedAttempt({ status: 'failed', failureCode: 'gateway_unavailable' })).toBe('service_fault');
    expect(classifyMissedAttempt({ status: 'completed', endedBy: 'gateway_error' })).toBe('service_fault');
    expect(classifyMissedAttempt({ status: 'failed', failureCode: 'budget_exhausted' })).toBe('budget');
    expect(classifyMissedAttempt({ status: 'failed', failureCode: '21219' })).toBe('provider_fault');
    expect(MISSED_REASONS.filter(isServiceSideMiss)).toEqual(['service_fault', 'budget', 'provider_fault']);
    for (const r of MISSED_REASONS) {
      expect(MISSED_LABELS[r].length).toBeGreaterThan(0);
      expect(MISSED_MEANINGS[r].length).toBeGreaterThan(0);
    }
  });
});

describe('summarizeMissedCheckIn', () => {
  it('summarizes failed check-ins and ignores days where any attempt connected', () => {
    expect(summarizeMissedCheckIn([])).toBeNull();
    expect(summarizeMissedCheckIn([{ status: 'scheduled', at: at(1) }])).toBeNull();
    expect(
      summarizeMissedCheckIn([
        { status: 'no_answer', at: at(1) },
        { status: 'completed', endedBy: 'agent', at: at(2) },
      ]),
    ).toBeNull();

    expect(
      summarizeMissedCheckIn([
        { status: 'completed', endedBy: 'gateway_error', at: at(1) },
        { status: 'failed', failureCode: 'gateway_unavailable', at: at(2) },
        { status: 'failed', failureCode: 'gateway_unavailable', at: at(3) },
      ]),
    ).toEqual({ reason: 'service_fault', attempts: 3, at: at(3) });

    expect(
      summarizeMissedCheckIn([
        { status: 'no_answer', at: at(1) },
        { status: 'in_progress', at: at(2) },
      ]),
    ).toMatchObject({ reason: 'no_answer', attempts: 1 });
  });
});
