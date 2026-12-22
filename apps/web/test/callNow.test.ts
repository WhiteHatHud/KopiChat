import { describe, expect, it } from 'vitest';
import { FOLLOW_ALERTS_MS, formatManualCallStatus, isManualCallActive, shouldKeepFollowing, type CallProgress } from '../src/callNow';

const p = (overrides: Partial<CallProgress>): CallProgress => ({
  id: '2026-10-01-now-1',
  status: 'requested',
  trigger: 'staff',
  requestedBy: 'staff-1',
  startedAt: '2026-10-01T03:00:00.000Z',
  endedAt: null,
  durationSec: null,
  endedBy: null,
  failureCode: null,
  ...overrides,
});

describe('following a call staff asked for', () => {
  it('keeps following until the call has ended', () => {
    expect(['requested', 'scheduled', 'in_progress'].every((s) => isManualCallActive(s as CallProgress['status']))).toBe(true);
    expect(['completed', 'no_answer', 'failed'].some((s) => isManualCallActive(s as CallProgress['status']))).toBe(false);
  });

  it('says where the call is', () => {
    expect(formatManualCallStatus(p({ status: 'scheduled' }), 'Auntie Mei')).toBe('Ringing Auntie Mei…');
    expect(formatManualCallStatus(p({ status: 'in_progress' }), 'Auntie Mei')).toBe('KopiChat is on the call with Auntie Mei.');
    expect(formatManualCallStatus(p({ status: 'no_answer' }), 'Auntie Mei')).toBe('Auntie Mei did not answer.');
    expect(formatManualCallStatus(p({ status: 'completed', durationSec: 185, endedBy: 'agent' }), 'Auntie Mei')).toContain('after 3:05');
  });

  it('says why a call was not made, and when it ended badly', () => {
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: 'budget_exhausted' }), 'Auntie Mei')).toContain('budget');
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: '21219' }), 'Auntie Mei')).toBe('The call could not be made.');
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: 'paused' }), 'Auntie Mei')).toContain('paused');
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: 'not_placed' }), 'Auntie Mei')).toContain('You can ask again');
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'silent_after_greeting' }), 'Auntie Mei')).toContain('did not speak');
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'emergency' }), 'Auntie Mei')).toContain('emergency');
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'stream_dropped' }), 'Auntie Mei')).toBe('The call dropped because of a technical problem on our side.');
  });

  it('does not claim anyone joined an emergency call, and says when the senior is waiting for them', () => {
    expect(formatManualCallStatus(p({ status: 'in_progress', endedBy: 'emergency' }), 'Auntie Mei')).toBe(
      'Auntie Mei may need help now. KopiChat is phoning AAC care staff and next-of-kin to join the call.',
    );
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'emergency' }), 'Auntie Mei')).not.toMatch(/put through|connected/);
  });

  describe('emergency alert calls', () => {
    type Leg = NonNullable<CallProgress['emergencyLegs']>[number];
    const done = (emergencyLegs: CallProgress['emergencyLegs']) => formatManualCallStatus(p({ status: 'completed', endedBy: 'emergency', emergencyLegs }), 'Auntie Mei');
    const leg = (role: Leg['role'], o: Partial<Leg> = {}): Leg => ({ role, outcome: 'ringing', answered: false, acknowledged: false, placed: true, settled: false, ...o });

    it('reads as the last recorded state, keeps answered and pressed 1 apart, and never says joined', () => {
      const text = done([leg('staff', { outcome: 'answered', answered: true }), leg('family')]);
      expect(text).toContain('So far, 1 of 2 alert calls were answered; nobody has pressed 1.');
      expect(text).not.toMatch(/joined|acknowledged|to join/);
    });

    it('says how many pressed 1 only when someone did', () => {
      expect(done([leg('staff', { answered: true, acknowledged: true }), leg('family', { answered: true })])).toContain('So far, 2 of 2 alert calls were answered; 1 pressed 1.');
      expect(done([leg('staff', { answered: true, acknowledged: true })])).toContain('So far, 1 of 1 alert call was answered; 1 pressed 1.');
    });

    it('names only the roles that were actually placed', () => {
      const text = done([leg('staff', { answered: true }), leg('family', { placed: false, outcome: null, settled: true })]);
      expect(text).toContain('phoned care staff.');
      expect(text).toContain('1 of 1 alert call was answered');
      expect(text).not.toMatch(/next-of-kin/);
      expect(done([leg('staff', { placed: false, outcome: null }), leg('family')])).toContain('phoned next-of-kin.');
      expect(done([leg('staff'), leg('family')])).toContain('phoned care staff and next-of-kin.');
    });

    it('does not say anyone was phoned when no leg was placed', () => {
      const text = done([leg('staff', { placed: false, outcome: null }), leg('family', { placed: false, outcome: 'failed', settled: true })]);
      expect(text).toBe('KopiChat treated this call as an emergency. Open the case to see who was alerted.');
    });

    it('keeps today’s text when the response has no legs', () => {
      const today = 'KopiChat treated this call as an emergency and phoned care staff and next-of-kin. Open the case to see who was alerted.';
      expect(done(undefined)).toBe(today);
      expect(done([])).toBe(today);
    });
  });

  describe('when to stop following', () => {
    const ended = (legs: CallProgress['emergencyLegs']) => p({ status: 'completed', endedBy: 'emergency', emergencyLegs: legs });
    const ringing = { role: 'staff' as const, outcome: 'ringing', answered: false, acknowledged: false, placed: true, settled: false };
    const t0 = 1_000_000;

    it('follows an active call, and an ended one without legs stops at once', () => {
      expect(shouldKeepFollowing(p({ status: 'in_progress' }), t0, null)).toBe(true);
      expect(shouldKeepFollowing(p({ status: 'completed', endedBy: 'agent' }), t0, t0)).toBe(false);
      expect(shouldKeepFollowing(ended([]), t0, t0)).toBe(false);
    });

    it('keeps following an ended call while a placed leg is unsettled, for a bounded time', () => {
      expect(shouldKeepFollowing(ended([ringing]), t0 + 1000, t0)).toBe(true);
      expect(shouldKeepFollowing(ended([ringing]), t0 + FOLLOW_ALERTS_MS, t0)).toBe(false);
    });

    it('keeps following while a transfer still holds a claim on a leg it has not dialled yet', () => {
      expect(shouldKeepFollowing(ended([{ ...ringing, placed: false, outcome: null }]), t0 + 1000, t0)).toBe(true);
    });

    it('stops once every placed leg has settled, and ignores legs never placed', () => {
      expect(shouldKeepFollowing(ended([{ ...ringing, outcome: 'completed', settled: true }]), t0 + 1000, t0)).toBe(false);
      expect(shouldKeepFollowing(ended([{ ...ringing, placed: false, outcome: null, settled: true }]), t0 + 1000, t0)).toBe(false);
    });
  });
});
