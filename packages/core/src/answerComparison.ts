import {
  AGENT_TURN_GAP_MS,
  ECHO_GUARD_MS,
  coalesceAudioSpans,
  detectActiveSpeechSpans,
  type PcmAudio,
  type Segment,
} from './audioTiming.js';
import type { Detection } from './domain.js';
import { getCheckItem } from './functionalCheck.js';
import { splitSpeechWords, type HeardRepair, type RepairKind, type SpeechMetricShift, type Turn } from './speechBaseline.js';

/**
 * Located audio clip of a senior's reply to a standardized check-in question so AAC staff can
 * listen side-by-side to baseline vs recent speech.
 */
export interface AnswerClip {
  itemId: string;
  answer: string;
  startMs: number;
  endMs: number;
  quote: string;
  responseMs?: number | null;
  repairs?: AnswerRepair[];
}

export interface AnswerRepair {
  kind: RepairKind;
  quote: string;
}

export interface GroundedAnswer {
  itemId: string;
  option: number;
  turn: number;
}

export const CLIP_MAX_MS = 12_000;
const CLIP_PAUSE_MS = 1_500;
const LEAD_IN_MS = 1_000;
const QUESTION_TAIL_MS = 1_000;
const MAX_PLAYED_PAUSE_MS = 8_000;
const BARGE_IN_OUTLASTS_MS = 300;
const ALIGN_AFTER_END_MS = 12_000;
const ALIGN_LATER_MS = 3_000;
const LATE_MATCH_COST = 4;
const AGENT_ALIGN_MS = 2_000;
const UNSURE_REPLY_COST = 20_000;
const MIN_REPLY_MS = 300;
const FALSE_START_MS = 1_000;
const REPAIR_PLACED_WITHIN_MS = 5_000;

interface ReplySpan {
  startMs: number;
  agentEndMs: number | null;
  responseMs: number | null;
  endMs: number;
  unsure: boolean;
}

/**
 * Aligns transcript-grounded answers against stereo audio channels to cut playable audio clips.
 */
export function extractScreenedAnswerClips(
  audio: PcmAudio,
  transcript: Turn[],
  answers: readonly GroundedAnswer[],
  heard?: readonly HeardRepair[],
): AnswerClip[] {
  const [senior, agent] = audio.channels;
  if (!senior || !agent || answers.length === 0) return [];
  const seniorSpeech = detectActiveSpeechSpans(senior, audio.sampleRate);
  const recordedMs = (senior.length / audio.sampleRate) * 1000;
  const agentTurns = isolateAgentTurns(
    coalesceAudioSpans(detectActiveSpeechSpans(agent, audio.sampleRate), AGENT_TURN_GAP_MS),
    seniorSpeech,
    transcript,
  );
  const matched = pairTranscriptReplies(transcript, agentTurns, locateReplySpans(seniorSpeech, agentTurns), recordedMs);
  const clips: AnswerClip[] = [];
  for (const a of answers) {
    const turn = transcript[a.turn];
    const reply = matched.get(a.turn);
    const answer = getCheckItem(a.itemId).options[a.option]?.label;
    if (turn?.speaker !== 'resident' || !reply || answer === undefined) continue;
    const pauseIsPlayed = reply.agentEndMs !== null && reply.responseMs !== null && reply.responseMs <= MAX_PLAYED_PAUSE_MS;
    const endMs = Math.min(reply.endMs, reply.startMs + CLIP_MAX_MS);
    clips.push({
      itemId: a.itemId,
      answer,
      startMs: Math.max(0, pauseIsPlayed ? reply.agentEndMs! - QUESTION_TAIL_MS : reply.startMs - LEAD_IN_MS),
      endMs,
      quote: turn.text.slice(0, 200),
      responseMs: reply.responseMs,
      ...(heard ? { repairs: filterRepairsForReply(heard, reply.startMs, endMs, turn.text) } : {}),
    });
  }
  return clips;
}

function filterRepairsForReply(heard: readonly HeardRepair[], fromMs: number, toMs: number, text: string): AnswerRepair[] {
  return heard
    .filter((r) => r.startMs >= fromMs - REPAIR_PLACED_WITHIN_MS && r.startMs <= toMs + REPAIR_PLACED_WITHIN_MS && appearsInTranscript(r.quote, text))
    .map(({ kind, quote }) => ({ kind, quote }));
}

