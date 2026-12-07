import { BASELINE_WINDOW_DAYS, SPEECH_HISTORY_LIMIT } from '@kopichat/core';
import type { CallRecord, Resident } from './model.js';
import type { Store } from './types.js';

/**
 * Loads calls used for I3 speech baseline evaluation: the most recent calls plus the senior's
 * initial 28-day baseline window so long-enrolled seniors never lose their personal baseline.
 */
export async function fetchSeniorSpeechHistory(
  store: Store,
  resident: Pick<Resident, 'id' | 'serviceStartedAt'>,
): Promise<CallRecord[]> {
  const latest = await store.listCalls(resident.id, { limit: SPEECH_HISTORY_LIMIT });
  const start = Date.parse(resident.serviceStartedAt);
  if (latest.length < SPEECH_HISTORY_LIMIT || !Number.isFinite(start)) return latest;
  const until = new Date(start + BASELINE_WINDOW_DAYS * 86_400_000).toISOString();
  if (latest.at(-1)!.startedAt < until) return latest;
  const baseline = await store.listCalls(resident.id, { since: resident.serviceStartedAt, until });
  const seen = new Set(latest.map((c) => c.id));
  return [...latest, ...baseline.filter((c) => !seen.has(c.id))];
}
