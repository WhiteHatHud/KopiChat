import { ApiError } from './api';

/** Few enough that one short question can still cover them (the server enforces the same limit). */
export const MAX_FOLLOW_UP_TOPICS = 3;

/** Picks or unpicks a topic; a fourth pick is ignored rather than pushing one out. */
export function toggleFollowUpTopic(picked: string[], id: string): string[] {
  if (picked.includes(id)) return picked.filter((p) => p !== id);
  return picked.length >= MAX_FOLLOW_UP_TOPICS ? picked : [...picked, id];
}

/** Transcript times run a few seconds behind the recording, so the clip starts a little early. */
const LEAD_IN_MS = 3000;

export function computeClipLeadStartMs(startMs: number | null): number | undefined {
  return startMs === null ? undefined : Math.max(0, startMs - LEAD_IN_MS);
}

const REASONS: Record<string, string> = {
  follow_up_changed: 'The question was drafted again by someone else. Read the new wording, then approve it.',
  follow_up_open: 'This case already has a question that is not settled.',
  follow_up_asked: 'KopiChat is already asking this on a call. It will be settled when that call has been reviewed.',
  case_closed: 'This case has been closed.',
  question_unavailable: 'Could not draft a question just now. Try again in a moment.',
  question_rejected: 'Could not draft a suitable question. Try again, or choose different topics.',
};

/** What to tell AAC staff when a follow-up action fails: the API's own sentence, in the page's words where there is one. */
export function formatFollowUpError(err: unknown): string {
  if (err instanceof ApiError) return (err.reason && REASONS[err.reason]) || err.message;
  return err instanceof Error ? err.message : 'Something went wrong. Try again.';
}

/** Whether the case needs the page's attention: a drafted question waits for a staff member. */
export function hasPendingFollowUpApproval(followUps: { status: string }[] | undefined): boolean {
  return (followUps ?? []).some((f) => f.status === 'proposed');
}