const SPOKEN_FILLERS = new Set(['um', 'uh', 'er', 'erm', 'hmm', 'mm', 'ah', 'eh']);

function stripHesitations(s: string): string[] {
  const words = splitSpeechWords(s.split(/\s+/).filter((w) => !/-$/.test(w)).join(' ')).filter((w) => !SPOKEN_FILLERS.has(w));
  return words.filter((w, i) => w !== words[i - 1]);
}

function appearsInTranscript(quote: string, text: string): boolean {
  const q = stripHesitations(quote);
  const t = stripHesitations(text);
  const need = Math.min(2, q.length);
  if (need === 0) return false;
  for (let i = 0; i + need <= q.length; i++) {
    const run = q.slice(i, i + need);
    for (let j = 0; j + need <= t.length; j++) if (run.every((w, k) => t[j + k] === w)) return true;
  }
  return false;
}

/** Isolates genuine KopiChat turns from brief barge-in false starts on the agent channel. */
function isolateAgentTurns(heard: Segment[], senior: Segment[], transcript: Turn[]): Segment[] {
  const said = new Set(
    alignMonotonic(
      transcript.flatMap((t, i) => (t.speaker === 'agent' ? [i] : [])),
      heard,
      (ti, hj) => agentAlignmentPenalty(transcript[ti]!, heard[hj]!),
    ).values(),
  );
  return heard.filter(
    (a, j) => said.has(j) || a.endMs - a.startMs >= FALSE_START_MS || !senior.some((r) => r.startMs < a.endMs && r.endMs > a.startMs),
  );
}

function locateReplySpans(senior: Segment[], agentTurns: Segment[]): ReplySpan[] {
  const starts: ReplySpan[] = [];
  const first = senior[0];
  if (first && (!agentTurns[0] || first.startMs < agentTurns[0].startMs)) {
    starts.push({ startMs: first.startMs, agentEndMs: null, responseMs: null, endMs: findReplyRunEnd(senior, agentTurns, first.startMs), unsure: false });
  }
  for (const [k, a] of agentTurns.entries()) {
    const nextMs = agentTurns[k + 1]?.startMs ?? Number.POSITIVE_INFINITY;
    const build = (r: Segment, unsure: boolean): ReplySpan => ({
      startMs: r.startMs,
      agentEndMs: a.endMs,
      responseMs: r.startMs >= a.endMs ? r.startMs - a.endMs : null,
      endMs: findReplyRunEnd(senior, agentTurns, r.startMs),
      unsure,
    });
    let found: ReplySpan | undefined;
    let fallback: ReplySpan | undefined;
    for (const [i, r] of senior.entries()) {
      if (r.startMs < a.startMs) continue;
      if (r.startMs >= nextMs) break;
      if (r.endMs <= a.endMs) continue;
      const clear = r.startMs >= a.endMs + ECHO_GUARD_MS || r.endMs >= a.endMs + BARGE_IN_OUTLASTS_MS;
      const alone = r.endMs - r.startMs < MIN_REPLY_MS && !(senior[i + 1] && senior[i + 1]!.startMs - r.endMs <= CLIP_PAUSE_MS);
      if (clear && !alone) {
        found = build(r, false);
        break;
      }
      fallback ??= build(r, true);
    }
    const reply = found ?? fallback;
    if (reply) starts.push(reply);
  }
  return starts;
}

function agentAlignmentPenalty(t: Turn, heard: Segment): number | null {
  const d = Math.abs(t.startMs - heard.startMs);
  return d <= AGENT_ALIGN_MS ? d : null;
}

