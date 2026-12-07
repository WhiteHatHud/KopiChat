import {
  buildCallSpeechMetrics,
  cleanSpokenText,
  computePersonalBaseline,
  createSilenceEscalation,
  evaluateBodyPain,
  evaluateNutritionSignal,
  evaluateSilenceSignal,
  evaluateSpeechShift,
  extractScreenedAnswerClips,
  extractSpokenPhone,
  formatSpeechDirection,
  formatSpeechShiftDetail,
  formatZonedCalendarDate,
  getCheckItem,
  resolveOptionIndex,
  scanAcuteSymptoms,
  scanBodyPainUtterance,
  type AnalysisGap,
  type AnswerClip,
  type BodyPainArea,
  type BodyPainSignal,
  type CallSpeechSample,
  type ContactRequest,
  type Detection,
  type Evidence,
  type GroundedAnswer,
  type IntakeObservation,
  type ItemAnswer,
  type PainObservation,
  type PainSeverity,
  type PcmAudio,
  type SpeechExample,
  type TimingSource,
  type Turn,
} from '@kopichat/core';
import type { CallAnalysis, CallMemory, CallRecord, Resident } from '@kopichat/store';
import type { ModelReview } from './model.js';
import { extractCallWellbeing } from './wellbeing.js';

export interface AnalysisInput {
  resident: Resident;
  call: CallRecord;
  transcript: Turn[];
  /** The senior's other calls. */
  history: CallRecord[];
  /** Null when the model could not be used; the deterministic checks still run. */
  review: ModelReview | null;
  /** Response time and self-repairs from the recording (I3); defaults to the transcript. */
  timing?: TimingSource;
  /** 0..1 line quality heard in the recording. */
  audioQuality?: number;
  /** The decoded recording, when it could be read: locates each check-in answer clip. */
  audio?: PcmAudio;
  model?: string;
  modelError?: string;
  voiceError?: string;
  /** What could not be done and why; recorded so AAC staff see the call as not fully checked. */
  incomplete?: AnalysisGap[];
  now: Date;
}

export interface AnalysisResult {
  detections: Detection[];
  update: Pick<CallRecord, 'summary' | 'familySummary' | 'wellbeing' | 'speech'> & { analysis: CallAnalysis };
}

const I2_HISTORY_DAYS = 7;
const I4_HISTORY_DAYS = 7;
const I5_HISTORY_DAYS = 7;
const MEAL_WORDS =
  /\b(eat|eaten|ate|eating|makan|food|meal|meals|breakfast|lunch|dinner|hungry|appetite|rice|porridge|congee|noodles?|bread|toast|biscuits?|snacks?|soup|cook|cooked|kopi|teh|tea|water|drink|drank|drinking|thirsty)\b/i;
const PAIN_WORDS =
  /\b(pain(?:ful)?|ache|aches|aching|sore(?:ness)?|stiff(?:ness)?|hurts?|hurting|cramp(?:s|ing)?|swollen|knee|knees|back|shoulder|shoulders|neck|joint|joints|arthritis|gout|leg|legs|hip|hips|foot|feet|ankle|wrist|elbow)\b/i;
