import { describe, expect, it } from 'vitest';
import { formatManualCallStatus, isManualCallActive, type CallProgress } from '../src/callNow';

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
  });

  it('does not claim anyone joined an emergency call, and says when the senior is waiting for them', () => {
    expect(formatManualCallStatus(p({ status: 'in_progress', endedBy: 'emergency' }), 'Auntie Mei')).toBe(
      'Auntie Mei may need help now. KopiChat is phoning AAC care staff and next-of-kin to join the call.',
    );
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'emergency' }), 'Auntie Mei')).not.toMatch(/put through|connected/);
  });
});
