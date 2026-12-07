import { createHash } from 'node:crypto';
import type { CaseChange } from './caseWorkflow.js';
import type { Contact, ContactChannel, DeliveryReport, DeliveryStatus } from './domain.js';
import { IMPACT_LABELS } from './queueRanking.js';
import { TRIAGE_LABELS, type TriageLevel } from './triageLevel.js';

export interface NotificationContext {
  /** Registered senior name (not greeting nickname). */
  residentName: string;
  staff: Contact;
  family?: Contact;
  caseUrl: string;
  dashboardUrl: string;
  staffPhone: string;
}

export type OutboxKind = 'contact_request' | 'loneliness';
export type OutboxRecipient = 'staff' | 'family' | 'contact';

export interface OutboxMessage {
  idempotencyKey: string;
  caseId: string;
  kind?: OutboxKind;
  urgency: TriageLevel;
  recipient: OutboxRecipient;
  channel: ContactChannel;
  address: string;
  subject: string;
  body: string;
  priority: 'immediate' | 'normal';
}

const ALERT_ROUTING: Record<TriageLevel, { staff: boolean; family: boolean }> = {
  emergency: { staff: true, family: true },
  urgent: { staff: true, family: false },
  action: { staff: false, family: false },
  watch: { staff: false, family: false },
};

/** Hashes destination numbers/emails so logs and idempotency keys never leak PII under PDPA. */
export function hashRecipientTarget(address: string): string {
  return createHash('sha256').update(address).digest('hex').slice(0, 32);
}

export function buildAlertDedupKey(
  caseId: string,
  urgency: TriageLevel,
  recipient: OutboxRecipient,
  channel: ContactChannel,
  address: string,
  escalatedFrom?: TriageLevel | null,
): string {
  const level = escalatedFrom ? `${urgency}:from-${escalatedFrom}` : urgency;
  return `${caseId}:${level}:${recipient}:${channel}:${hashRecipientTarget(address)}`;
}

const DELIVERY_PROGRESS: Record<DeliveryStatus, number> = {
  queued: 0,
  sending: 1,
  ringing: 1,
  sent: 2,
  delivered: 3,
  answered: 3,
  undelivered: 3,
  failed: 3,
  no_answer: 3,
  busy: 3,
  canceled: 3,
};

export function advanceDeliveryState(current: DeliveryReport | undefined, next: DeliveryReport): DeliveryReport {
  if (current && DELIVERY_PROGRESS[next.status] <= DELIVERY_PROGRESS[current.status]) return current;
  return next;
}

function collectEndpoints(contact: Contact, includeVoice: boolean): { channel: ContactChannel; address: string }[] {
  const out: { channel: ContactChannel; address: string }[] = [];
  if (contact.sms) out.push({ channel: 'sms', address: contact.sms });
  if (contact.email) out.push({ channel: 'email', address: contact.email });
  for (const token of contact.pushTokens ?? []) out.push({ channel: 'push', address: token });
  if (includeVoice && contact.voice) out.push({ channel: 'voice', address: contact.voice });
  return out;
}

/**
 * Fits an SMS cleanly into a single carrier segment (160 GSM ASCII characters, or 70 UCS-2)
 * without clickable URLs or embedded phone numbers (aligning with Singapore IMDA anti-scam SMS practices).
 */
export function truncateSingleSms(head: string, middle: string, tail: string, unicode = false): string {
  const clean = (t: string) =>
    unicode
      ? t
      : t
          .normalize('NFKD')
          .replace(/[\u2018\u2019]/g, "'")
          .replace(/[\u201C\u201D]/g, '"')
          .replace(/[\u2013\u2014]/g, '-')
          .replace(/[^ -~]/g, '');
  const [h, m, t] = [clean(head), clean(middle), clean(tail)];
  const room = (unicode ? 70 : 160) - h.length - t.length;
  const fitted = m.length <= room ? m : room > 3 ? `${m.slice(0, room - 3).trimEnd()}...` : '';
  return `${h}${fitted}${t}`;
}

function formatStaffAlert(change: CaseChange, ctx: NotificationContext, channel: ContactChannel): { subject: string; body: string } {
  const label = TRIAGE_LABELS[change.to];
  const impact = IMPACT_LABELS[change.detection.rule];
  const summary = change.detection.summary;
  return {
    subject: `[KopiChat ${label}] ${ctx.residentName}: ${impact}`,
    body:
      channel === 'sms'
        ? truncateSingleSms(`[KopiChat ${label}] ${ctx.residentName}: `, summary, '. Open the KopiChat staff queue for details.')
        : `[KopiChat ${label}] ${ctx.residentName}\n${impact}: ${summary}\nCase: ${ctx.caseUrl}`,
  };
}

/** Next-of-kin messages carry plain-language summaries only, never verbatim transcript quotes. */
function formatNokAlert(change: CaseChange, ctx: NotificationContext, channel: ContactChannel): { subject: string; body: string } {
  const summary = change.detection.summary;
  const name = ctx.residentName;
  const label = TRIAGE_LABELS.emergency;
  return {
    subject: `[KopiChat ${label}] About ${name}`,
    body:
      channel === 'sms'
        ? truncateSingleSms(`[KopiChat ${label}] ${name}: `, summary, `. Please contact ${name} right away. Details are in your email.`)
        : `[KopiChat ${label}] During today's call, ${name} reported sudden symptoms.\n` +
          `What we heard: ${summary}\n` +
          `Please contact ${name} right away (or call 995 in an emergency).\n` +
          `AAC care staff: ${ctx.staff.name} (${ctx.staffPhone})\n` +
          `Details: ${ctx.dashboardUrl}`,
  };
}

/** Minimal emergency alert sent when next-of-kin detail sharing has been withdrawn. */
export function buildMinimalNokEmergencyAlert(name: string, channel: ContactChannel): { subject: string; body: string } {
  const subject = '[KopiChat] Urgent contact requested';
  const head = 'Please contact ';
  const tail = ' or the AAC care team right away.';
  return { subject, body: channel === 'sms' ? truncateSingleSms(head, name, tail) : head + name + tail };
}

/**
 * Generates outbox alert messages for newly created or escalated triage cases.
 */
export function composeCaseAlerts(change: CaseChange, ctx: NotificationContext): OutboxMessage[] {
  if (change.type === 'updated') return [];
  const policy = ALERT_ROUTING[change.to];
  const priority = change.to === 'emergency' ? 'immediate' : 'normal';
  const out: OutboxMessage[] = [];
  const emit = (
    recipient: 'staff' | 'family',
    contact: Contact,
    format: (channel: ContactChannel) => { subject: string; body: string },
    includeVoice: boolean,
  ) => {
    for (const { channel, address } of collectEndpoints(contact, includeVoice)) {
      out.push({
        idempotencyKey: buildAlertDedupKey(
          change.caseId,
          change.to,
          recipient,
          channel,
          address,
          change.type === 'escalated' ? change.from : null,
        ),
        caseId: change.caseId,
        urgency: change.to,
        recipient,
        channel,
        address,
        ...format(channel),
        priority,
      });
    }
  };
  if (policy.staff) emit('staff', ctx.staff, (ch) => formatStaffAlert(change, ctx, ch), change.to === 'emergency');
  if (policy.family && ctx.family) emit('family', ctx.family, (ch) => formatNokAlert(change, ctx, ch), true);
  return out;
}
