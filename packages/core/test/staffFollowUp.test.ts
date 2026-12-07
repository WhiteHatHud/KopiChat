import { describe, expect, it } from 'vitest';
import {
  FOLLOW_UP_TOPICS,
  MAX_FOLLOW_UP_ATTEMPTS,
  cancelStaffFollowUp,
  confirmStaffFollowUp,
  isExpiredAskedFollowUp,
  isPendingFollowUp,
  parseFollowUpTopics,
  recordFollowUpAsked,
  settleFollowUpFromCall,
  turnMatchesPrompt,
  validateStaffPrompt,
  type FollowUp,
  type FollowUpReview,
  type Turn,
} from '../src/index.js';

const NOW = '2026-10-05T01:00:00.000Z';
const QUESTION = 'Did you sleep well last night?';

function followUp(overrides: Partial<FollowUp> = {}): FollowUp {
  return {
    id: 'f1',
    topics: ['sleep'],
    question: QUESTION,
    summary: 'Checks how they slept.',
    status: 'approved',
    createdAt: '2026-10-04T00:00:00.000Z',
    createdBy: { uid: 'staff-1', name: 'Mei Lin' },
    approvedAt: '2026-10-04T00:05:00.000Z',
    approvedBy: { uid: 'staff-1', name: 'Mei Lin' },
    attempts: 0,
    ...overrides,
  };
}

const asked = (overrides: Partial<FollowUp> = {}) => followUp({ status: 'asked', attempts: 1, askedCallId: 'call-1', askedAt: NOW, ...overrides });

const TRANSCRIPT: Turn[] = [
  { speaker: 'agent', text: 'Hello Auntie Lim, this is KopiChat.', startMs: 0, endMs: 2000 },
  { speaker: 'resident', text: 'Hello dear.', startMs: 2500, endMs: 3500 },
  { speaker: 'agent', text: 'Did you sleep well last night?', startMs: 4000, endMs: 6000 },
  { speaker: 'resident', text: 'Not really, I kept waking up.', startMs: 6500, endMs: 9000 },
];

const REVIEW: FollowUpReview = { asked: true, askedTurn: 2, answerTurn: 3, summary: 'Did not sleep well; woke up often.' };

describe('validateStaffPrompt & parseFollowUpTopics', () => {
  it('accepts a single friendly question and rejects clinical, scam, or multi-question prompts', () => {
    expect(validateStaffPrompt('  Did you   sleep well last night?  ')).toEqual({ ok: true, question: QUESTION });
    expect(validateStaffPrompt('Did you sleep well\nlast night?')).toEqual({ ok: true, question: QUESTION });
    for (const bad of [
      'Sleep ok?',
      'Did you sleep well? Did you eat?',
      'Tell me how you slept last night.',
      'Did you sleep 8 hours last night?',
      'Do you have any symptoms of dementia today?',
      'Could you tell me your Singpass password please?',
      'Could you read me your OTP?',
      'Would you like to end this call now?',
    ]) {
      expect(validateStaffPrompt(bad).ok).toBe(false);
    }
  });

  it('supports body_pain topic and deduplicates selections', () => {
    expect(parseFollowUpTopics(['sleep', 'body_pain', 'sleep'])).toEqual(['sleep', 'body_pain']);
    expect(FOLLOW_UP_TOPICS.map((t) => t.id)).toContain('body_pain');
    expect(parseFollowUpTopics([])).toBeNull();
    expect(parseFollowUpTopics(['sleep', 'meals', 'going_out', 'recent_events'])).toBeNull();
  });
});

describe('follow-up lifecycle & settlement', () => {
  it('transitions statuses and tracks staleness', () => {
    const a = confirmStaffFollowUp(followUp({ status: 'proposed' }), { uid: 'staff-2', name: 'Wei Ming' }, NOW);
    expect(a).toMatchObject({ status: 'approved', approvedAt: NOW, approvedBy: { uid: 'staff-2', name: 'Wei Ming' } });
    expect(recordFollowUpAsked(followUp(), 'call-1', NOW)).toMatchObject({ status: 'asked', attempts: 1, askedCallId: 'call-1' });
    expect(isPendingFollowUp(cancelStaffFollowUp(followUp(), NOW))).toBe(false);
    expect(isExpiredAskedFollowUp(asked({ askedAt: '2026-10-04T01:00:00.000Z' }), new Date('2026-10-05T01:00:00.000Z'))).toBe(true);
    expect(isExpiredAskedFollowUp(asked({ askedAt: '2026-10-04T01:00:00.000Z' }), new Date('2026-10-05T00:59:00.000Z'))).toBe(false);
  });

  it('matches spoken prompts and settles answers, retries, and unconfirmed outcomes', () => {
    expect(turnMatchesPrompt('Lovely. Did you sleep well last night?', QUESTION)).toBe(true);
    expect(turnMatchesPrompt('Hello Auntie Lim, this is KopiChat.', QUESTION)).toBe(false);
    expect(turnMatchesPrompt('Are you doing well today?', 'Are you eating well?')).toBe(false);

    const answered = settleFollowUpFromCall(asked(), 'call-1', TRANSCRIPT, REVIEW, NOW);
    expect(answered).toMatchObject({ status: 'answered', result: { outcome: 'answered', quote: 'Not really, I kept waking up.' } });

    expect(settleFollowUpFromCall(asked(), 'call-1', TRANSCRIPT, { ...REVIEW, answerTurn: null, summary: '' }, NOW)).toMatchObject({
      status: 'unconfirmed',
      result: { outcome: 'no_answer' },
    });
    expect(settleFollowUpFromCall(asked(), 'call-1', TRANSCRIPT, null, NOW)).toMatchObject({
      status: 'unconfirmed',
      result: { outcome: 'not_reviewed' },
    });

    const notAsked: FollowUpReview = { asked: false, askedTurn: 0, answerTurn: null, summary: '' };
    expect(settleFollowUpFromCall(asked(), 'call-1', TRANSCRIPT, notAsked, NOW).status).toBe('approved');
    expect(
      settleFollowUpFromCall(asked({ attempts: MAX_FOLLOW_UP_ATTEMPTS, askedCallId: 'call-2' }), 'call-2', TRANSCRIPT, notAsked, NOW),
    ).toMatchObject({ status: 'unconfirmed', result: { outcome: 'not_reached' } });

    const f = asked();
    expect(settleFollowUpFromCall(f, 'call-1', TRANSCRIPT, null, NOW, false)).toBe(f);
    expect(settleFollowUpFromCall(f, 'call-1', TRANSCRIPT, REVIEW, NOW, false).status).toBe('answered');
  });
});