const ACTIVITY_LIMIT_CUES =
  /\b(cannot walk|can't walk|cannot sleep|can't sleep|trouble walking|hard to walk|cannot bend|can't bend|hard to climb|cannot climb|can't climb|cannot stand|cannot do housework|can't sleep at night)\b/i;
const EMPTY_MEMORY: CallMemory = { topics: [], plans: [], likes: [] };
const PAIN_SEVERITY_RANK: Record<PainSeverity, number> = { none: 0, mild: 1, moderate: 2, severe: 3 };

const loose = (s: string) => cleanSpokenText(s).replace(/[^a-z0-9' ]/g, '').replace(/\s+/g, ' ').trim();

function evidence(callId: string, t: Turn, quote = t.text): Evidence {
  return { callId, quote: quote.trim().slice(0, 400), startMs: t.startMs, endMs: t.endMs };
}

/**
 * The model must point at a resident turn; a quote that is not in that turn is replaced by the
 * turn itself, so evidence is always the senior's real words.
 */
export function groundAcuteSymptoms(review: ModelReview, transcript: Turn[], callId: string) {
  const out: { evidence: Evidence; symptom: string; confidence: number }[] = [];
  for (const e of review.acuteSymptoms) {
    let t: Turn | undefined = transcript[e.turn];
    if (t?.speaker !== 'resident') {
      const q = loose(e.quote);
      t = q ? transcript.find((x) => x.speaker === 'resident' && loose(x.text).includes(q)) : undefined;
    }
    if (!t) continue;
    const quote = loose(e.quote) && loose(t.text).includes(loose(e.quote)) ? e.quote : t.text;
    out.push({ evidence: evidence(callId, t, quote), symptom: e.symptom, confidence: e.confidence });
  }
  return out;
}

function i1Detection(input: AnalysisInput): Detection | null {
  const { call, transcript, review, resident, now } = input;
  // Raised during the call; next-of-kin and AAC staff were already called.
  if (call.emergency) return null;
  const found: { evidence: Evidence; confidence: number; symptom?: string }[] = [];
  for (const t of transcript) {
    if (t.speaker !== 'resident') continue;
    const signals = scanAcuteSymptoms(t.text);
    if (signals.length) found.push({ evidence: evidence(call.id, t), confidence: Math.max(...signals.map((s) => s.confidence)) });
  }
  if (review) found.push(...groundAcuteSymptoms(review, transcript, call.id));
  if (!found.length) return null;

  const merged = new Map<string, (typeof found)[number]>();
  for (const f of found) {
    const key = `${f.evidence.startMs}:${loose(f.evidence.quote)}`;
    const prev = merged.get(key);
    merged.set(key, prev ? { ...prev, confidence: Math.max(prev.confidence, f.confidence), symptom: prev.symptom ?? f.symptom } : f);
  }
  const unique = [...merged.values()];
  const symptom = unique.find((f) => f.symptom)?.symptom?.slice(0, 80);
  return {
    residentId: resident.id,
    rule: 'I1',
    urgency: 'emergency',
    confidence: Math.max(...unique.map((f) => f.confidence)),
    summary: symptom ? `Possible emergency found when reviewing the call (${symptom})` : 'Possible emergency found when reviewing the call',
    evidence: unique.slice(0, 5).map((f) => f.evidence),
    detectedAt: now.toISOString(),
  };
}

/**
 * Screening answers as the model read them off the transcript, keeping only what the senior
 * could actually have said: a known item, one of that item's own options, and a resident turn
 * behind it. The rest is discarded, because a wrong answer here would be scored as if it were real.
 */
export function groundCheckAnswers(review: ModelReview, transcript: Turn[], date: string): ItemAnswer[] {
  return groundCheckAnswerTurns(review, transcript).map(({ itemId, option }) => ({ date, itemId, option }));
}

/** As `groundCheckAnswers`, but keeps the resident turn each answer came from, needed to cut answer clips. */
export function groundCheckAnswerTurns(review: ModelReview, transcript: Turn[]): GroundedAnswer[] {
  const out = new Map<string, GroundedAnswer>();
  for (const a of review.answers) {
    if (transcript[a.turn]?.speaker !== 'resident') continue;
    let item;
    try {
      item = getCheckItem(a.itemId);
    } catch {
      continue;
    }
    const option = resolveOptionIndex(item, a.answer);
    if (option === null) continue;
    out.set(item.id, { itemId: item.id, option, turn: a.turn });
  }
  return [...out.values()];
}

/**
 * The senior's request for a phone call, with the number read back out of their own turn rather
 * than taken from the model. The model reports that a number was agreed; the digits come from the
 * transcript, so a model that retypes one digit cannot redirect the message to a stranger.
 */
export function groundCallbackRequest(review: ModelReview, transcript: Turn[]): ContactRequest | null {
  const r = review.contactRequest;
  if (!r?.who.trim()) return null;
  const turn = transcript[r.turn];
  if (turn?.speaker !== 'resident') return null;
  const number = r.confirmed ? extractSpokenPhone(turn.text) : null;
  return {
    who: r.who.trim(),
    ...(number ? { number } : {}),
    // Without a number we have read out of their own words, nothing was confirmed.
    confirmed: Boolean(number),
    turn: r.turn,
  };
}

function intakeFor(input: AnalysisInput): IntakeObservation {
  const date = input.call.localDate ?? formatZonedCalendarDate(new Date(input.call.startedAt), input.resident.timeZone);
  const i = input.review?.intake;
  if (!i) return { date, status: 'unknown' };
  return {
    date,
    status: i.status,
    ...(i.fluids !== 'unknown' ? { fluids: i.fluids } : {}),
    ...(i.reportedPoorDays > 0 ? { reportedPoorDays: i.reportedPoorDays } : {}),
  };
}

function mealEvidence(input: AnalysisInput): Evidence[] {
  const { transcript, call, review } = input;
  const cited = (review?.intake.evidenceTurns ?? []).map((i) => transcript[i]).filter((t): t is Turn => t?.speaker === 'resident');
  const aboutFood = (t: Turn, i: number) =>
    t.speaker === 'resident' && (MEAL_WORDS.test(t.text) || (transcript[i - 1]?.speaker === 'agent' && MEAL_WORDS.test(transcript[i - 1]!.text)));
  const turns = cited.length ? cited : transcript.filter(aboutFood);
  return turns.slice(0, 3).map((t) => evidence(call.id, t));
}

function days(n: number): string {
  return n >= 2 ? ` for ${n} days` : '';
}

/** Reads to staff as the two separate worries they are, because the action differs. */
function i2Summary(a: { poorIntakeDays: number; poorFluidDays: number }): string {
  const parts: string[] = [];
  if (a.poorIntakeDays > 0) parts.push(`has not been eating enough${days(a.poorIntakeDays)}`);
  if (a.poorFluidDays > 0) parts.push(`has not been drinking enough${days(a.poorFluidDays)}`);
  const text = parts.join(' and ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** I2: counts poor-intake and low-hydration days together with earlier calls. */
function i2Detection(input: AnalysisInput, intake: IntakeObservation): Detection | null {
  if (intake.status !== 'poor' && intake.fluids !== 'poor') return null;
  const since = Date.parse(input.call.startedAt) - I2_HISTORY_DAYS * 86_400_000;
  const observations = input.history
    .filter((c) => c.analysis?.intake && Date.parse(c.startedAt) >= since && c.startedAt <= input.call.startedAt)
    .map((c) => c.analysis!.intake);
  const a = evaluateNutritionSignal([...observations, intake]);
  if (!a.urgency) return null;
  return {
    residentId: input.resident.id,
    rule: 'I2',
    urgency: a.urgency,
    confidence: 0.8,
    poorIntakeDays: a.poorIntakeDays,
    summary: i2Summary(a),
    evidence: mealEvidence(input),
    detectedAt: input.now.toISOString(),
  };
}

/** I3: compares this call against the senior's own 28-day speech baseline. */
function i3Detection(input: AnalysisInput, sample: CallSpeechSample): Detection | null {
  if (!sample.usable) return null;
  const samples = [sample, ...input.history.map((c) => c.speech).filter((s): s is CallSpeechSample => !!s && s.callId !== sample.callId)];
  const baseline = computePersonalBaseline(samples, input.resident.serviceStartedAt);
  const a = evaluateSpeechShift(samples, baseline);
  if (a.status !== 'assessed' || !a.urgency || !a.recentCallIds.includes(sample.callId)) return null;
  const changed = new Set(a.contributors.map((c) => c.feature));
  const fromRecording = (sample.examples ?? []).filter((e: SpeechExample) =>
    e.kind === 'slow_response' ? changed.has('responseLatencyMs') : changed.has('repairRate'),
  );
  const longest = input.transcript
    .filter((t) => t.speaker === 'resident')
    .sort((x, y) => y.text.length - x.text.length)
    .slice(0, 2)
    .map((t) => evidence(input.call.id, t));
  const examples = [
    ...fromRecording.slice(0, 3).map((e) => ({ callId: input.call.id, quote: e.quote, ...(e.startMs !== undefined ? { startMs: e.startMs } : {}) })),
    ...(fromRecording.length ? [] : longest),
  ];
  const changes = a.contributors.map((c) => formatSpeechShiftDetail(c)).join('; ') || 'Speech differs from usual';
  const trend = formatSpeechDirection(a.trend);
  return {
    residentId: input.resident.id,
    rule: 'I3',
    urgency: a.urgency,
    confidence: Math.min(0.9, 0.5 + a.magnitude / 8),
    changeMagnitude: a.magnitude,
    trend: a.trend,
    speechChange: { callId: input.call.id, contributors: a.contributors, recentCallIds: a.recentCallIds },
    summary: trend ? `${changes}; ${trend}` : changes,
    evidence: examples,
    detectedAt: input.now.toISOString(),
  };
}

/** I4: the call where nobody said anything. Speech-based rules all need words to work on. */
function i4Detection(input: AnalysisInput): Detection | null {
  const { call, resident, history, now } = input;
  const ended = call.conversation?.endedBy;
  if (ended !== 'silent_after_greeting' && ended !== 'stopped_responding') return null;
  // Exhausted check-in prompts escalate as I1 without fabricating symptoms or quotes.
  if (call.conversation?.noResponseEscalated) {
    if (call.emergency || call.conversation.noResponseCaseId) return null;
    return createSilenceEscalation(resident.id, ended, call.conversation.at);
  }
  const since = Date.parse(call.startedAt) - I4_HISTORY_DAYS * 86_400_000;
  const same = history.filter(
    (c) => c.id !== call.id && c.conversation?.endedBy === ended && Date.parse(c.startedAt) >= since && c.startedAt <= call.startedAt,
  );
  const a = evaluateSilenceSignal(ended, same.length + 1);
  if (!a.urgency) return null;
  return {
    residentId: resident.id,
    rule: 'I4',
    urgency: a.urgency,
    // Nothing was interpreted here: either the line carried words or it did not.
    confidence: 1,
    noResponse: ended,
    summary: a.summary,
    // The silence is the finding, so there is no quote to show; the recording stands in for it.
    evidence: [],
    detectedAt: now.toISOString(),
  };
}

interface DeterministicPainHit {
  turn: Turn;
  signal: BodyPainSignal;
}

/**
 * Combines model-extracted body pain with deterministic `scanBodyPainUtterance` fallback so clear
 * musculoskeletal complaints (including Singlish) are captured even when the model is unavailable.
 */
export function derivePainObservation(
  review: ModelReview | null,
  transcript: Turn[],
  date: string,
): { pain?: PainObservation; hits: DeterministicPainHit[] } {
  const hits: DeterministicPainHit[] = [];
  for (const t of transcript) {
    if (t.speaker !== 'resident') continue;
    for (const signal of scanBodyPainUtterance(t.text)) hits.push({ turn: t, signal });
  }
  const bestHit = hits.reduce<DeterministicPainHit | undefined>(
    (best, h) => (!best || PAIN_SEVERITY_RANK[h.signal.severity] > PAIN_SEVERITY_RANK[best.signal.severity] ? h : best),
    undefined,
  );

  const modelPain = review?.pain;
  const modelSeverity: PainSeverity = modelPain?.severity ?? 'none';
  const detSeverity: PainSeverity = bestHit?.signal.severity ?? 'none';
  const severity: PainSeverity =
    PAIN_SEVERITY_RANK[detSeverity] > PAIN_SEVERITY_RANK[modelSeverity] ? detSeverity : modelSeverity;
  if (severity === 'none') return { hits };

  const area: BodyPainArea | undefined = modelPain?.area ?? bestHit?.signal.area;
  const limitsDailyActivity =
    Boolean(modelPain?.limitsDailyActivity) || hits.some((h) => ACTIVITY_LIMIT_CUES.test(h.turn.text));
  const reportedPainDays = modelPain?.reportedPainDays && modelPain.reportedPainDays > 0 ? modelPain.reportedPainDays : undefined;

  return {
    pain: {
      date,
      severity,
      ...(area ? { area } : {}),
      ...(limitsDailyActivity ? { limitsDailyActivity: true } : {}),
      ...(reportedPainDays !== undefined ? { reportedPainDays } : {}),
    },
    hits,
  };
}

function painEvidence(input: AnalysisInput, hits: DeterministicPainHit[]): Evidence[] {
  const { transcript, call, review } = input;
  const found: Evidence[] = [];
  const cited = (review?.pain?.evidenceTurns ?? []).map((i) => transcript[i]).filter((t): t is Turn => t?.speaker === 'resident');
  for (const t of cited) found.push(evidence(call.id, t));

  const modelQuote = review?.pain?.quote?.trim();
  if (modelQuote && !found.length) {
    const q = loose(modelQuote);
    const matchedTurn = q ? transcript.find((t) => t.speaker === 'resident' && loose(t.text).includes(q)) : undefined;
    if (matchedTurn) found.push(evidence(call.id, matchedTurn, modelQuote));
  }

  for (const h of hits) found.push(evidence(call.id, h.turn));

  if (!found.length) {
    const aboutPain = (t: Turn, i: number) =>
      t.speaker === 'resident' && (PAIN_WORDS.test(t.text) || (transcript[i - 1]?.speaker === 'agent' && PAIN_WORDS.test(transcript[i - 1]!.text)));
    for (const t of transcript.filter(aboutPain)) found.push(evidence(call.id, t));
  }

  const unique = new Map<string, Evidence>();
  for (const e of found) {
    const key = `${e.startMs}:${loose(e.quote)}`;
    if (!unique.has(key)) unique.set(key, e);
  }
  return [...unique.values()].slice(0, 3);
}

/** I5: evaluates body pain & aches across recent calls for gentle exercises vs GP/polyclinic referral. */
function i5Detection(input: AnalysisInput, pain: PainObservation | undefined, hits: DeterministicPainHit[]): Detection | null {
  if (!pain || pain.severity === 'none') return null;
  const since = Date.parse(input.call.startedAt) - I5_HISTORY_DAYS * 86_400_000;
  const observations = input.history
    .filter((c) => c.analysis?.pain && Date.parse(c.startedAt) >= since && c.startedAt <= input.call.startedAt)
    .map((c) => c.analysis!.pain!);
  const a = evaluateBodyPain([...observations, pain]);
  if (!a.urgency) return null;
  const confidence = hits.length ? Math.max(0.8, ...hits.map((h) => h.signal.confidence)) : 0.8;
  return {
    residentId: input.resident.id,
    rule: 'I5',
    urgency: a.urgency,
    confidence,
    painDays: a.painDays,
    ...(a.area ? { painArea: a.area } : {}),
    ...(a.guidance ? { painGuidance: a.guidance } : {}),
    summary: a.summary,
    evidence: painEvidence(input, hits),
    detectedAt: input.now.toISOString(),
  };
}

export function evaluateCall(input: AnalysisInput): AnalysisResult {
  const { review, call, transcript } = input;
  const intake = intakeFor(input);
  const { pain, hits: painHits } = derivePainObservation(review, transcript, intake.date);
  const grounded = review ? groundCheckAnswerTurns(review, transcript) : [];
  const answers: ItemAnswer[] = grounded.map(({ itemId, option }) => ({ date: intake.date, itemId, option }));
  // Only a call with a recording has clips; the answers themselves are kept either way. After a
  // reconnect, turn times run on from the first stream's last turn, not from the time in its
  // recording, so no answer in such a call can be placed reliably.
  const reconnected = (call.streams ?? 1) > 1 || Boolean(call.extraAudioUris?.length);
  const heard = typeof input.timing === 'object' ? input.timing.repairs : undefined;
  const clips: AnswerClip[] =
    input.audio && call.source !== 'imported' && !reconnected ? extractScreenedAnswerClips(input.audio, transcript, grounded, heard) : [];
  const contactRequest = review ? groundCallbackRequest(review, transcript) : null;
  const speech = buildCallSpeechMetrics(
    call.id,
    call.startedAt,
    transcript,
    review?.topicCoherence ?? null,
    {
      ...(review ? { noisy: review.noisy, temporaryCondition: review.temporaryCondition } : {}),
      ...(input.audioQuality !== undefined ? { audioQuality: input.audioQuality } : {}),
    },
    input.timing ?? 'transcript',
  );
  // Imported history only builds the baseline and memory; it must not raise alerts about the past.
  const detections =
    call.source === 'imported'
      ? []
      : [
          i1Detection(input),
          i2Detection(input, intake),
          i3Detection(input, speech),
          i4Detection(input),
          i5Detection(input, pain, painHits),
        ].filter((d): d is Detection => d !== null);

  return {
    detections,
    update: {
      ...(review ? { summary: review.staffSummary, familySummary: review.familySummary, wellbeing: extractCallWellbeing(review, transcript) } : {}),
      speech,
      analysis: {
        at: input.now.toISOString(),
        ...(input.model && review ? { model: input.model } : {}),
        turns: transcript.length,
        intake,
        ...(pain ? { pain } : {}),
        memory: review?.memory ?? EMPTY_MEMORY,
        ...(answers.length ? { answers } : {}),
        ...(clips.length ? { clips } : {}),
        ...(contactRequest ? { contactRequest } : {}),
        ...(input.incomplete?.length ? { incomplete: input.incomplete } : {}),
        ...(input.modelError ? { error: input.modelError } : {}),
        ...(input.voiceError ? { voiceError: input.voiceError } : {}),
      },
    },
  };
}
