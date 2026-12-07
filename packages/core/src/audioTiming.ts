/**
 * Stereo call audio timing analysis: detects active speech segments on senior (ch 0)
 * and KopiChat (ch 1) channels to measure reply latency without ASR transcript lag.
 */

export interface PcmAudio {
  sampleRate: number;
  channels: Int16Array[];
}

export interface Segment {
  startMs: number;
  endMs: number;
}

/** Decodes a 16-bit PCM WAV buffer into per-channel Int16Array streams. */
export function decodePcmWav(buf: Buffer): PcmAudio {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let offset = 12;
  let fmt: { channels: number; sampleRate: number; bits: number; format: number } | undefined;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data before format');
      if (fmt.format !== 1 || fmt.bits !== 16) throw new Error('Only 16-bit PCM WAV is supported');
      const end = Math.min(buf.length, body + size);
      const frames = Math.floor((end - body) / (2 * fmt.channels));
      const channels = Array.from({ length: fmt.channels }, () => new Int16Array(frames));
      for (let f = 0; f < frames; f++) {
        for (let c = 0; c < fmt.channels; c++) channels[c]![f] = buf.readInt16LE(body + (f * fmt.channels + c) * 2);
      }
      return { sampleRate: fmt.sampleRate, channels };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV has no data');
}

export interface WavLayout {
  channels: number;
  sampleRate: number;
  dataOffset: number;
  dataBytes: number;
}

/** Reads format metadata and data chunk offset from the leading bytes of a 16-bit PCM WAV. */
export function inspectWavHeader(head: Buffer): WavLayout | null {
  if (head.length < 12) return null;
  if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Not a WAV file');
  }
  let offset = 12;
  let fmt: { channels: number; sampleRate: number } | undefined;
  while (offset + 8 <= head.length) {
    const id = head.toString('ascii', offset, offset + 4);
    const size = head.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      if (body + 16 > head.length) return null;
      if (head.readUInt16LE(body) !== 1 || head.readUInt16LE(body + 14) !== 16) {
        throw new Error('Only 16-bit PCM WAV is supported');
      }
      fmt = { channels: head.readUInt16LE(body + 2), sampleRate: head.readUInt32LE(body + 4) };
    } else if (id === 'data') {
      if (!fmt) throw new Error('WAV data before format');
      return { ...fmt, dataOffset: body, dataBytes: size };
    }
    offset = body + size + (size % 2);
  }
  return null;
}

/** Computes the clamped byte offsets for `[startMs, endMs]` inside a PCM WAV stream. */
export function sliceWavByteRange(layout: WavLayout, startMs: number, endMs: number): { start: number; end: number } {
  const frameBytes = 2 * layout.channels;
  const frames = Math.floor(layout.dataBytes / frameBytes);
  const frameAt = (ms: number) => Math.min(frames, Math.max(0, Math.round((ms / 1000) * layout.sampleRate)));
  return {
    start: layout.dataOffset + frameAt(startMs) * frameBytes,
    end: layout.dataOffset + frameAt(endMs) * frameBytes,
  };
}