function pairTranscriptReplies(transcript: Turn[], agentTurns: Segment[], starts: ReplySpan[], recordedMs: number): Map<number, ReplySpan> {
  const turns = transcript.flatMap((t, i) => (t.startMs <= recordedMs ? [i] : []));
  const heard = [
    ...agentTurns.map((a) => ({ segment: a, reply: null })),
    ...starts.map((s) => ({ segment: { startMs: s.startMs, endMs: s.startMs }, reply: s })),
  ].sort((a, b) => a.segment.startMs - b.segment.startMs || (a.reply ? 1 : -1));
  const pairs = alignMonotonic(turns, heard, (ti, hj) => {
    const t = transcript[ti]!;
    const { segment, reply } = heard[hj]!;
    if (t.speaker === 'agent') return reply ? null : agentAlignmentPenalty(t, segment);
    if (!reply) return null;
    const d = t.startMs - reply.startMs;
    if (t.startMs - reply.endMs > ALIGN_AFTER_END_MS || d < -ALIGN_LATER_MS) return null;
    return (d >= 0 ? d : -d * LATE_MATCH_COST) + (reply.unsure ? UNSURE_REPLY_COST : 0);
  });
  const out = new Map<number, ReplySpan>();
  for (const [ti, hj] of pairs) {
    const reply = heard[hj]!.reply;
    if (reply) out.set(ti, reply);
  }
  return out;
}

function alignMonotonic(turns: number[], heard: readonly unknown[], cost: (turn: number, heard: number) => number | null): Map<number, number> {
  const n = turns.length;
  const m = heard.length;
  type Score = { matches: number; cost: number };
  const better = (a: Score, b: Score) => a.matches > b.matches || (a.matches === b.matches && a.cost < b.cost);
  const best: Score[][] = Array.from({ length: n + 1 }, () => Array.from({ length: m + 1 }, () => ({ matches: 0, cost: 0 })));
  const pairCost = (i: number, j: number) => cost(turns[i - 1]!, j - 1);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let pick = better(best[i - 1]![j]!, best[i]![j - 1]!) ? best[i - 1]![j]! : best[i]![j - 1]!;
      const c = pairCost(i, j);
      if (c !== null) {
        const via = { matches: best[i - 1]![j - 1]!.matches + 1, cost: best[i - 1]![j - 1]!.cost + c };
        if (better(via, pick)) pick = via;
      }
      best[i]![j] = pick;
    }
  }
  const out = new Map<number, number>();
  for (let i = n, j = m; i > 0 && j > 0; ) {
    const here = best[i]![j]!;
    const c = pairCost(i, j);
    if (c !== null && here.matches === best[i - 1]![j - 1]!.matches + 1 && here.cost === best[i - 1]![j - 1]!.cost + c) {
      out.set(turns[i - 1]!, j - 1);
      i--;
      j--;
    } else if (here.matches === best[i - 1]![j]!.matches && here.cost === best[i - 1]![j]!.cost) i--;
    else j--;
  }
  return out;
}

function findReplyRunEnd(senior: Segment[], agent: Segment[], fromMs: number): number {
  const nextAgent = agent.find((s) => s.startMs > fromMs)?.startMs ?? Number.POSITIVE_INFINITY;
  let end = fromMs;
  for (const r of senior) {
    if (r.startMs < fromMs) continue;
    if (r.startMs >= nextAgent || r.startMs - end > CLIP_PAUSE_MS) break;
    end = Math.max(end, r.endMs);
  }
  return Math.min(end, nextAgent);
}

export interface ComparableCall {
  callId: string;
  at: string;
  hasRecording: boolean;
  expired: boolean;
  clips: AnswerClip[];
}

export interface SpeechChange {
  callId: string;
  contributors: SpeechMetricShift[];
  recentCallIds?: string[];
}

export interface ComparedAnswer {
  callId: string;
  at: string;
  answer: string;
  quote: string;
  startMs: number;
  endMs: number;
  responseMs?: number | null;
  repairs?: AnswerRepair[];
}

export interface ComparedQuestion {
  itemId: string;
  question: string;
  usual: ComparedAnswer;
  usualFromBaseline: boolean;
  recent: ComparedAnswer;
}

export type ComparisonGap =
  | 'recent_not_found'
  | 'recent_expired'
  | 'no_recent_answers'
  | 'no_usual_calls'
  | 'usual_expired'
  | 'no_usual_answers'
  | 'no_shared_question';

export interface SpeechComparison {
  callId: string;
  at: string | null;
  changes: SpeechMetricShift[];
  averagedOver: number | null;
  recentCalls: number;
  recentRecordings: number;
  usualCalls: number;
  usualRecordings: number;
  questions: ComparedQuestion[];
  gap: ComparisonGap | null;
}

export const MAX_COMPARED_QUESTIONS = 3;

