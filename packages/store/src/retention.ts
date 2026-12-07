import { computeMediaExpiry, computeMediaPurgeCutoff, type CallMediaRetention } from '@kopichat/core';
import type { CallMediaCursor, CallRecord } from './model.js';

export function compareScanCursor(a: CallMediaCursor, b: CallMediaCursor): number {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

export function checkCallMediaExpiry(
  call: CallRecord,
  policy: CallMediaRetention | undefined,
  now: Date,
): { expired: boolean; expiresAt: string | null } {
  if (call.mediaExpiredAt) return { expired: true, expiresAt: call.mediaExpiredAt };
  if (!policy) return { expired: false, expiresAt: null };
  const expiresAt = computeMediaExpiry(call.startedAt, policy);
  const expired = expiresAt === null || Date.parse(call.startedAt) <= Date.parse(computeMediaPurgeCutoff(policy, now));
  return { expired, expiresAt: expired && expiresAt && expiresAt > now.toISOString() ? null : expiresAt };
}

/** Retains derived care summaries while purging verbatim recordings and transcript quotes under PDPA retention. */
export function purgeExpiredTranscriptText(call: CallRecord): CallRecord {
  const { transcript: _transcript, analysisLease: _lease, speech, emergency, ...rest } = call;
  const next: CallRecord = { ...rest, analysisPending: false };
  if (speech) {
    const { examples: _examples, ...features } = speech;
    next.speech = features;
  }
  if (emergency) {
    const { quote: _quote, ...alert } = emergency;
    next.emergency = alert;
  }
  if (next.analysis?.clips) {
    const { clips: _clips, ...analysis } = next.analysis;
    next.analysis = analysis;
  }
  return next;
}
