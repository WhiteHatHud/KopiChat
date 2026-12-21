/**
 * Surfaces unreached daily check-ins on the AAC staff dashboard separately from clinical rules
 * so system or budget outages never pollute a senior's health record.
 */

export type MissedReason = 'service_fault' | 'budget' | 'provider_fault' | 'no_answer';

export const MISSED_REASONS = ['service_fault', 'budget', 'provider_fault', 'no_answer'] as const satisfies readonly MissedReason[];

export const MISSED_LABELS: Record<MissedReason, string> = {
  service_fault: 'System fault',
  budget: 'AI budget cap',
  provider_fault: 'Could not dial',
  no_answer: 'No answer',
};

export const MISSED_MEANINGS: Record<MissedReason, string> = {
  service_fault: 'A fault on KopiChat’s side, not the senior’s. Nobody has heard from them today, so call them.',
  budget: "This month's AI budget is used up and routine calls are paused. Nobody has heard from them today.",
  provider_fault: 'The phone call could not be placed. Check the +65 number and phone line.',
  no_answer: 'We rang and no one answered. Please give them a call to check in.',
};

export function isServiceSideMiss(reason: MissedReason): boolean {
  return reason !== 'no_answer';
}

export interface CheckInAttempt {
  status: string;
  endedBy?: string;
  failureCode?: string;
}

export function classifyMissedAttempt(a: CheckInAttempt): MissedReason | null {
  // A stream that dropped without a stop is not a conversation that was held: nothing says the senior was reached.
  if (a.status === 'completed' && a.endedBy !== 'gateway_error' && a.endedBy !== 'stream_dropped') return null;
  if (a.status === 'scheduled' || a.status === 'in_progress') return null;
  if (a.status === 'no_answer') return 'no_answer';
  if (a.failureCode === 'budget_exhausted') return 'budget';
  if (a.failureCode === 'gateway_unavailable' || a.endedBy === 'gateway_error' || a.endedBy === 'stream_dropped') return 'service_fault';
  return 'provider_fault';
}

export interface MissedCheckIn {
  reason: MissedReason;
  attempts: number;
  at: string;
}

export function summarizeMissedCheckIn(attempts: readonly (CheckInAttempt & { at: string })[]): MissedCheckIn | null {
  const settled = attempts.filter((a) => classifyMissedAttempt(a) !== null || a.status === 'completed');
  if (!settled.length) return null;
  const last = settled[settled.length - 1]!;
  const reason = classifyMissedAttempt(last);
  if (!reason || settled.some((a) => classifyMissedAttempt(a) === null)) return null;
  return { reason, attempts: settled.length, at: last.at };
}
