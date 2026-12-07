import { describe, expect, it } from 'vitest';
import {
  CLIP_MAX_MS,
  MAX_COMPARED_QUESTIONS,
  buildSpeechSideBySide,
  collectShiftedCallIds,
  extractScreenedAnswerClips,
  formatCheckInPrompt,
  pickLatestSpeechShift,
  type ComparableCall,
  type Detection,
  type HeardRepair,
  type PcmAudio,
  type Segment,
  type Turn,
} from '../src/index.js';

const RATE = 8000;

function channel(durationMs: number, speech: Segment[]): Int16Array {
  const out = new Int16Array((durationMs * RATE) / 1000);
  for (let i = 0; i < out.length; i++) out[i] = i % 2 ? 20 : -20;
  for (const s of speech) {
    for (let i = (s.startMs * RATE) / 1000; i < (s.endMs * RATE) / 1000 && i < out.length; i++) {
      out[i] = Math.round(8000 * Math.sin((2 * Math.PI * 300 * i) / RATE));
    }
  }
  return out;
}

/** Channel 0 is the senior caller, channel 1 is KopiChat. */
function audio(senior: Segment[], agent: Segment[], durationMs = 40_000): PcmAudio {
  return { sampleRate: RATE, channels: [channel(durationMs, senior), channel(durationMs, agent)] };
}

const turn = (speaker: Turn['speaker'], startMs: number, endMs: number, text = 'Often I suppose.'): Turn => ({
  speaker,
  text,
  startMs,
  endMs,
});

describe('extractScreenedAnswerClips', () => {
  const question: Segment[] = [{ startMs: 0, endMs: 2000 }];
  const transcript: Turn[] = [turn('agent', 0, 2000, 'How often do you feel left out?'), turn('resident', 5500, 8000)];
  const answer = [{ itemId: 'uls3.left_out', option: 2, turn: 1 }];

  it('aligns answers despite transcript lag, handles barge-ins and false starts, and attaches nearby repairs', () => {
    const clips = extractScreenedAnswerClips(audio([{ startMs: 2500, endMs: 4000 }], question), transcript, answer);
    expect(clips).toEqual([
      { itemId: 'uls3.left_out', answer: 'Often', startMs: 1000, endMs: 4000, quote: 'Often I suppose.', responseMs: 500 },
    ]);

    const bargeIn = extractScreenedAnswerClips(audio([{ startMs: 1600, endMs: 3500 }], question), transcript, answer)[0];
    expect(bargeIn).toMatchObject({ startMs: 600, endMs: 3500, responseMs: null });

    const falseStartAgent = [...question, { startMs: 5000, endMs: 5300 }];
    const late: Turn[] = [turn('agent', 0, 2000), turn('resident', 8000, 8000)];
    expect(extractScreenedAnswerClips(audio([{ startMs: 5100, endMs: 7000 }], falseStartAgent), late, answer)[0]).toMatchObject({
      startMs: 1000,
      responseMs: 3100,
    });

    const heard: HeardRepair[] = [
      { kind: 'false_start', quote: 'of- often', startMs: 7000 },
      { kind: 'repetition', quote: 'I I suppose', startMs: 3600 },
      { kind: 'correction', quote: 'Tuesday, no, Wednesday', startMs: 3000 },
    ];
    expect(extractScreenedAnswerClips(audio([{ startMs: 2500, endMs: 4000 }], question), transcript, answer, heard)[0]?.repairs).toEqual([
      { kind: 'false_start', quote: 'of- often' },
      { kind: 'repetition', quote: 'I I suppose' },
    ]);

    const capped = extractScreenedAnswerClips(audio([{ startMs: 2500, endMs: 30_000 }], question), transcript, answer)[0]!;
    expect(capped.endMs - 2500).toBe(CLIP_MAX_MS);
  });

  it('clips multiple questions separately and skips agent turns or mono audio', () => {
    const agent: Segment[] = [
      { startMs: 0, endMs: 2000 },
      { startMs: 6000, endMs: 8000 },
    ];
    const senior = [
      { startMs: 2500, endMs: 4000 },
      { startMs: 8500, endMs: 10_000 },
    ];
    const two: Turn[] = [
      turn('agent', 0, 2000),
      turn('resident', 5500, 8000, 'x'.repeat(300)),
      turn('agent', 9000, 10_000),
      turn('resident', 11_500, 13_000, 'Yes'),
    ];
    const clips = extractScreenedAnswerClips(audio(senior, agent), two, [
      { itemId: 'uls3.left_out', option: 2, turn: 1 },
      { itemId: 'aac.shopping', option: 0, turn: 3 },
    ]);
    expect(clips.map((c) => c.itemId)).toEqual(['uls3.left_out', 'aac.shopping']);
    expect(clips[0]!.quote).toHaveLength(200);
    expect(extractScreenedAnswerClips({ sampleRate: RATE, channels: [channel(5000, [])] }, transcript, answer)).toEqual([]);
  });
});

