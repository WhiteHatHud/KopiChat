import { DEFAULT_TIME_ZONE, getDateLocale } from './i18n';
import type { PainGuidance } from './types';

const TONE: Record<string, string> = {
  emergency: 'emergency',
  urgent: 'urgent',
  action: 'action',
  watch: 'watch',
};

export function triageBadgeTone(urgency: string): string {
  return TONE[urgency] ?? 'watch';
}

/** preferredName is how KopiChat greets the senior (it can be "Uncle" or "Auntie"), so full name is used here. */
export function formatSpeakerName(speaker: 'resident' | 'agent', residentName: string): string {
  if (speaker === 'agent') return 'KopiChat';
  return residentName.trim() || 'Senior';
}

export function formatSgDateTime(iso: string, timeZone = DEFAULT_TIME_ZONE): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(getDateLocale(), {
    timeZone,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
}

const CALL_STATUS: Record<string, string> = {
  scheduled: 'Scheduled',
  in_progress: 'In progress',
  completed: 'Talked',
  no_answer: 'No answer',
  failed: 'Could not connect',
};

export function formatCallStatus(status: string): string {
  return CALL_STATUS[status] ?? status;
}

const EVENT_TYPE: Record<string, string> = {
  claimed: 'Case taken on',
  urgency_changed: 'Urgency changed',
  rank_changed: 'Rank adjusted',
  status_changed: 'Status changed',
  closed: 'Closed',
  follow_up_approved: 'Follow-up question approved',
  follow_up_discarded: 'Follow-up question discarded',
  follow_up_answered: 'Follow-up answered',
  follow_up_unconfirmed: 'Follow-up not confirmed',
};

export function formatCaseEventLabel(type: string): string {
  return EVENT_TYPE[type] ?? type.replace(/_/g, ' ');
}

const FEATURE: [string, string, (v: number) => string][] = [
  ['lexicalDiversity', 'vocabulary', (v) => v.toFixed(2)],
  ['repairRate', 'self-corrections', (v) => v.toFixed(1)],
  ['responseLatencyMs', 'reply', (v) => `${(v / 1000).toFixed(1)} s`],
  ['topicCoherence', 'coherence', (v) => v.toFixed(2)],
];

export function formatSpeechMetricsLine(features: Record<string, number | null>): string {
  return FEATURE.map(([key, label, show]) => {
    const v = features[key];
    return `${label} ${v === null || v === undefined ? '—' : show(v)}`;
  }).join(' · ');
}

const CHANNEL: Record<string, string> = {
  sms: 'text message',
  email: 'email',
  push: 'app alert',
  voice: 'phone call',
};

const channelName = (c: string) => CHANNEL[c] ?? c;

export function formatAlertChannels(channels: string[]): string {
  return channels.map(channelName).join(', ');
}

export interface Delivery {
  status: string | null;
  errorCode?: string | null;
}

const DELIVERY: Record<string, string> = {
  queued: 'Sending',
  sending: 'Sending',
  sent: 'Sent',
  ringing: 'Ringing',
  delivered: 'Delivered',
  answered: 'Answered',
  undelivered: 'Not delivered',
  failed: 'Not delivered',
  no_answer: 'No answer',
  busy: 'Line busy',
  canceled: 'Canceled',
};

/** Twilio error codes AAC staff are likely to see for SMS alerts. */
const DELIVERY_ERROR: Record<string, string> = {
  '30003': 'phone unreachable',
  '30004': 'blocked',
  '30005': 'unknown number',
  '30006': 'landline or unreachable carrier',
  '30007': 'carrier blocked',
  '30008': 'carrier error',
};

/** Without a provider report (email, app alerts, or before the carrier answers) the honest label is "Sent". */
export function formatDeliveryStatus(d: Delivery | null | undefined): string {
  const label = (d?.status && DELIVERY[d.status]) || DELIVERY.sent!;
  if (!d?.errorCode) return label;
  const reason = DELIVERY_ERROR[d.errorCode];
  return `${label} (${reason ? `${reason}, ` : ''}code ${d.errorCode})`;
}

/** Next-of-kin view: plain words, no error codes, and only reports that tell them something. */
export function formatNokDeliveries(deliveries: ({ channel: string } & Delivery)[]): string {
  return deliveries
    .map((d) => {
      const name = channelName(d.channel);
      const label = d.status ? DELIVERY[d.status] : undefined;
      if (!label || label === DELIVERY.sent || label === DELIVERY.sending) return name;
      return `${name} (${label.toLowerCase()})`;
    })
    .filter((v, i, all) => all.indexOf(v) === i)
    .join(', ');
}

/** Each topic arrives as its own capitalised phrase, so commas would leave capitals mid-sentence. */
export function formatCallTopics(topics: string[]): string {
  return topics.join(' · ');
}

/** Formats Singapore +65 8-digit numbers as "+65 9123 4567" while leaving other formats readable. */
export function formatSgPhone(e164: string): string {
  const m = /^\+65(\d{4})(\d{4})$/.exec(e164);
  if (m) return `+65 ${m[1]} ${m[2]}`;
  return e164;
}

/** The API masks a demo organization's numbers; a masked number cannot be dialled. */
export function isRedactedPhone(phone: string): boolean {
  return phone.includes('•');
}

export function formatDurationSec(sec: number | null): string {
  return sec === null ? '' : formatElapsedMs(sec * 1000);
}

/** Media fragment so the player starts at the quoted words. */
export function withAudioTimestamp(url: string, startMs: number | undefined): string {
  return startMs === undefined ? url : `${url}#t=${Math.floor(startMs / 1000)}`;
}

/** Numbered functional-check items as prose, because "item 23, 24" reads as a single item. */
export function formatItemNumbers(ns: number[]): string {
  if (ns.length === 1) return `item ${ns[0]}`;
  return `items ${ns.slice(0, -1).join(', ')} and ${ns.at(-1)}`;
}

export interface Instrument {
  score: number;
  answered: number;
  of: number;
  askable?: number;
  cutoff?: number;
  positive: boolean | null;
}

/**
 * Three different things a part-answered instrument can mean, kept apart because they ask different
 * things of the reader. An instrument short of items by telephone will never be readable; one short
 * of answers will be readable once the check-in rotation completes.
 */
export function formatInstrumentSummary(i: Instrument): string {
  const cutoff = i.cutoff === undefined ? 'its cutoff' : `its cutoff of ${i.cutoff}`;
  if (i.positive !== null) return `${i.score}, ${i.positive ? 'at or above' : 'below'} ${cutoff}`;
  if (i.askable !== undefined && i.askable < i.of) {
    return `only ${i.askable} of its ${i.of} items can be asked by telephone, so KopiChat never reports a result for it. ${i.answered} answered, scoring ${i.score}`;
  }
  return `answered ${i.answered} of ${i.of}, so it cannot be read yet`;
}

export function formatElapsedMs(ms: number | undefined): string {
  if (ms === undefined) return '';
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const PAIN_AREA_LABELS: Record<string, string> = {
  knee: 'Knee',
  back: 'Back',
  shoulder: 'Shoulder',
  neck: 'Neck',
  joint: 'Joints',
  leg: 'Leg',
  hip: 'Hip',
  foot: 'Foot / ankle',
  arm: 'Arm / wrist',
  general_body: 'General body aches',
};

export function formatPainAreaLabel(area: string | null | undefined): string {
  if (!area) return 'Body aches';
  return PAIN_AREA_LABELS[area] ?? area.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

const PAIN_GUIDANCE_TEXT: Record<PainGuidance, string> = {
  gentle_exercises: 'Suggest gentle senior-friendly stretching or light exercises',
  connect_doctor: 'Recommend connecting with a GP, polyclinic, or community nurse',
};

export function formatPainGuidanceLabel(guidance: PainGuidance | null | undefined, serverLabel?: string | null): string {
  if (serverLabel) return serverLabel;
  if (!guidance) return '';
  return PAIN_GUIDANCE_TEXT[guidance] ?? '';
}
