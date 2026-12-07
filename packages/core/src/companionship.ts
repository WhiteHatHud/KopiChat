/**
 * Tracks companionship needs using the validated 3-item UCLA scale (ULS-3) alongside everyday
 * conversation cues, and alerts next-of-kin gently when a phone call or visit would be welcome.
 */

import { truncateSingleSms, type OutboxMessage } from './alertPlanner.js';
import { CYCLE_DAYS, tallyScaleScore, type InstrumentScore, type ItemAnswer } from './functionalCheck.js';

export const LONELINESS_TAGS: readonly string[] = ['mood.lonely', 'social.no_contact', 'social.missed_group'];

export interface CallSignal {
  date: string;
  tagIds: readonly string[];
  askedForContact?: boolean;
}

export type LonelinessStatus = 'incomplete' | 'settled' | 'lonely' | 'worsening';

export interface LonelinessAssessment {
  status: LonelinessStatus;
  current: InstrumentScore;
  previous: InstrumentScore;
  calls: number;
  callsWithSignal: number;
  contactRequests: number;
  heardInCalls: boolean;
  summary: string;
}

export const SIGNAL_WINDOW_DAYS = CYCLE_DAYS;
export const MIN_SIGNAL_CALLS = 2;
export const RISE_IS_WORSE = 2;

const DAY_MS = 86_400_000;

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function summarizeCompanionship(a: Omit<LonelinessAssessment, 'summary'>): string {
  const heard = a.callsWithSignal
    ? ` Mentioned feeling on their own in ${a.callsWithSignal} of the last ${a.calls} calls.`
    : '';
  const asked = a.contactRequests
    ? ` Asked for someone to call them ${a.contactRequests > 1 ? `${a.contactRequests} times` : 'once'}.`
    : '';
  const scale = {
    incomplete: `Companionship check answered ${a.current.answered} of ${a.current.of}, so it cannot be read yet.`,
    settled: 'Companionship check is below its cutoff.',
    lonely: 'Companionship check is at or above its cutoff; worth follow-up by AAC staff or befriending volunteers.',
    worsening: 'Companionship check has crossed its cutoff since the last rotation; worth follow-up by AAC staff.',
  }[a.status];
  return `${scale}${heard}${asked}`;
}

export function evaluateCompanionship(
  answers: readonly ItemAnswer[],
  calls: readonly CallSignal[],
  asOf: string,
): LonelinessAssessment {
  const current = tallyScaleScore('ULS-3', answers, asOf);
  const previous = tallyScaleScore('ULS-3', answers, shiftDate(asOf, -CYCLE_DAYS));
  const since = shiftDate(asOf, -SIGNAL_WINDOW_DAYS);
  const window = calls.filter((c) => c.date > since && c.date <= asOf);
  const callsWithSignal = window.filter((c) => c.tagIds.some((t) => LONELINESS_TAGS.includes(t))).length;
  const contactRequests = window.filter((c) => c.askedForContact).length;
  const heardInCalls = callsWithSignal >= MIN_SIGNAL_CALLS || contactRequests > 0;

  let status: LonelinessStatus;
  if (current.positive === null) status = 'incomplete';
  else if (!current.positive) status = 'settled';
  else if (previous.positive === false || (previous.positive !== null && current.score - previous.score >= RISE_IS_WORSE)) {
    status = 'worsening';
  } else status = 'lonely';

  const without = { status, current, previous, calls: window.length, callsWithSignal, contactRequests, heardInCalls };
  return { ...without, summary: summarizeCompanionship(without) };
}

export function shouldNotifyNokCompanionship(a: LonelinessAssessment): boolean {
  return a.status === 'worsening' || (a.status === 'lonely' && a.previous.positive === null);
}

export interface LonelinessNoticeContext {
  residentId: string;
  preferredName: string;
  cycleStart: string;
  dashboardUrl: string;
}

export function buildCompanionshipKey(residentId: string, cycleStart: string): string {
  return `lonely:${residentId}:${cycleStart}`;
}

export function formatCompanionshipMessage(
  name: string,
  dashboardUrl: string,
  channel: 'sms' | 'email',
): { subject: string; body: string } {
  const subject = `${name} would welcome more company`;
  if (channel === 'sms') {
    return {
      subject,
      body: truncateSingleSms(
        '[KopiChat] ',
        `${name} would welcome more company just now. A phone call from you would mean a lot.`,
        ' KopiChat is the daily check-in service.',
      ),
    };
  }
  return {
    subject: `[KopiChat] ${subject}`,
    body:
      `Over the last couple of weeks ${name} has shared during daily KopiChat check-in calls that more company would be welcome.\n\n` +
      `Nothing is wrong and this is not a medical alert. A phone call or visit from you would mean a lot.\n\n` +
      `What ${name} has been up to: ${dashboardUrl}`,
  };
}

export function composeCompanionshipAlerts(
  ctx: LonelinessNoticeContext,
  family: { sms?: string; email?: string },
): OutboxMessage[] {
  const channels: ('sms' | 'email')[] = [];
  if (family.sms) channels.push('sms');
  if (family.email) channels.push('email');
  return channels.map((channel) => ({
    idempotencyKey: `${buildCompanionshipKey(ctx.residentId, ctx.cycleStart)}:${channel}`,
    caseId: buildCompanionshipKey(ctx.residentId, ctx.cycleStart),
    kind: 'loneliness' as const,
    urgency: 'watch' as const,
    recipient: 'family' as const,
    channel,
    address: (channel === 'sms' ? family.sms : family.email)!,
    ...formatCompanionshipMessage(ctx.preferredName, ctx.dashboardUrl, channel),
    priority: 'normal' as const,
  }));
}
