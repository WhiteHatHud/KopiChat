import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/api';
import { formatCaseEventLabel } from '../src/format';
import {
  computeClipLeadStartMs,
  formatFollowUpError,
  hasPendingFollowUpApproval,
  MAX_FOLLOW_UP_TOPICS,
  toggleFollowUpTopic,
} from '../src/followUp';

describe('toggleFollowUpTopic', () => {
  it('adds a topic (including body_pain), and takes it off when picked again', () => {
    expect(toggleFollowUpTopic([], 'body_pain')).toEqual(['body_pain']);
    expect(toggleFollowUpTopic(['sleep', 'body_pain'], 'sleep')).toEqual(['body_pain']);
  });

  it('ignores a pick beyond the limit rather than dropping one the person chose', () => {
    const full = ['sleep', 'meals', 'body_pain'];
    expect(full).toHaveLength(MAX_FOLLOW_UP_TOPICS);
    expect(toggleFollowUpTopic(full, 'recent_events')).toBe(full);
    expect(toggleFollowUpTopic(full, 'meals')).toEqual(['sleep', 'body_pain']);
  });
});

describe('computeClipLeadStartMs', () => {
  it('starts a few seconds early, because transcript times run behind the recording', () => {
    expect(computeClipLeadStartMs(20_500)).toBe(17_500);
    expect(computeClipLeadStartMs(1_000)).toBe(0);
    expect(computeClipLeadStartMs(null)).toBeUndefined();
  });
});

describe('formatFollowUpError', () => {
  const failure = (status: number, reason: string | undefined, message: string) => new ApiError(message, status, reason ? { reason } : null);

  it('uses the page’s own words for the failures staff can act on', () => {
    expect(formatFollowUpError(failure(409, 'follow_up_changed', 'raw'))).toMatch(/Read the new wording/);
    expect(formatFollowUpError(failure(502, 'question_rejected', 'raw'))).toMatch(/different topics/);
    expect(formatFollowUpError(failure(409, 'follow_up_asked', 'raw'))).toMatch(/KopiChat is already asking/);
  });

  it('falls back to what the server said, then to a plain sentence', () => {
    expect(formatFollowUpError(failure(500, undefined, 'Internal error'))).toBe('Internal error');
    expect(formatFollowUpError(failure(409, 'something_new', 'Something new happened'))).toBe('Something new happened');
    expect(formatFollowUpError('boom')).toBe('Something went wrong. Try again.');
  });
});

describe('hasPendingFollowUpApproval', () => {
  it('is true only while a drafted question waits for a staff member', () => {
    expect(hasPendingFollowUpApproval(undefined)).toBe(false);
    expect(hasPendingFollowUpApproval([{ status: 'approved' }, { status: 'answered' }])).toBe(false);
    expect(hasPendingFollowUpApproval([{ status: 'discarded' }, { status: 'proposed' }])).toBe(true);
  });
});

describe('case history labels for follow-ups', () => {
  it('names each thing that can happen to a question', () => {
    expect(formatCaseEventLabel('follow_up_approved')).toBe('Follow-up question approved');
    expect(formatCaseEventLabel('follow_up_discarded')).toBe('Follow-up question discarded');
    expect(formatCaseEventLabel('follow_up_answered')).toBe('Follow-up answered');
    expect(formatCaseEventLabel('follow_up_unconfirmed')).toBe('Follow-up not confirmed');
  });
});
