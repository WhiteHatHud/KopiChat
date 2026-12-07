import type { Turn } from './speechBaseline.js';

/**
 * Staff-approved follow-up questions that KopiChat weaves into the senior's next daily chat.
 * AAC care staff select topics from a curated list, review the drafted wording, and approve it
 * explicitly before KopiChat ever speaks it on a call.
 */

export const FOLLOW_UP_TOPICS = [
  { id: 'sleep', label: 'Sleep', guide: 'how they have been sleeping lately' },
  { id: 'meals', label: 'Meals and drinks', guide: 'what they have eaten and drunk today or yesterday' },
  {
    id: 'today_condition',
    label: 'How they feel today',
    guide: 'anything temporary affecting them today, such as a mild flu, sore throat, or tiredness',
  },
  {
    id: 'body_pain',
    label: 'Body aches and mobility',
    guide: 'how their knees, back, or joints feel and whether light stretching has helped',
  },
  {
    id: 'recent_events',
    label: 'Recent events',
    guide: 'anything that happened in the last few days, such as family visits or AAC activities',
  },
  {
    id: 'going_out',
    label: 'Going out',
    guide: 'whether they have been out to the kopitiam, wet market, park, or AAC lately',
  },
  {
    id: 'hearing_line',
    label: 'Hearing on the phone',
    guide: 'whether they can hear KopiChat clearly on the phone line',
  },
] as const;

export type FollowUpTopic = (typeof FOLLOW_UP_TOPICS)[number]['id'];
export const FOLLOW_UP_TOPIC_IDS = FOLLOW_UP_TOPICS.map((t) => t.id) as [FollowUpTopic, ...FollowUpTopic[]];

export const MAX_FOLLOW_UP_TOPICS = 3;
export const MAX_FOLLOW_UP_ATTEMPTS = 2;

export type FollowUpStatus = 'proposed' | 'approved' | 'asked' | 'answered' | 'unconfirmed' | 'discarded';

export const OPEN_FOLLOW_UP_STATUSES: readonly FollowUpStatus[] = ['proposed', 'approved', 'asked'];

export const FOLLOW_UP_STATUS_LABELS: Record<FollowUpStatus, string> = {
  proposed: 'Waiting for your approval',
  approved: 'Will be asked on the next call',
  asked: 'Asked, waiting for call review',
  answered: 'Answered',
  unconfirmed: 'Not confirmed',
  discarded: 'Discarded',
};

export type FollowUpOutcome = 'answered' | 'no_answer' | 'not_reached' | 'not_reviewed';

export const FOLLOW_UP_UNCONFIRMED_TEXT: Record<Exclude<FollowUpOutcome, 'answered'>, string> = {
  no_answer: 'KopiChat asked, but the senior did not answer it.',
  not_reached: 'The question was not reached during the calls it was attempted on.',
  not_reviewed: 'The call could not be reviewed, so it is unknown whether this was answered.',
};

export interface FollowUpActor {
  uid: string;
  name: string;
}

export interface FollowUpResult {
  at: string;
  outcome: FollowUpOutcome;
  callId?: string;
  answer?: string;
  quote?: string;
  startMs?: number;
  endMs?: number;
}

export interface FollowUp {
  id: string;
  topics: FollowUpTopic[];
  /** Exact approved wording KopiChat speaks on the call. */
  question: string;
  /** Short staff-facing context note (never spoken aloud). */
  summary: string;
  status: FollowUpStatus;
  createdAt: string;
  createdBy: FollowUpActor;
  approvedAt?: string;
  approvedBy?: FollowUpActor;
  attempts: number;
  askedCallId?: string;
  askedAt?: string;
  result?: FollowUpResult;
  discardedAt?: string;
}

export const FOLLOW_UP_QUESTION_MIN = 12;
export const FOLLOW_UP_QUESTION_MAX = 160;

/**
 * Safety filter preventing diagnostic terms, clinical surveillance cues, or financial/scam terms
 * from ever being spoken during a friendly KopiChat check-in.
 */
const DISALLOWED_TERMS =
  /\b(dementia|alzheimer\w*|diagnos\w*|disease|disorder|illness|symptoms?|medic\w*|pills?|prescri\w*|dose|doctor|hospital|speech|speak\w*|voice|memory|forget\w*|recorded|record|analy[sz]\w*|score\w*|test\w*|monitor\w*|care team|staff|worried|concern\w*|hang up|end (the|this|our) call|good-?bye|emergency|ambulance|police|bank|money|cash|password|pin number|singpass|otp)\b/i;

