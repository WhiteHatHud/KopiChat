import { signTwilioWebhook } from '@kopichat/cloud';
import { timingSafeEqual } from 'node:crypto';

/**
 * Twilio Media Streams handshake signature (ADR 0009, docs/verification/twilio-ws-signature-plan.md).
 *
 * The signature covers only the URL (`<Stream url>` takes no query and the per-call values arrive
 * later in `start`), so it is the same for every call: a gate on who may open a socket, not a
 * per-call credential. The stream token, attempt, status, cap and consent checks stay in admission.
 *
 * Nothing here logs. Diagnostics are labels only, never a signature, token, URL or host.
 */

export const STREAM_PATH = '/twilio/stream';

/** {wss, https} x {no slash, trailing slash} x {no port, explicit :443}. */
export const STREAM_FORM_LABELS = [
  'wss',
  'wss_slash',
  'https',
  'https_slash',
  'wss_443',
  'wss_slash_443',
  'https_443',
  'https_slash_443',
] as const;
export type StreamFormLabel = (typeof STREAM_FORM_LABELS)[number];

export type StreamSignatureMode = 'off' | 'report' | 'enforce';

export interface StreamSignatureConfig {
  mode: StreamSignatureMode;
  /** The exact URL telephony renders in `<Stream url>`; absent when the mode is `off`. */
  url?: string;
  tokens: { primary?: string; next?: string };
  /** The forms that count as a match. */
  forms: readonly StreamFormLabel[];
}

const MODES: readonly StreamSignatureMode[] = ['off', 'report', 'enforce'];
const LABELS: ReadonlySet<string> = new Set(STREAM_FORM_LABELS);

function parseUrl(raw: string): string {
  // Trailing slashes are stripped exactly as telephony does for VOICE_STREAM_URL.
  const value = raw.trim().replace(/\/+$/, '');
  const fail = () => new Error(`PUBLIC_STREAM_URL must be wss://<host>${STREAM_PATH} with no port, userinfo, query or fragment`);
  // The strict pattern also refuses an explicit port, userinfo, an empty query and a fragment.
  if (!/^wss:\/\/[A-Za-z0-9.-]+\/twilio\/stream$/.test(value)) throw fail();
  try {
    new URL(value);
  } catch {
    throw fail();
  }
  return value;
}

function parseForms(raw: string): StreamFormLabel[] {
  // gcloud treats a comma as an item separator, so a comma here is a deploy mistake, not a typo in a label.
  if (raw.includes(',')) throw new Error('STREAM_SIGNATURE_FORMS must separate labels with +, not a comma');
  const parts = raw.split('+').map((s) => s.trim());
  if (parts.some((p) => !p)) throw new Error('STREAM_SIGNATURE_FORMS must be non-empty labels separated by +');
  for (const p of parts) {
    if (!LABELS.has(p)) throw new Error('STREAM_SIGNATURE_FORMS has an unknown label');
  }
  return parts as StreamFormLabel[];
}

/** Startup rules of plan section 3.1. Throws so a bad revision never receives traffic. */
export function readStreamSignatureConfig(env: NodeJS.ProcessEnv): StreamSignatureConfig {
  const rawMode = env.STREAM_SIGNATURE_MODE?.trim() || 'off';
  if (!MODES.includes(rawMode as StreamSignatureMode)) throw new Error('STREAM_SIGNATURE_MODE must be off, report or enforce');
  const mode = rawMode as StreamSignatureMode;
  // On Cloud Run an unsigned upgrade would be reachable by anyone, so only enforce may start.
  if (env.K_SERVICE?.trim() && mode !== 'enforce') {
    throw new Error('STREAM_SIGNATURE_MODE must be enforce on Cloud Run');
  }
  if (mode === 'off') return { mode, tokens: {}, forms: [] };

  const primary = env.TWILIO_AUTH_TOKEN?.trim();
  if (!primary) throw new Error('TWILIO_AUTH_TOKEN is not set');
  const rawUrl = env.PUBLIC_STREAM_URL?.trim();
  if (!rawUrl) throw new Error('PUBLIC_STREAM_URL is not set');
  const url = parseUrl(rawUrl);
  const rawForms = env.STREAM_SIGNATURE_FORMS;
  let forms: StreamFormLabel[];
  if (rawForms === undefined) {
    if (mode === 'enforce') throw new Error('STREAM_SIGNATURE_FORMS is required when STREAM_SIGNATURE_MODE=enforce');
    forms = [...STREAM_FORM_LABELS];
  } else {
    forms = parseForms(rawForms);
  }
  const next = env.TWILIO_AUTH_TOKEN_NEXT?.trim();
  return { mode, url, tokens: { primary, ...(next ? { next } : {}) }, forms };
}

