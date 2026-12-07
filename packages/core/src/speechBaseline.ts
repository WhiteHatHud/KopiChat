import type { Trend } from './domain.js';
import type { TriageLevel } from './triageLevel.js';

export interface Turn {
  speaker: 'resident' | 'agent';
  text: string;
  startMs: number;
  endMs: number;
}

export const SPEECH_METRICS = ['lexicalDiversity', 'repairRate', 'responseLatencyMs', 'topicCoherence'] as const;
export type SpeechFeature = (typeof SPEECH_METRICS)[number];

/** +1: higher value indicates decline; -1: lower value indicates decline. */
const ADVERSE_DIRECTION: Record<SpeechFeature, 1 | -1> = {
  lexicalDiversity: -1,
  repairRate: 1,
  responseLatencyMs: 1,
  topicCoherence: -1,
};

/** Floor on standard deviation so ultra-steady baselines do not inflate z-scores. */
const MIN_STD: Record<SpeechFeature, number> = {
  lexicalDiversity: 0.02,
  repairRate: 0.5,
  responseLatencyMs: 150,
  topicCoherence: 0.05,
};

export type SpeechFeatures = Record<SpeechFeature, number | null>;

export type ExclusionReason = 'too_little_speech' | 'poor_audio' | 'background_noise' | 'temporary_condition';

export type SpeechExampleKind = 'filler' | 'repetition' | 'false_start' | 'correction' | 'slow_response';

export interface SpeechExample {
  kind: SpeechExampleKind;
  quote: string;
  startMs?: number;
}

export type RepairKind = Exclude<SpeechExampleKind, 'slow_response'>;

export interface HeardRepair {
  kind: RepairKind;
  quote: string;
  startMs: number;
}

export interface VoiceMeasures {
  responseLatencyMs: number | null;
  repairRate: number | null;
  examples: SpeechExample[];
  repairs?: HeardRepair[];
}

export type TimingSource = VoiceMeasures | 'transcript' | 'unavailable';

export interface CallSpeechSample {
  callId: string;
  at: string;
  features: SpeechFeatures;
  usable: boolean;
  exclusionReasons: ExclusionReason[];
  measuredFrom?: 'audio' | 'transcript' | 'text_only';
  examples?: SpeechExample[];
}

export interface QualitySignals {
  audioQuality?: number;
  noisy?: boolean;
  temporaryCondition?: boolean;
}

export const MIN_SENIOR_WORDS = 60;
const MATTR_WINDOW = 50;

/** English and Singaporean/Singlish hesitation and self-repair markers. */
const HESITATION_MARKERS =
  /\b(i mean|sorry,? i mean|what i meant|let me start again|no wait|wait lah|how to say|uh|um|er|erm)\b/g;