/** Prepends a valid 44-byte PCM WAV header to raw interleaved sample bytes. */
export function wrapPcmAsWav(layout: WavLayout, samples: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(layout.channels, 22);
  header.writeUInt32LE(layout.sampleRate, 24);
  header.writeUInt32LE(layout.sampleRate * 2 * layout.channels, 28);
  header.writeUInt16LE(2 * layout.channels, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

export function encodeMonoWav(samples: Int16Array, sampleRate: number): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(samples[i]!, i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

export const FRAME_MS = 20;

/** RMS loudness in dBFS per 20 ms frame. */
export function computeFrameDbfs(samples: Int16Array, sampleRate: number, frameMs = FRAME_MS): number[] {
  const size = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const out: number[] = [];
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0;
    for (let j = i; j < i + size; j++) sum += samples[j]! * samples[j]!;
    const rms = Math.sqrt(sum / size) / 32768;
    out.push(rms > 0 ? 20 * Math.log10(rms) : -120);
  }
  return out;
}

function nthPercentile(values: number[], p: number): number {
  if (!values.length) return -120;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

export interface VadOptions {
  marginDb?: number;
  floorDb?: number;
  bridgeMs?: number;
  minSpeechMs?: number;
}

/** Adaptive energy-based VAD calibrated to the telephone line's background noise floor. */
export function detectActiveSpeechSpans(samples: Int16Array, sampleRate: number, opts: VadOptions = {}): Segment[] {
  const { marginDb = 15, floorDb = -50, bridgeMs = 300, minSpeechMs = 120 } = opts;
  const levels = computeFrameDbfs(samples, sampleRate);
  const threshold = Math.max(floorDb, nthPercentile(levels, 10) + marginDb);
  const raw: Segment[] = [];
  let start = -1;
  levels.forEach((db, i) => {
    if (db >= threshold && start < 0) start = i;
    if (db < threshold && start >= 0) {
      raw.push({ startMs: start * FRAME_MS, endMs: i * FRAME_MS });
      start = -1;
    }
  });
  if (start >= 0) raw.push({ startMs: start * FRAME_MS, endMs: levels.length * FRAME_MS });
  return coalesceAudioSpans(raw, bridgeMs).filter((s) => s.endMs - s.startMs >= minSpeechMs);
}

export function coalesceAudioSpans(segments: Segment[], gapMs: number): Segment[] {
  const out: Segment[] = [];
  for (const s of segments) {
    const last = out[out.length - 1];
    if (last && s.startMs - last.endMs < gapMs) last.endMs = Math.max(last.endMs, s.endMs);
    else out.push({ ...s });
  }
  return out;
}

/** KopiChat speech is grouped as one continuous turn unless silent for at least this duration. */
export const AGENT_TURN_GAP_MS = 800;
/** Guard window suppressing acoustic echo of KopiChat bleeding back into the caller channel. */
export const ECHO_GUARD_MS = 150;
const MAX_RESPONSE_MS = 20_000;

export interface ResponseGap {
  agentEndMs: number;
  residentStartMs: number;
  gapMs: number;
}

/** Computes response delays from the end of each KopiChat prompt to the start of the senior's reply. */
export function computeTurnReplyGaps(resident: Segment[], agent: Segment[]): ResponseGap[] {
  const turns = coalesceAudioSpans(agent, AGENT_TURN_GAP_MS);
  const gaps: ResponseGap[] = [];
  turns.forEach((t, i) => {
    const next = turns[i + 1]?.startMs ?? Number.POSITIVE_INFINITY;
    const overlapping = resident.some((r) => r.startMs < t.endMs && r.endMs > t.endMs);
    if (overlapping) return;
    const answer = resident.find((r) => r.startMs >= t.endMs + ECHO_GUARD_MS && r.startMs < next);
    if (!answer) return;
    const gapMs = answer.startMs - t.endMs;
    if (gapMs <= MAX_RESPONSE_MS) gaps.push({ agentEndMs: t.endMs, residentStartMs: answer.startMs, gapMs });
  });
  return gaps;
}

export interface VoiceTiming {
  responseLatencyMs: number | null;
  gaps: ResponseGap[];
  residentSpeechMs: number;
  agentSpeechMs: number;
}

/** Analyzes stereo call audio: channel 0 = senior caller, channel 1 = KopiChat voice. */
export function analyzeStereoVoiceTiming(audio: PcmAudio): VoiceTiming {
  const [seniorPcm, agentPcm] = audio.channels;
  if (!seniorPcm || !agentPcm) throw new Error('Recording must contain both senior and KopiChat audio channels');
  const senior = detectActiveSpeechSpans(seniorPcm, audio.sampleRate);
  const agent = detectActiveSpeechSpans(agentPcm, audio.sampleRate);
  const gaps = computeTurnReplyGaps(senior, agent);
  const sorted = gaps.map((g) => g.gapMs).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length === 0 ? null : sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const total = (s: Segment[]) => s.reduce((a, x) => a + x.endMs - x.startMs, 0);
  return { responseLatencyMs: median, gaps, residentSpeechMs: total(senior), agentSpeechMs: total(agent) };
}