/** Pairs recent flagged check-in answers with earlier baseline answers for side-by-side review. */
export function buildSpeechSideBySide(
  change: SpeechChange,
  calls: ComparableCall[],
  baseline: { from: string; to: string } | null,
  changedCallsSet: ReadonlySet<string> = new Set(),
): SpeechComparison {
  const byId = new Map(calls.map((c) => [c.callId, c]));
  const recentIds = change.recentCallIds?.length ? change.recentCallIds : [change.callId];
  const recent = [change.callId, ...[...recentIds].reverse().filter((id) => id !== change.callId)].flatMap((id) => byId.get(id) ?? []);
  const recentFrom = Math.min(...recent.map((c) => Date.parse(c.at)));
  const inBaseline = (c: ComparableCall) =>
    baseline !== null && Date.parse(c.at) >= Date.parse(baseline.from) && Date.parse(c.at) < Date.parse(baseline.to);
  const usual = calls
    .filter((c) => !recentIds.includes(c.callId) && !changedCallsSet.has(c.callId) && Date.parse(c.at) < recentFrom)
    .sort((a, b) => Number(inBaseline(b)) - Number(inBaseline(a)) || Date.parse(b.at) - Date.parse(a.at));
  const playable = (c: ComparableCall) => c.hasRecording && !c.expired;
  const base = {
    callId: change.callId,
    at: byId.get(change.callId)?.at ?? null,
    changes: change.contributors,
    averagedOver: change.recentCallIds?.length ?? null,
    recentCalls: recent.length,
    recentRecordings: recent.filter(playable).length,
    usualCalls: usual.length,
    usualRecordings: usual.filter(playable).length,
  };
  const none = (gap: ComparisonGap): SpeechComparison => ({ ...base, questions: [], gap });
  const clipsOf = (cs: ComparableCall[]) => cs.filter((c) => !c.expired).flatMap((call) => call.clips.map((clip) => ({ call, clip })));

  if (recent.length === 0) return none('recent_not_found');
  const recentClips = clipsOf(recent);
  if (recentClips.length === 0) return none(recent.every((c) => c.expired) ? 'recent_expired' : 'no_recent_answers');
  if (usual.length === 0) return none('no_usual_calls');
  const usualClips = clipsOf(usual);
  if (usualClips.length === 0) return none(usual.every((c) => c.expired) ? 'usual_expired' : 'no_usual_answers');

  const questions: ComparedQuestion[] = [];
  for (const r of recentClips) {
    if (questions.length >= MAX_COMPARED_QUESTIONS) break;
    if (questions.some((q) => q.itemId === r.clip.itemId)) continue;
    const u = usualClips.find((x) => x.clip.itemId === r.clip.itemId);
    if (!u) continue;
    questions.push({
      itemId: r.clip.itemId,
      question: formatCheckInPrompt(r.clip.itemId),
      usual: formatComparedAnswer(u.call, u.clip),
      usualFromBaseline: inBaseline(u.call),
      recent: formatComparedAnswer(r.call, r.clip),
    });
  }
  return { ...base, questions, gap: questions.length ? null : 'no_shared_question' };
}

function formatComparedAnswer(call: ComparableCall, clip: AnswerClip): ComparedAnswer {
  return {
    callId: call.callId,
    at: call.at,
    answer: clip.answer,
    quote: clip.quote,
    startMs: clip.startMs,
    endMs: clip.endMs,
    ...(clip.responseMs !== undefined ? { responseMs: clip.responseMs } : {}),
    ...(clip.repairs ? { repairs: clip.repairs } : {}),
  };
}

export function formatCheckInPrompt(itemId: string): string {
  const item = getCheckItem(itemId);
  return item.recall ? `${item.recall} ${item.text}` : item.text;
}

export function pickLatestSpeechShift(detections: readonly Detection[]): SpeechChange | null {
  let latest: Detection | undefined;
  for (const d of detections) {
    if (!latest || d.detectedAt > latest.detectedAt) latest = d;
  }
  if (!latest) return null;
  if (latest.speechChange) return latest.speechChange;
  const callId = latest.evidence[0]?.callId;
  return callId ? { callId, contributors: [] } : null;
}

export function collectShiftedCallIds(detections: readonly Detection[]): Set<string> {
  return new Set(
    detections.flatMap((d) =>
      d.speechChange ? [d.speechChange.callId, ...(d.speechChange.recentCallIds ?? [])] : d.evidence.map((e) => e.callId),
    ),
  );
}
