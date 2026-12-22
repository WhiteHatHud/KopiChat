import { describe, expect, it } from 'vitest';
import { callRowChip } from '../src/callRow';

describe('call row chip', () => {
  it('does not show a completed call that dropped on our side as "Talked"', () => {
    expect(callRowChip({ status: 'completed', reach: 'service_fault' })).toEqual({ label: 'Could not connect', severity: 'system' });
  });
  it('shows a reached call as talked', () => {
    expect(callRowChip({ status: 'completed', reach: 'reached' })).toEqual({ label: 'Talked', severity: 'good' });
  });
  it('keeps the status chip for missed and pending calls', () => {
    expect(callRowChip({ status: 'no_answer', reach: 'missed' })).toEqual({ label: 'No answer', severity: 'soon' });
    expect(callRowChip({ status: 'failed', reach: 'missed' })).toEqual({ label: 'Could not connect', severity: 'system' });
    expect(callRowChip({ status: 'in_progress', reach: 'pending' })).toEqual({ label: 'In progress', severity: 'none' });
  });
  it('reads by status when the response has no reach', () => {
    expect(callRowChip({ status: 'completed' })).toEqual({ label: 'Talked', severity: 'good' });
    expect(callRowChip({ status: 'no_answer' })).toEqual({ label: 'No answer', severity: 'soon' });
    expect(callRowChip({ status: 'failed' })).toEqual({ label: 'Could not connect', severity: 'system' });
    expect(callRowChip({ status: 'scheduled' })).toEqual({ label: 'Scheduled', severity: 'none' });
  });
});
