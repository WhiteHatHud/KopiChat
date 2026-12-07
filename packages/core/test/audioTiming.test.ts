import { describe, expect, it } from 'vitest';
import {
  analyzeStereoVoiceTiming,
  coalesceAudioSpans,
  computeFrameDbfs,
  computeTurnReplyGaps,
  decodePcmWav,
  detectActiveSpeechSpans,
  encodeMonoWav,
  inspectWavHeader,
  sliceWavByteRange,
  wrapPcmAsWav,
  type Segment,
} from '../src/audioTiming.js';

const RATE = 8000;

function line(durationMs: number, speech: Segment[], amplitude = 8000): Int16Array {
  const out = new Int16Array((durationMs * RATE) / 1000);
  for (let i = 0; i < out.length; i++) out[i] = i % 2 ? 20 : -20;
  for (const s of speech) {
    for (let i = (s.startMs * RATE) / 1000; i < (s.endMs * RATE) / 1000 && i < out.length; i++) {
      out[i] = Math.round(amplitude * Math.sin((2 * Math.PI * 300 * i) / RATE));
    }
  }
  return out;
}

function stereoWav(left: Int16Array, right: Int16Array): Buffer {
  const data = Buffer.alloc(left.length * 4);
  for (let i = 0; i < left.length; i++) {
    data.writeInt16LE(left[i]!, i * 4);
    data.writeInt16LE(right[i] ?? 0, i * 4 + 2);
  }
  const header = encodeMonoWav(new Int16Array(0), RATE);
  header.writeUInt32LE(36 + data.length, 4);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('WAV decoding and slicing', () => {
  it('round-trips mono/stereo WAV and slices byte ranges cleanly', () => {
    const samples = Int16Array.from([0, 1000, -1000, 32767, -32768]);
    expect(decodePcmWav(encodeMonoWav(samples, RATE))).toEqual({ sampleRate: RATE, channels: [samples] });

    const left = Int16Array.from({ length: 8000 }, (_, i) => i % 1000);
    const right = Int16Array.from({ length: 8000 }, (_, i) => -(i % 1000));
    const wav = stereoWav(left, right);
    const layout = inspectWavHeader(wav)!;
    expect(layout).toEqual({ channels: 2, sampleRate: RATE, dataOffset: 44, dataBytes: 32_000 });
    const { start, end } = sliceWavByteRange(layout, 250, 500);
    const part = decodePcmWav(wrapPcmAsWav(layout, wav.subarray(start, end)));
    expect([...part.channels[0]!]).toEqual([...left.subarray(2000, 4000)]);
    expect(inspectWavHeader(wav.subarray(0, 30))).toBeNull();
    expect(() => decodePcmWav(Buffer.from('nope'))).toThrow('Not a WAV');
  });
});

describe('VAD and stereo response timing', () => {
  it('detects active speech, merges spans, and computes median response latency', () => {
    const samples = line(5000, [{ startMs: 1000, endMs: 2000 }, { startMs: 3000, endMs: 3060 }]);
    expect(detectActiveSpeechSpans(samples, RATE)).toEqual([{ startMs: 1000, endMs: 2000 }]);
    expect(computeFrameDbfs(new Int16Array(160), RATE)).toEqual([-120]);
    expect(coalesceAudioSpans([{ startMs: 0, endMs: 100 }, { startMs: 150, endMs: 200 }, { startMs: 900, endMs: 1000 }], 100)).toEqual([
      { startMs: 0, endMs: 200 },
      { startMs: 900, endMs: 1000 },
    ]);

    const agent = [{ startMs: 0, endMs: 2000 }, { startMs: 5000, endMs: 7000 }];
    expect(computeTurnReplyGaps([{ startMs: 3500, endMs: 4500 }, { startMs: 8000, endMs: 9000 }], agent).map((g) => g.gapMs)).toEqual([1500, 1000]);

    const senior = line(16000, [{ startMs: 3000, endMs: 5000 }, { startMs: 9000, endMs: 11000 }, { startMs: 13600, endMs: 15000 }]);
    const bot = line(16000, [{ startMs: 0, endMs: 2000 }, { startMs: 6000, endMs: 7000 }, { startMs: 12000, endMs: 13000 }]);
    const t = analyzeStereoVoiceTiming(decodePcmWav(stereoWav(senior, bot)));
    expect(t.gaps.map((g) => g.gapMs)).toEqual([1000, 2000, 600]);
    expect(t.responseLatencyMs).toBe(1000);

    expect(() => analyzeStereoVoiceTiming({ sampleRate: RATE, channels: [new Int16Array(10)] })).toThrow('senior and KopiChat audio channels');
  });
});