describe('buildSpeechSideBySide', () => {
  const contributors = [{ feature: 'responseLatencyMs' as const, adverseZ: 3, baselineMean: 900, recentMean: 6000 }];
  const change = { callId: 'now', contributors, recentCallIds: ['r1', 'r2', 'now'] };
  const clip = (itemId: string, answer = 'Often') => ({ itemId, answer, quote: `${itemId} said`, startMs: 1000, endMs: 4000 });
  const at = (day: number) => new Date(Date.parse('2026-09-01T02:00:00.000Z') + day * 86_400_000).toISOString();
  const baseline = { from: '2026-09-01T00:00:00.000Z', to: '2026-09-29T00:00:00.000Z' };
  const call = (id: string, day: number, clips: ReturnType<typeof clip>[], more: Partial<ComparableCall> = {}): ComparableCall => ({
    callId: id,
    at: at(day),
    hasRecording: true,
    expired: false,
    clips,
    ...more,
  });
  const recent = (clips: ReturnType<typeof clip>[], more: Partial<ComparableCall> = {}) => [
    call('r1', 38, []),
    call('r2', 39, []),
    call('now', 40, clips, more),
  ];

  it('pairs recent answers against baseline answers and respects comparison cap and gaps', () => {
    const cmp = buildSpeechSideBySide(
      change,
      [
        call('u1', 2, [clip('uls3.left_out')]),
        call('u2', 10, [clip('uls3.left_out', 'Hardly ever or never'), clip('aac.shopping')]),
        ...recent([clip('uls3.left_out', 'Often'), clip('aac.shopping', 'No'), clip('aac.banking', 'Yes')]),
      ],
      baseline,
    );
    expect(cmp.questions.map((q) => q.itemId)).toEqual(['uls3.left_out', 'aac.shopping']);
    expect(cmp.questions[0]).toMatchObject({ usual: { callId: 'u2' }, usualFromBaseline: true, recent: { callId: 'now' } });

    const ids = ['uls3.left_out', 'uls3.isolated', 'aac.shopping', 'aac.banking'];
    expect(buildSpeechSideBySide(change, [call('u', 3, ids.map((id) => clip(id))), ...recent(ids.map((id) => clip(id)))], baseline).questions).toHaveLength(
      MAX_COMPARED_QUESTIONS,
    );

    expect(buildSpeechSideBySide(change, [call('u', 3, [clip('aac.shopping')]), ...recent([clip('uls3.left_out')])], baseline).gap).toBe(
      'no_shared_question',
    );
    expect(formatCheckInPrompt('uls3.left_out')).toBe('How often do you feel left out?');
  });

  it('extracts latest I3 shift and shifted call IDs', () => {
    const d = (more: Partial<Detection>): Detection => ({
      residentId: 'r',
      rule: 'I3',
      urgency: 'watch',
      confidence: 0.6,
      summary: 's',
      evidence: [],
      detectedAt: '2026-10-01T00:00:00Z',
      ...more,
    });
    expect(pickLatestSpeechShift([d({ speechChange: { callId: 'c3', contributors: [] } })])).toEqual({ callId: 'c3', contributors: [] });
    expect(collectShiftedCallIds([d({ speechChange: { callId: 'c3', contributors: [], recentCallIds: ['c1', 'c2', 'c3'] } })])).toEqual(
      new Set(['c3', 'c1', 'c2']),
    );
  });
});