/** The strings Twilio might have signed, keyed by label. */
export function streamSignatureForms(url: string): Record<StreamFormLabel, string> {
  const m = /^wss:\/\/([^/]+)(\/.*)$/.exec(url);
  if (!m) throw new Error('not a stream URL');
  const [, host, path] = m as unknown as [string, string, string];
  const form = (scheme: string, port: string, slash: string) => `${scheme}://${host}${port}${path}${slash}`;
  return {
    wss: form('wss', '', ''),
    wss_slash: form('wss', '', '/'),
    https: form('https', '', ''),
    https_slash: form('https', '', '/'),
    wss_443: form('wss', ':443', ''),
    wss_slash_443: form('wss', ':443', '/'),
    https_443: form('https', ':443', ''),
    https_slash_443: form('https', ':443', '/'),
  };
}

export type StreamVerdictReason = 'match' | 'bad_target' | 'missing' | 'malformed' | 'settings_header' | 'mismatch' | 'error';

export interface StreamVerdict {
  ok: boolean;
  reason: StreamVerdictReason;
  /** The listed form that matched. */
  label?: StreamFormLabel;
  tokenSlot?: 'primary' | 'next';
  /** Labels (listed or not) a signature in the request matched, set only on a refusal. */
  diagnostic: StreamFormLabel[];
}

export interface StreamHandshake {
  /** The raw request target, `req.raw.url`, with any query. */
  target: string;
  /** `req.raw.rawHeaders`: name, value, name, value. A repeated header line shows up twice. */
  rawHeaders: readonly string[];
}

/** base64 of a 20-byte SHA-1 digest. */
const SIGNATURE_SHAPE = /^[A-Za-z0-9+/]{27}=$/;

function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === name) out.push(rawHeaders[i + 1]!);
  }
  return out;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Pure verdict for one handshake. Every form and both tokens are evaluated with no early exit, so
 * timing does not reveal which matched. `Host` and `X-Forwarded-*` are never inputs: the signed
 * string comes from the configured URL only.
 */
export function verifyStreamHandshake(config: StreamSignatureConfig, input: StreamHandshake): StreamVerdict {
  const refuse = (reason: StreamVerdictReason, diagnostic: StreamFormLabel[] = []): StreamVerdict => ({ ok: false, reason, diagnostic });
  if (!config.url) return refuse('error');

  const lines = headerValues(input.rawHeaders, 'x-twilio-signature');
  const settings = headerValues(input.rawHeaders, 'x-twilio-webhooks-signature-settings').length > 0;
  const signature = lines.length === 1 ? lines[0]! : '';
  const wellFormed = lines.length === 1 && SIGNATURE_SHAPE.test(signature);

  // Evaluate everything, then decide.
  const slots: ['primary' | 'next', string | undefined][] = [
    ['primary', config.tokens.primary],
    ['next', config.tokens.next],
  ];
  const signed = streamSignatureForms(config.url);
  const matched: { label: StreamFormLabel; slot: 'primary' | 'next' }[] = [];
  if (wellFormed) {
    for (const [slot, token] of slots) {
      if (!token) continue;
      for (const label of STREAM_FORM_LABELS) {
        if (same(signTwilioWebhook(token, signed[label], {}), signature)) matched.push({ label, slot });
      }
    }
  }
  const matchedLabels = [...new Set(matched.map((m) => m.label))];

  if (input.target !== STREAM_PATH) return refuse('bad_target', matchedLabels);
  if (lines.length === 0) return refuse('missing');
  if (!wellFormed) return refuse('malformed');
  if (settings) return refuse('settings_header', matchedLabels);
  if (!config.tokens.primary && !config.tokens.next) return refuse('error');

  const listed = matched.find((m) => config.forms.includes(m.label));
  if (!listed) return refuse('mismatch', matchedLabels);
  return { ok: true, reason: 'match', label: listed.label, tokenSlot: listed.slot, diagnostic: [] };
}
