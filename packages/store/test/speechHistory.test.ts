import { SPEECH_HISTORY_LIMIT } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/memory.js';
import type { CallRecord } from '../src/model.js';
import { fetchSeniorSpeechHistory } from '../src/speechHistory.js';

const START = '2026-01-01T00:00:00.000Z';

async function withDailyCalls(days: number) {
  const store = new MemoryStore();
  for (let d = 0; d < days; d++) {
    const startedAt = new Date(Date.parse(START) + d * 86_400_000 + 3_600_000).toISOString();
    await store.createCallIfAbsent({
      id: `call-${d}`,
      residentId: 'r1',
      source: 'live',
      status: 'completed',
      channel: 'pstn',
      startedAt,
      analysisPending: false,
      createdAt: startedAt,
    } satisfies CallRecord);
  }
  return store;
}

describe('fetchSeniorSpeechHistory', () => {
  it('is the latest calls while the first weeks of service are among them', async () => {
    const store = await withDailyCalls(60);
    const calls = await fetchSeniorSpeechHistory(store, { id: 'r1', serviceStartedAt: START });
    expect(calls).toHaveLength(60);
    expect(calls[0]!.id).toBe('call-59');
  });

  it('keeps the baseline weeks once a senior has more calls than the limit', async () => {
    const store = await withDailyCalls(SPEECH_HISTORY_LIMIT + 40);
    const calls = await fetchSeniorSpeechHistory(store, { id: 'r1', serviceStartedAt: START });
    const ids = calls.map((c) => c.id);
    expect(ids.slice(0, SPEECH_HISTORY_LIMIT)).toEqual(
      Array.from({ length: SPEECH_HISTORY_LIMIT }, (_, i) => `call-${SPEECH_HISTORY_LIMIT + 39 - i}`),
    );
    expect(ids.slice(SPEECH_HISTORY_LIMIT)).toEqual(Array.from({ length: 28 }, (_, i) => `call-${27 - i}`));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