const SINGLE_QUESTION_SHAPE = /^[A-Za-z][A-Za-z ,'-]*\?$/;

export type QuestionCheck = { ok: true; question: string } | { ok: false; reason: string };

export function validateStaffPrompt(raw: string): QuestionCheck {
  const question = raw.replace(/[\u2019\u2018]/g, "'").replace(/\s+/g, ' ').trim();
  if (question.length < FOLLOW_UP_QUESTION_MIN) return { ok: false, reason: 'too short' };
  if (question.length > FOLLOW_UP_QUESTION_MAX) return { ok: false, reason: 'too long' };
  if (!SINGLE_QUESTION_SHAPE.test(question)) return { ok: false, reason: 'must be one plain question' };
  if ((question.match(/\?/g) ?? []).length !== 1) return { ok: false, reason: 'must be one question' };
  if (DISALLOWED_TERMS.test(question)) return { ok: false, reason: 'uses words a friendly check-in must not' };
  return { ok: true, question };
}

export function sanitizeFollowUpNote(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240);
}

export function parseFollowUpTopics(input: readonly string[]): FollowUpTopic[] | null {
  const ids = [...new Set(input)];
  if (ids.length === 0 || ids.length > MAX_FOLLOW_UP_TOPICS) return null;
  return ids.every((i): i is FollowUpTopic => (FOLLOW_UP_TOPIC_IDS as readonly string[]).includes(i)) ? ids : null;
}

export const isPendingFollowUp = (f: FollowUp) => OPEN_FOLLOW_UP_STATUSES.includes(f.status);

export const STALE_ASKED_MS = 24 * 60 * 60 * 1000;

export const isExpiredAskedFollowUp = (f: FollowUp, now: Date) =>
  f.status === 'asked' && !!f.askedAt && now.getTime() - Date.parse(f.askedAt) >= STALE_ASKED_MS;

export function confirmStaffFollowUp(f: FollowUp, by: FollowUpActor, now: string): FollowUp {
  return { ...f, status: 'approved', approvedAt: now, approvedBy: by };
}

export function cancelStaffFollowUp(f: FollowUp, now: string): FollowUp {
  return { ...f, status: 'discarded', discardedAt: now };
}

export function recordFollowUpAsked(f: FollowUp, callId: string, now: string): FollowUp {
  return { ...f, status: 'asked', attempts: f.attempts + 1, askedCallId: callId, askedAt: now };
}

export interface FollowUpReview {
  asked: boolean;
  askedTurn: number;
  answerTurn: number | null;
  summary: string;
}

const RESULT_TEXT_MAX = 300;
const STOP_WORDS = new Set([
  'the', 'and', 'you', 'your', 'have', 'been', 'how', 'did', 'does', 'any', 'for', 'with', 'that', 'this',
  'are', 'was', 'were', 'today', 'lately',
]);

const contentWords = (s: string) => s.toLowerCase().match(/[a-z']{3,}/g)?.filter((w) => !STOP_WORDS.has(w)) ?? [];

export function turnMatchesPrompt(turnText: string, question: string): boolean {
  const wanted = new Set(contentWords(question));
  if (wanted.size === 0) return false;
  const said = new Set(contentWords(turnText));
  let hit = 0;
  for (const w of wanted) if (said.has(w)) hit++;
  return hit >= Math.min(2, wanted.size) && hit / wanted.size >= 0.5;
}

const ANSWER_WINDOW_TURNS = 6;

export function settleFollowUpFromCall(
  f: FollowUp,
  callId: string,
  transcript: Turn[],
  review: FollowUpReview | null | undefined,
  now: string,
  final = true,
): FollowUp {
  if (f.status !== 'asked' || f.askedCallId !== callId) return f;

  const notReached = (): FollowUp => {
    if (f.attempts < MAX_FOLLOW_UP_ATTEMPTS) {
      const { askedCallId: _c, askedAt: _a, ...rest } = f;
      return { ...rest, status: 'approved' };
    }
    return { ...f, status: 'unconfirmed', result: { at: now, outcome: 'not_reached', callId } };
  };
  const unconfirmed = (outcome: 'no_answer' | 'not_reviewed'): FollowUp => ({
    ...f,
    status: 'unconfirmed',
    result: { at: now, outcome, callId },
  });

  if (!review) {
    if (!final) return f;
    return transcript.some((t) => t.speaker === 'resident') ? unconfirmed('not_reviewed') : notReached();
  }

  const asked =
    review.asked && transcript[review.askedTurn]?.speaker === 'agent' && turnMatchesPrompt(transcript[review.askedTurn]!.text, f.question);
  if (!asked) return final ? notReached() : f;

  const answerTurn = review.answerTurn;
  const answer =
    answerTurn !== null && Number.isInteger(answerTurn) && answerTurn > review.askedTurn && answerTurn <= review.askedTurn + ANSWER_WINDOW_TURNS
      ? transcript[answerTurn]
      : undefined;
  const summary = sanitizeFollowUpNote(review.summary).slice(0, RESULT_TEXT_MAX);
  if (answer?.speaker !== 'resident' || !summary || !answer.text.trim()) return final ? unconfirmed('no_answer') : f;
  return {
    ...f,
    status: 'answered',
    result: {
      at: now,
      outcome: 'answered',
      callId,
      answer: summary,
      quote: answer.text.trim().slice(0, RESULT_TEXT_MAX),
      startMs: answer.startMs,
      endMs: answer.endMs,
    },
  };
}
