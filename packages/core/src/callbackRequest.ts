/**
 * Relays a senior's request for a family member or friend to give them a phone call.
 */

import { hashRecipientTarget, truncateSingleSms, type OutboxMessage } from './alertPlanner.js';

export interface ContactRequest {
  /** How the senior referred to the person: "my daughter", "Auntie Mei Ling next door". */
  who: string;
  /** E.164 phone number dictated by the senior. */
  number?: string;
  /** Whether KopiChat read the number back and the senior confirmed it. */
  confirmed: boolean;
  /** Transcript turn index where the request was made. */
  turn: number;
}

const DIGIT_WORDS: Record<string, string> = {
  zero: '0',
  oh: '0',
  nought: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
};

const MULTIPLIER_WORD = /\b(double|triple)\b/i;

export interface DigitRun {
  digits: string;
  international: boolean;
}

export function extractDigitSequences(text: string): DigitRun[] {
  const runs: DigitRun[] = [];
  let current: DigitRun | null = null;
  for (const [token] of text.toLowerCase().matchAll(/\+?\d+|[a-z]+/g)) {
    const figures = /\d/.test(token);
    const digits = figures ? token.replace(/\D/g, '') : DIGIT_WORDS[token];
    if (digits === undefined) {
      current = null;
      continue;
    }
    if (current) current.digits += digits;
    else runs.push((current = { digits, international: token.startsWith('+') }));
  }
  return runs;
}

/**
 * Singapore domestic numbering plan: 8 digits beginning with 3 (VoIP), 6 (landline), or 8/9 (mobile).
 */
const SG_DOMESTIC = /^[3689]\d{7}$/;

export function formatSgE164(run: DigitRun): string | null {
  if (run.international) return /^[1-9]\d{7,14}$/.test(run.digits) ? `+${run.digits}` : null;
  if (SG_DOMESTIC.test(run.digits)) return `+65${run.digits}`;
  return null;
}

export function extractSpokenPhone(text: string): string | null {
  if (MULTIPLIER_WORD.test(text)) return null;
  const found = [...new Set(extractDigitSequences(text).flatMap((r) => formatSgE164(r) ?? []))];
  return found.length === 1 ? found[0]! : null;
}

export interface ContactRecord {
  name: string;
  relationship?: string;
  sms?: string;
}

export function matchesKnownContact(contact: ContactRecord, who: string): boolean {
  const said = who.toLowerCase();
  const parts = contact.name.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2);
  if (parts.some((w) => said.includes(w))) return true;
  const rel = contact.relationship?.toLowerCase();
  return Boolean(rel && rel.length > 2 && said.includes(rel));
}

export interface ContactRequestContext {
  callId: string;
  preferredName: string;
  family?: ContactRecord;
}

export interface ContactRequestPlan {
  message: OutboxMessage;
  needsApproval: boolean;
}

export function buildCallbackDedupKey(callId: string, address: string): string {
  return `contact:${callId}:${hashRecipientTarget(address)}`;
}

/** Single-segment SMS without links or phone numbers (Singapore IMDA-friendly). */
export function formatCallbackRequestSms(preferredName: string): string {
  return truncateSingleSms(
    '[KopiChat] ',
    `${preferredName} would like a phone call from you when you have a moment.`,
    ' KopiChat is their daily check-in service. This is not an emergency.',
  );
}

export function prepareCallbackMessage(req: ContactRequest, ctx: ContactRequestContext): ContactRequestPlan | null {
  const known = ctx.family?.sms && matchesKnownContact(ctx.family, req.who) ? ctx.family.sms : undefined;
  const spoken = req.confirmed ? req.number : undefined;
  const address = known ?? spoken;
  if (!address) return null;
  const registered = address === ctx.family?.sms;
  const body = formatCallbackRequestSms(ctx.preferredName);
  return {
    needsApproval: !registered,
    message: {
      idempotencyKey: buildCallbackDedupKey(ctx.callId, address),
      caseId: ctx.callId,
      kind: 'contact_request',
      urgency: 'watch',
      recipient: registered ? 'family' : 'contact',
      channel: 'sms',
      address,
      subject: `${ctx.preferredName} would like a phone call`,
      body,
      priority: 'normal',
    },
  };
}