/** Tokenises English/Singlish speech for MATTR and hesitation counting. */
export function splitSpeechWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .split(/[^a-z0-9']+/)
    .filter((t) => t.length > 0 && t !== "'");
}

/** Moving-average type-token ratio (MATTR); invariant to conversation length. */
export function movingLexicalRatio(tokens: string[], window = MATTR_WINDOW): number | null {
  if (tokens.length === 0) return null;
  if (tokens.length <= window) return new Set(tokens).size / tokens.length;
  const counts = new Map<string, number>();
  for (let i = 0; i < window; i++) counts.set(tokens[i]!, (counts.get(tokens[i]!) ?? 0) + 1);
  let sum = counts.size / window;
  for (let i = window; i < tokens.length; i++) {
    const out = tokens[i - window]!;
    const c = counts.get(out)! - 1;
    if (c === 0) counts.delete(out);
    else counts.set(out, c);
    counts.set(tokens[i]!, (counts.get(tokens[i]!) ?? 0) + 1);
    sum += counts.size / window;
  }
  return sum / (tokens.length - window + 1);
}

/** Self-repairs, fillers, and immediate word repetitions per 100 spoken words. */
export function hesitationPerHundredWords(text: string): number | null {
  const tokens = splitSpeechWords(text);
  if (tokens.length === 0) return null;
  const markers = text.toLowerCase().match(HESITATION_MARKERS)?.length ?? 0;
  let repeats = 0;
  for (let i = 1; i < tokens.length; i++) if (tokens[i] === tokens[i - 1]) repeats++;
  const cutoffs = text.match(/\b\w+-\s/g)?.length ?? 0;
  return ((markers + repeats + cutoffs) / tokens.length) * 100;
}

/** Median gap between the end of an agent turn and the start of the senior's reply. */
export function medianReplyGapMs(turns: Turn[]): number | null {
  const gaps: number[] = [];
  for (let i = 1; i < turns.length; i++) {
    const prev = turns[i - 1]!;
    const cur = turns[i]!;
    if (prev.speaker === 'agent' && cur.speaker === 'resident') {
      const gap = cur.startMs - prev.endMs;
      if (gap >= 0 && gap < 20_000) gaps.push(gap);
    }
  }
  return midpointValue(gaps);
}

export function midpointValue(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Extracts per-call speech metrics and quality exclusions for I3 tracking.
 */
export function buildCallSpeechMetrics(
  callId: string,
  at: string,
  turns: Turn[],
  topicCoherence: number | null,
  quality: QualitySignals = {},
  timing: TimingSource = 'transcript',
): CallSpeechSample {
  const seniorText = turns.filter((t) => t.speaker === 'resident').map((t) => t.text).join(' ');
  const tokens = splitSpeechWords(seniorText);
  const voice = typeof timing === 'object' ? timing : null;
  const exclusionReasons: ExclusionReason[] = [];
  if (tokens.length < MIN_SENIOR_WORDS) exclusionReasons.push('too_little_speech');
  if (quality.audioQuality !== undefined && quality.audioQuality < 0.6) exclusionReasons.push('poor_audio');
  if (quality.noisy) exclusionReasons.push('background_noise');
  if (quality.temporaryCondition) exclusionReasons.push('temporary_condition');
  return {
    callId,
    at,
    features: {
      lexicalDiversity: movingLexicalRatio(tokens),
      repairRate: voice ? voice.repairRate : timing === 'transcript' ? hesitationPerHundredWords(seniorText) : null,
      responseLatencyMs: voice ? voice.responseLatencyMs : timing === 'transcript' ? medianReplyGapMs(turns) : null,
      topicCoherence,
    },
    usable: exclusionReasons.length === 0,
    exclusionReasons,
    measuredFrom: voice ? 'audio' : timing === 'transcript' ? 'transcript' : 'text_only',
    ...(voice && voice.examples.length ? { examples: voice.examples } : {}),
  };
}

export interface FeatureStats {
  mean: number;
  std: number;
  n: number;
}

export type TimingFeature = 'repairRate' | 'responseLatencyMs';
export type MeasurementMethod = 'audio' | 'transcript';

function isTimingMetric(f: SpeechFeature): f is TimingFeature {
  return f === 'repairRate' || f === 'responseLatencyMs';
}

function sampleMethod(s: CallSpeechSample): MeasurementMethod {
  return s.measuredFrom === 'audio' ? 'audio' : 'transcript';
}

export interface SpeechBaseline {
  from: string;
  to: string;
  callCount: number;
  stats: Partial<Record<Exclude<SpeechFeature, TimingFeature>, FeatureStats>>;
  timing: Partial<Record<MeasurementMethod, Partial<Record<TimingFeature, FeatureStats>>>>;
}

export const BASELINE_WINDOW_DAYS = 28;
export const SPEECH_HISTORY_LIMIT = 120;
export const MIN_BASELINE_SAMPLES = 8;

function summarizeMetric(values: (number | null)[]): FeatureStats | undefined {
  const xs = values.filter((v): v is number => v !== null);
  if (xs.length < MIN_BASELINE_SAMPLES) return undefined;
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const variance = xs.reduce((a, v) => a + (v - mean) ** 2, 0) / (xs.length - 1);
  return { mean, std: Math.sqrt(variance), n: xs.length };
}

/** Builds a senior's personal 28-day baseline from their own initial usable calls. */
export function computePersonalBaseline(samples: CallSpeechSample[], serviceStart: string): SpeechBaseline | null {
  const start = Date.parse(serviceStart);
  const end = start + BASELINE_WINDOW_DAYS * 86_400_000;
  const inWindow = samples.filter((s) => {
    const t = Date.parse(s.at);
    return s.usable && t >= start && t < end;
  });
  if (inWindow.length < MIN_BASELINE_SAMPLES) return null;
  const stats: SpeechBaseline['stats'] = {};
  for (const f of ['lexicalDiversity', 'topicCoherence'] as const) {
    const st = summarizeMetric(inWindow.map((s) => s.features[f]));
    if (st) stats[f] = st;
  }
  const timing: SpeechBaseline['timing'] = {};
  for (const m of ['audio', 'transcript'] as const) {
    const own = inWindow.filter((s) => sampleMethod(s) === m);
    for (const f of ['repairRate', 'responseLatencyMs'] as const) {
      const st = summarizeMetric(own.map((s) => s.features[f]));
      if (st) timing[m] = { ...timing[m], [f]: st };
    }
  }
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString(), callCount: inWindow.length, stats, timing };
}

export function lookupBaselineMetric(
  baseline: SpeechBaseline,
  f: SpeechFeature,
  method: MeasurementMethod,
): FeatureStats | undefined {
  return isTimingMetric(f) ? baseline.timing[method]?.[f] : baseline.stats[f];
}

export interface SpeechMetricShift {
  feature: SpeechFeature;
  /** Positive = shift in the adverse direction, in baseline standard deviations. */
  adverseZ: number;
  baselineMean: number;
  recentMean: number;
}

export interface SpeechShiftAssessment {
  status: 'no_baseline' | 'insufficient_recent' | 'assessed';
  magnitude: number;
  trend: Trend;
  urgency: TriageLevel | null;
  contributors: SpeechMetricShift[];
  recentCallIds: string[];
}

export const RECENT_CALL_WINDOW = 5;
const CLEAR_SHIFT = 2.0;
const SLIGHT_SHIFT = 1.0;
const SINGLE_METRIC_CLEAR = 3.0;

function clampedStd(f: SpeechFeature, s: FeatureStats): number {
  return Math.max(s.std, MIN_STD[f], Math.abs(s.mean) * 0.05);
}

function callCompositeZ(sample: CallSpeechSample, baseline: SpeechBaseline): number | null {
  const zs: number[] = [];
  for (const f of SPEECH_METRICS) {
    const st = lookupBaselineMetric(baseline, f, sampleMethod(sample));
    const v = sample.features[f];
    if (!st || v === null) continue;
    zs.push((ADVERSE_DIRECTION[f] * (v - st.mean)) / clampedStd(f, st));
  }
  return zs.length ? zs.reduce((a, b) => a + b, 0) / zs.length : null;
}

function linearSlope(ys: number[]): number {
  const n = ys.length;
  if (n < 2) return 0;
  const xm = (n - 1) / 2;
  const ym = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  ys.forEach((y, x) => {
    num += (x - xm) * (y - ym);
    den += (x - xm) ** 2;
  });
  return num / den;
}

/**
 * I3: compares the senior's most recent usable calls strictly against their own 28-day baseline.
 */
export function evaluateSpeechShift(samples: CallSpeechSample[], baseline: SpeechBaseline | null): SpeechShiftAssessment {
  const empty = { magnitude: 0, trend: 'stable' as Trend, urgency: null, contributors: [], recentCallIds: [] };
  if (!baseline) return { status: 'no_baseline', ...empty };
  const baselineEnd = Date.parse(baseline.to);
  const recent = samples
    .filter((s) => s.usable && Date.parse(s.at) >= baselineEnd)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .slice(-RECENT_CALL_WINDOW);
  if (recent.length < 3) return { status: 'insufficient_recent', ...empty };

  const contributors: SpeechMetricShift[] = [];
  for (const f of SPEECH_METRICS) {
    const byMethod = (['audio', 'transcript'] as const)
      .map((m) => ({
        st: lookupBaselineMetric(baseline, f, m),
        vals: recent
          .filter((s) => !isTimingMetric(f) || sampleMethod(s) === m)
          .map((s) => s.features[f])
          .filter((v): v is number => v !== null),
      }))
      .filter((x) => x.st && x.vals.length);
    const best = byMethod.reduce<(typeof byMethod)[number] | undefined>(
      (a, x) => (!a || x.vals.length > a.vals.length ? x : a),
      undefined,
    );
    if (!best) continue;
    const st = best.st!;
    const vals = best.vals;
    const recentMean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const adverseZ = (ADVERSE_DIRECTION[f] * (recentMean - st.mean)) / clampedStd(f, st);
    contributors.push({ feature: f, adverseZ, baselineMean: st.mean, recentMean });
  }
  const magnitude = contributors.length
    ? contributors.reduce((a, c) => a + Math.max(0, c.adverseZ), 0) / contributors.length
    : 0;
  const composites = recent.map((s) => callCompositeZ(s, baseline)).filter((v): v is number => v !== null);
  const sl = linearSlope(composites);
  const trend: Trend = sl > 0.25 ? 'worsening' : sl < -0.25 ? 'improving' : 'stable';

  const maxZ = Math.max(0, ...contributors.map((c) => c.adverseZ));
  let urgency: TriageLevel | null = null;
  if (magnitude >= CLEAR_SHIFT || maxZ >= SINGLE_METRIC_CLEAR) urgency = 'action';
  else if (magnitude >= SLIGHT_SHIFT || maxZ >= CLEAR_SHIFT) urgency = 'watch';

  return {
    status: 'assessed',
    magnitude,
    trend,
    urgency,
    contributors: contributors.filter((c) => c.adverseZ >= SLIGHT_SHIFT).sort((a, b) => b.adverseZ - a.adverseZ),
    recentCallIds: recent.map((s) => s.callId),
  };
}

const METRIC_DESCRIPTIONS: Record<SpeechFeature, string> = {
  lexicalDiversity: 'Vocabulary variety is lower than usual',
  repairRate: 'Self-corrections and hesitations are more frequent than usual',
  responseLatencyMs: 'Response time is longer than usual',
  topicCoherence: 'Topics connect less clearly than usual',
};

export function formatSpeechShiftDetail(c: SpeechMetricShift): string {
  return METRIC_DESCRIPTIONS[c.feature];
}

const DIRECTION_TEXT: Record<Trend, string | null> = {
  worsening: 'getting worse over recent calls',
  improving: 'easing over recent calls',
  stable: null,
};

export function formatSpeechDirection(trend: Trend): string | null {
  return DIRECTION_TEXT[trend];
}

export function personalNormalBand(f: SpeechFeature, s: FeatureStats): { mean: number; low: number; high: number; n: number } {
  const spread = 2 * clampedStd(f, s);
  return { mean: s.mean, low: Math.max(0, s.mean - spread), high: s.mean + spread, n: s.n };
}
