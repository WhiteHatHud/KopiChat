import {
  activeTriageLevel,
  ANALYSIS_FAILURE_LABELS,
  buildSpeechSideBySide,
  CASE_STATUS_LABELS,
  CASE_STATUSES,
  classifyMissedAttempt,
  collectShiftedCallIds,
  computeNextCheckInTime,
  computePersonalBaseline,
  computeWellnessTrends,
  evaluateMonthlyBudget,
  FOLLOW_UP_TOPICS,
  formatIncompleteReviewNotice,
  formatSpeechShiftDetail,
  formatZonedCalendarDate,
  FUNCTIONAL_DOMAIN_LABELS,
  getWellnessTag,
  hasRecordedConsent,
  IMPACT_LABELS,
  isCallConsentValid,
  isNokShareableTag,
  isServiceSideMiss,
  LIFE_DOMAINS,
  lookupBaselineMetric,
  MISSED_LABELS,
  MISSED_MEANINGS,
  orderTriageQueue,
  PAIN_GUIDANCE_LABELS,
  personalNormalBand,
  pickLatestSpeechShift,
  rankTriageLevels,
  rollupDomainMood,
  scoreTriageCase,
  SPEECH_METRICS,
  STAFF_REQUEST_HOLD_MS,
  summarizeFunctionalDomains,
  summarizeMissedCheckIn,
  summarizeOverallFunction,
  tallyScaleScore,
  TRIAGE_GUIDANCE,
  TRIAGE_LABELS,
  TRIAGE_LEVELS,
  TRIAGE_SHORT_ACTIONS,
  type AnalysisGap,
  type CallMediaRetention,
  type CheckInAttempt,
  type ComparisonGap,
  type DomainState,
  type LifeDomain,
  type MeasurementMethod,
  type PainGuidance,
  type PrioritizedCase,
  type SpeechFeature,
  type SpendLedger,
  type SpendPolicy,
  type Turn,
  type WellbeingTagId,
} from '@kopichat/core';
import {
  checkCallMediaExpiry,
  evaluateSeniorCompanionship,
  TERMINAL_LEG_OUTCOMES,
  type CallRecord,
  type CallWellbeing,
  type CaseEvent,
  type EmergencyLeg,
  type EmergencyLegOutcome,
  type Resident,
  type StoredCase,
} from '@kopichat/store';
import { checkFollowUpEligibility, presentFollowUp } from './followUps.js';

function scoreStoredCase(c: StoredCase, residentCases: StoredCase[], r: Resident, now: Date): PrioritizedCase {
  const p = scoreTriageCase(c, residentCases, r.vulnerability, now);
  return { ...p, score: p.score + (c.staffScoreOffset ?? 0) };
}

function latestDetectionField<K extends keyof StoredCase['detections'][number]>(c: StoredCase, key: K) {
  for (let i = c.detections.length - 1; i >= 0; i--) {
    const v = c.detections[i]![key];
    if (v !== undefined) return v;
  }
  return undefined;
}

function extractPainMeta(c: StoredCase): {
  painArea: string | null;
  painDays: number | null;
  painGuidance: PainGuidance | null;
  painGuidanceLabel: string | null;
} {
  const painArea = (latestDetectionField(c, 'painArea') as string | undefined) ?? null;
  const painDays = (latestDetectionField(c, 'painDays') as number | undefined) ?? null;
  const painGuidance = (latestDetectionField(c, 'painGuidance') as PainGuidance | undefined) ?? null;
  const painGuidanceLabel = painGuidance ? PAIN_GUIDANCE_LABELS[painGuidance] : null;
  return { painArea, painDays, painGuidance, painGuidanceLabel };
}

export interface QueueItem {
  caseId: string;
  residentId: string;
  residentName: string;
  residentPortrait: Resident['portrait'] | null;
  rule: string;
  urgency: string;
  urgencyLabel: string;
  /** What this triage level asks of AAC staff, so the scale is readable without separate docs. */
  urgencyMeaning: string;
  summary: string;
  reason: string;
  score: number;
  detectedAt: string;
  status: string;
  statusLabel: string;
  assignment: StoredCase['assignment'] | null;
  notifications: StoredCase['notifications'];
  residentFacts: string[];
  householdNotes: string | null;
  synthetic: boolean;
  /** I5 body pain metadata when present on the case. */
  painArea: string | null;
  painDays: number | null;
  painGuidance: PainGuidance | null;
  painGuidanceLabel: string | null;
}

/** Recorded facts only; age is not currently collected by KopiChat. */
export function summarizeSeniorProfileFacts(r: Resident): string[] {
  const v = r.vulnerability;
  return [
    v.livesAlone ? 'Lives alone' : 'Lives with others',
    v.hasCloseSupporter ? 'Has a close supporter' : 'No close supporter',
    v.needsCare ? 'Needs care' : 'No care needs recorded',
  ];
}

/** The whole triage scale, in order, for a legend above the queue: each card only shows its own level. */
export function buildTriageLegend() {
  return TRIAGE_LEVELS.map((u) => ({
    urgency: u,
    label: TRIAGE_LABELS[u],
    action: TRIAGE_SHORT_ACTIONS[u],
    meaning: TRIAGE_GUIDANCE[u],
  }));
}

/** QUE-01 */
export function presentTriageQueue(openCases: StoredCase[], residents: Map<string, Resident>, now: Date): QueueItem[] {
  const byResident = new Map<string, StoredCase[]>();
  for (const c of openCases) byResident.set(c.residentId, [...(byResident.get(c.residentId) ?? []), c]);
  const prioritized: PrioritizedCase[] = [];
  for (const c of openCases) {
    const r = residents.get(c.residentId);
    if (!r) continue;
    prioritized.push(scoreStoredCase(c, byResident.get(c.residentId)!, r, now));
  }
  return orderTriageQueue(prioritized).map((p) => {
    const c = p.case as StoredCase;
    const resident = residents.get(c.residentId)!;
    return {
      caseId: c.id,
      residentId: c.residentId,
      residentName: resident.name,
      residentPortrait: resident.portrait ?? null,
      residentFacts: summarizeSeniorProfileFacts(resident),
      householdNotes: resident.householdNotes ?? null,
      synthetic: resident.synthetic === true,
      rule: c.rule,
      urgency: p.urgency,
      urgencyLabel: TRIAGE_LABELS[p.urgency],
      urgencyMeaning: TRIAGE_GUIDANCE[p.urgency],
      summary: c.detections.at(-1)?.summary || IMPACT_LABELS[c.rule],
      reason: p.reason,
      score: p.score,
      detectedAt: c.firstDetectedAt,
      status: c.status,
      statusLabel: CASE_STATUS_LABELS[c.status],
      assignment: c.assignment ?? null,
      notifications: c.notifications,
      ...extractPainMeta(c),
    };
  });
}

/**
 * Days back a missed check-in stays on the queue. Two, not one: an evening outage would
 * otherwise roll off the screen before the morning shift reads it.
 */
export const UNREACHED_DAYS = 2;
/** How far back "we last spoke to them on" is looked for. Beyond it the honest answer is nothing. */
export const UNREACHED_LOOKBACK_DAYS = 14;

export interface UnreachedResident {
  residentId: string;
  residentName: string;
  /** The senior's local calendar date (Asia/Singapore by default). */
  localDate: string;
  reason: string;
  reasonLabel: string;
  /** What the missing call asks of AAC staff. */
  meaning: string;
  attempts: number;
  at: string;
  /** True for the three faults on KopiChat's side; false only when the senior did not pick up. */
  ourFault: boolean;
  /** Null when no call has connected within the lookback, which is worse news than a date. */
  lastReachedAt: string | null;
  /** How many times we tried and when they were last heard from, formatted server-side. */
  tried: string;
}

export interface UnreachedView {
  items: UnreachedResident[];
  /** One sentence for the top of the queue; null when everybody has been reached. */
  note: string | null;
}

const attemptOf = (c: CallRecord): CheckInAttempt => ({
  status: c.status,
  ...(c.conversation ? { endedBy: c.conversation.endedBy } : {}),
  ...(c.failure?.code ? { failureCode: c.failure.code } : {}),
});

/**
 * Whether anyone spoke with the senior on this call, by the one rule the unreached list and the
 * family view also use (`classifyMissedAttempt`): a call that ended `stream_dropped` or
 * `gateway_error` is not a conversation that was held, whatever its status says.
 */
export type CallReach = 'reached' | 'missed' | 'service_fault' | 'pending';

export function callReach(c: CallRecord): CallReach {
  if (c.status === 'scheduled' || c.status === 'in_progress') return 'pending';
  const miss = classifyMissedAttempt(attemptOf(c));
  return miss === null ? 'reached' : miss === 'service_fault' ? 'service_fault' : 'missed';
}

function triedSentence(attempts: number, lastReached: string | null): string {
  const n = attempts === 1 ? 'Called once.' : `Called ${attempts} times.`;
  return lastReached ? `${n} Last talked on ${lastReached}.` : `${n} No call has connected in ${UNREACHED_LOOKBACK_DAYS} days.`;
}

function unreachedNote(items: readonly UnreachedResident[]): string | null {
  if (!items.length) return null;
  const ours = items.filter((i) => i.ourFault).length;
  const head = `No check-in call has happened for ${items.length} ${items.length === 1 ? 'senior' : 'seniors'}.`;
  return ours ? `${head} For ${ours} of them the fault is ours, so nobody has heard from them at all.` : head;
}

/**
 * Seniors nobody has spoken to. Built from missing calls rather than clinical detections:
 * a senior whose call never connected produces no detections and no case, so without this list
 * they would disappear from the triage screen.
 */
export function presentMissedCheckIns(
  entries: readonly { resident: Resident; calls: readonly CallRecord[] }[],
  now: Date,
): UnreachedView {
  const items: UnreachedResident[] = [];
  for (const { resident: r, calls: all } of entries) {
    if (!r.active || !hasRecordedConsent(r.callConsent)) continue;
    // A call staff asked for counts when somebody talked to the senior; one that did not connect is
    // not a missed daily check-in, because the daily call has its own attempts.
    const calls = all.filter((c) => c.trigger !== 'staff' || (c.status === 'completed' && classifyMissedAttempt(attemptOf(c)) === null));
    const dateOf = (c: CallRecord) => c.localDate ?? formatZonedCalendarDate(new Date(c.startedAt), r.timeZone);
    const today = formatZonedCalendarDate(now, r.timeZone);
    const reached = calls.filter((c) => classifyMissedAttempt(attemptOf(c)) === null && c.status === 'completed');
    const lastReachedAt = reached.map((c) => c.startedAt).sort().at(-1) ?? null;
    for (let back = 0; back < UNREACHED_DAYS; back++) {
      const date = shiftDate(today, -back);
      const onDay = calls.filter((c) => dateOf(c) === date).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      const missed = summarizeMissedCheckIn(onDay.map((c) => ({ ...attemptOf(c), at: c.startedAt })));
      if (!missed) continue;
      items.push({
        residentId: r.id,
        residentName: r.name,
        localDate: date,
        reason: missed.reason,
        reasonLabel: MISSED_LABELS[missed.reason],
        meaning: MISSED_MEANINGS[missed.reason],
        attempts: missed.attempts,
        at: missed.at,
        ourFault: isServiceSideMiss(missed.reason),
        lastReachedAt,
        tried: triedSentence(missed.attempts, lastReachedAt && formatZonedCalendarDate(new Date(lastReachedAt), r.timeZone)),
      });
      break;
    }
  }
  // Service-side faults first: they are the ones where nothing at all is known about the senior.
  items.sort((a, b) => Number(b.ourFault) - Number(a.ourFault) || b.at.localeCompare(a.at));
  return { items, note: unreachedNote(items) };
}

/**
 * Days back a call whose analysis is incomplete stays on the queue. Matches the seven-day window
 * I2 counts meals over: an unchecked call older than that no longer changes what the rule can see.
 */
export const INCOMPLETE_DAYS = 7;

/** What a call's analysis could not complete. Legacy calls with raw errors still surface here. */
export function extractReviewGaps(c: CallRecord): AnalysisGap[] {
  const a = c.analysis;
  if (!a) return [];
  if (a.incomplete?.length) return a.incomplete;
  return [
    ...(a.error ? [{ part: 'review' as const, failure: 'unknown' as const }] : []),
    ...(a.voiceError ? [{ part: 'voice' as const, failure: 'unknown' as const }] : []),
  ];
}

/** True while a reanalysis pass requested by staff is waiting to run. */
export function isReanalysisPending(c: CallRecord): boolean {
  const asked = c.reanalysis?.requestedAt;
  return c.analysisPending && !!asked && (!c.analysis || asked > c.analysis.at);
}

export interface IncompleteAnalysis {
  residentId: string;
  residentName: string;
  callId: string;
  startedAt: string;
  localDate: string;
  /** Which halves failed; categories only, never raw provider error text. */
  parts: AnalysisGap['part'][];
  reasons: string[];
  notChecked: string;
  checked: string;
  reanalysisRequested: boolean;
  mediaExpired?: true;
}

export interface IncompleteView {
  items: IncompleteAnalysis[];
  /** One sentence for the top of the list; null when every call was fully checked. */
  note: string | null;
}

function incompleteNote(items: readonly IncompleteAnalysis[]): string | null {
  if (!items.length) return null;
  const calls = items.length === 1 ? '1 call' : `${items.length} calls`;
  return `${calls} from the last ${INCOMPLETE_DAYS} days could not be fully checked. Treat them as unchecked, not as fine.`;
}

/**
 * Calls whose analysis did not finish, so AAC staff can tell them apart from calls in which
 * nothing was found. Kept off the case list: a failed analysis is not a finding about the senior.
 */
export function presentIncompleteReviews(
  entries: readonly { resident: Resident; calls: readonly CallRecord[] }[],
  now: Date,
  retention?: CallMediaRetention,
): IncompleteView {
  const since = now.getTime() - INCOMPLETE_DAYS * 86_400_000;
  const items: IncompleteAnalysis[] = [];
  for (const { resident: r, calls } of entries) {
    for (const c of calls) {
      if (c.source === 'imported' || Date.parse(c.startedAt) < since) continue;
      const gaps = extractReviewGaps(c);
      const text = formatIncompleteReviewNotice(gaps);
      if (!text) continue;
      const expired = checkCallMediaExpiry(c, retention, now).expired;
      items.push({
        residentId: r.id,
        residentName: r.name,
        callId: c.id,
        startedAt: c.startedAt,
        localDate: c.localDate ?? formatZonedCalendarDate(new Date(c.startedAt), r.timeZone),
        parts: [...new Set(gaps.map((g) => g.part))],
        reasons: [...new Set(gaps.map((g) => ANALYSIS_FAILURE_LABELS[g.failure]))],
        ...text,
        reanalysisRequested: !expired && isReanalysisPending(c),
        ...(expired ? { mediaExpired: true } : {}),
      });
    }
  }
  items.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { items, note: incompleteNote(items) };
}

/**
 * One alert leg as staff may see it: no number, name, address or provider id, only what happened.
 * "Placed" means KopiChat dialled it: the provider accepted the attempt. It does not mean it rang.
 * Mapping from the stored leg (`EmergencyLeg`, `EmergencyLegOutcome` in packages/store/src/model.ts):
 *
 * | stored leg                                                         | placed | settled |
 * | claimed (`claimedAt`), a transfer is dialling it                   | no     | no      |
 * | refused for a demo destination (`error`, not retryable)            | no     | yes     |
 * | provider rejected, retryable (`error` + `retryable`), not redialled | no     | no      |
 * | `failed` with no id, no `ringingAt`, no `answeredAt`, no `acknowledgedAt` | no | yes |
 * | `failed` with an id, `ringingAt`, `answeredAt` or `acknowledgedAt`  | yes    | yes     |
 * | `accepted`, `ringing`, `answered`                                  | yes    | no      |
 * | `completed`, `no_answer`, `busy`, `canceled`                       | yes    | yes     |
 *
 * `answered`: `answeredAt` set, or outcome `answered` or `completed` (the model defines `completed` as
 * an answered call that ended, and a callback can arrive before the one that stamps `answeredAt`), or `acknowledgedAt` set (pressing 1
 * needs a connected call, so a press is never shown against an unanswered call). Voicemail also
 * answers: this says a phone was picked up, nothing more.
 * `acknowledged`: `acknowledgedAt` only. It records a press of 1, not a confirmed conference join.
 * `settled` is false while a placed leg can still change (`TERMINAL_LEG_OUTCOMES` ends it), and
 * while an unplaced one is claimed or waiting for a retry.
 */
const DIALLED_OUTCOMES: ReadonlySet<EmergencyLegOutcome> = new Set(['accepted', 'ringing', 'answered', 'completed', 'no_answer', 'busy', 'canceled']);

export function presentEmergencyLeg(leg: EmergencyLeg) {
  const answered = Boolean(leg.answeredAt) || Boolean(leg.acknowledgedAt) || leg.outcome === 'answered' || leg.outcome === 'completed';
  const placed = answered || Boolean(leg.providerCallId) || Boolean(leg.ringingAt) || (leg.outcome !== undefined && DIALLED_OUTCOMES.has(leg.outcome));
  return {
    role: leg.recipient,
    outcome: leg.outcome ?? null,
    answered,
    acknowledged: Boolean(leg.acknowledgedAt),
    placed,
    settled: placed ? leg.outcome !== undefined && TERMINAL_LEG_OUTCOMES.has(leg.outcome) : !leg.claimedAt && !leg.retryable,
  };
}

/**
 * One call's progress, for the "Call now" button to follow. Before the telephony service creates
 * the call record, it reads as `requested`, bounded by `STAFF_REQUEST_HOLD_MS`.
 */
export function presentManualCallStatus(callId: string, c: CallRecord | null, r: Resident, now: Date) {
  if (!c) {
    const asked = r.lastStaffCall?.callId === callId ? r.lastStaffCall : undefined;
    if (!asked) return null;
    const lapsed = now.getTime() - Date.parse(asked.at) > STAFF_REQUEST_HOLD_MS;
    const revoked = !isCallConsentValid(r.callConsent, asked.consentRevision);
    return {
      id: callId,
      status: lapsed || revoked ? ('failed' as const) : ('requested' as const),
      trigger: 'staff' as const,
      requestedBy: asked.requestedBy,
      startedAt: asked.at,
      endedAt: null,
      durationSec: null,
      endedBy: null,
      failureCode: revoked ? 'consent_required' : lapsed ? 'not_placed' : null,
    };
  }
  return {
    id: c.id,
    status: c.status,
    trigger: c.trigger ?? null,
    requestedBy: c.requestedBy ?? null,
    startedAt: c.startedAt,
    endedAt: c.endedAt ?? null,
    durationSec: c.durationSec ?? null,
    endedBy: c.conversation?.endedBy ?? null,
    failureCode: c.failure?.code ?? null,
    ...(c.emergency?.legs ? { emergencyLegs: c.emergency.legs.map(presentEmergencyLeg) } : {}),
    ...(c.emergency?.nobodyRung ? { emergencyNobodyRung: true } : {}),
  };
}

/** Calls listed on the case page; the speech baseline may come from older ones. */
export const CASE_CALLS = 60;

/** QUE-02. `calls` are newest first, up to SPEECH_HISTORY_LIMIT so the baseline matches the analyzer's. */
export function presentCaseDetail(
  c: StoredCase,
  r: Resident,
  residentCases: StoredCase[],
  calls: CallRecord[],
  events: CaseEvent[],
  now: Date,
  retention: CallMediaRetention | undefined,
  evidenceCalls: Map<string, CallRecord>,
  features: { followUps?: boolean } = {},
) {
  const open = residentCases.filter((x) => x.status !== 'closed');
  const p = scoreStoredCase(c, open.some((x) => x.id === c.id) ? open : [...open, c], r, now);
  const shown = calls.slice(0, CASE_CALLS);
  const states = new Map([...evidenceCalls.values()].map((call) => [call.id, checkCallMediaExpiry(call, retention, now)]));
  const level = activeTriageLevel(c);
  return {
    case: {
      id: c.id,
      rule: c.rule,
      ruleName: c.rule === 'I1' && c.detections.at(-1)?.noResponse ? 'No response after repeated checks' : IMPACT_LABELS[c.rule],
      urgency: level,
      urgencyLabel: TRIAGE_LABELS[level],
      urgencyMeaning: TRIAGE_GUIDANCE[level],
      autoUrgency: c.autoUrgency,
      staffUrgency: c.staffUrgency ?? null,
      staffScoreOffset: c.staffScoreOffset ?? 0,
      status: c.status,
      statusLabel: CASE_STATUS_LABELS[c.status],
      assignment: c.assignment ?? null,
      reason: p.reason,
      score: p.score,
      firstDetectedAt: c.firstDetectedAt,
      updatedAt: c.updatedAt,
      notifications: c.notifications,
      outcome: c.outcome ?? null,
      ...extractPainMeta(c),
    },
    // Staff ring the person, not the rule: whoever handles this case sees what else is open for them.
    otherOpenCases: open
      .filter((x) => x.id !== c.id)
      .sort((a, b) => rankTriageLevels(activeTriageLevel(b), activeTriageLevel(a)) || a.firstDetectedAt.localeCompare(b.firstDetectedAt))
      .map((x) => ({
        id: x.id,
        rule: x.rule,
        ruleName: IMPACT_LABELS[x.rule],
        urgency: activeTriageLevel(x),
        urgencyLabel: TRIAGE_LABELS[activeTriageLevel(x)],
        urgencyMeaning: TRIAGE_GUIDANCE[activeTriageLevel(x)],
        summary: x.detections.at(-1)?.summary ?? '',
        statusLabel: CASE_STATUS_LABELS[x.status],
        firstDetectedAt: x.firstDetectedAt,
        ...extractPainMeta(x),
      })),
    resident: {
      id: r.id,
      name: r.name,
      preferredName: r.preferredName,
      portrait: r.portrait ?? null,
      phone: r.phone,
      vulnerability: r.vulnerability,
      householdNotes: r.householdNotes ?? null,
      facts: summarizeSeniorProfileFacts(r),
      staff: { name: r.staff.name, phone: r.staff.phone, email: r.staff.email ?? null },
      // USR-04: evidence carries this too, so a demo quote is never read as a real one.
      synthetic: r.synthetic === true,
      // Whether "Call now" can work at all: the same conditions the daily check-in has.
      callable: r.active && !r.synthetic && hasRecordedConsent(r.callConsent),
    },
    detections: c.detections.map((d) => ({
      ...d,
      ...(d.painGuidance ? { painGuidanceLabel: PAIN_GUIDANCE_LABELS[d.painGuidance] } : {}),
      evidence: d.evidence.map((e) => {
        const call = evidenceCalls.get(e.callId);
        const media = call ? states.get(call.id)! : { expired: Boolean(retention), expiresAt: null };
        return { ...e, quote: media.expired ? '' : e.quote, recordingAvailable: Boolean(call?.audioUri && !media.expired), media };
      }),
    })),
    calls: shown.map((x) => {
      const media = states.get(x.id) ?? checkCallMediaExpiry(x, retention, now);
      const transcript = media.expired ? [] : (x.transcript ?? []);
      const reach = callReach(x);
      return {
        id: x.id,
        startedAt: x.startedAt,
        status: x.status,
        reach,
        trigger: x.trigger ?? null,
        requestedBy: x.requestedBy ?? null,
        durationSec: x.durationSec ?? null,
        summary: x.summary ?? null,
        pain: x.analysis?.pain ?? null,
        wellbeing: x.wellbeing ? staffWellbeing(x.wellbeing, transcript) : null,
        hasTranscript: transcript.length > 0,
        recordingAvailable: Boolean(x.audioUri && !media.expired),
        media,
      };
    }),
    // Unusable calls are kept, marked, so staff can see e.g. a cold rather than a gap.
    speechTrend: shown
      .filter((x) => x.speech)
      .map((x) => ({
        callId: x.id,
        at: x.startedAt,
        features: x.speech!.features,
        usable: x.speech!.usable,
        exclusionReasons: x.speech!.exclusionReasons,
        measuredFrom: x.speech!.measuredFrom ?? 'transcript',
      }))
      .reverse(),
    speechBaseline: speechBaselineView(calls, r.serviceStartedAt),
    speechComparison: speechComparisonView(c, r, calls, retention, now),
    screening: screeningView(r, calls, now),
    // Staff only: follow-up questions asked for on this case, newest first, and whether another can be drafted.
    followUps: [...(c.followUps ?? [])].reverse().map((f) => presentFollowUp(f, evidenceCalls, now, retention)),
    followUpOptions: FOLLOW_UP_TOPICS.map((t) => ({ id: t.id, label: t.label })),
    followUpState: checkFollowUpEligibility(c, features.followUps === true),
    events,
    // The update form receives every status and triage level from the server so labels stay consistent.
    statusOptions: CASE_STATUSES.map((s) => ({ value: s, label: CASE_STATUS_LABELS[s] })),
    urgencyOptions: TRIAGE_LEVELS.map((u) => ({ value: u, label: TRIAGE_LABELS[u], meaning: TRIAGE_GUIDANCE[u] })),
  };
}

/**
 * Functional ageing domains and published English instruments (ULS-3, PHQ-2, FRAIL, STEADI)
 * summarised for Singapore AAC care coordinators and community nurses.
 */
function screeningView(r: Resident, calls: CallRecord[], now: Date) {
  const asOf = formatZonedCalendarDate(now, r.timeZone);
  const answers = calls.flatMap((c) => c.analysis?.answers ?? []);
  return {
    asOf,
    domains: summarizeFunctionalDomains(answers, asOf).map((d) => ({ ...d, label: FUNCTIONAL_DOMAIN_LABELS[d.domain] })),
    overall: summarizeOverallFunction(answers, asOf),
    instruments: (['ULS-3', 'PHQ-2', 'FRAIL', 'STEADI'] as const).map((i) => tallyScaleScore(i, answers, asOf)),
    loneliness: evaluateSeniorCompanionship(r, calls, asOf),
    /** Whether next-of-kin mood/companionship updates are approved. */
    shareMood: Boolean(r.consent?.shareMood),
  };
}

const describeTag = (id: WellbeingTagId) => {
  const t = getWellnessTag(id);
  return { id, label: t.label, domain: t.domain, polarity: t.polarity };
};

/** Staff see every tag with the senior's words it came from, so they can verify it. */
function staffWellbeing(w: CallWellbeing, transcript: Turn[]) {
  return {
    headline: w.headline ?? null,
    domains: w.domains,
    tags: w.tags.map((t) => ({
      ...describeTag(t.id),
      audience: getWellnessTag(t.id).audience,
      turn: t.turn,
      basis: t.basis,
      confidence: t.confidence,
      quote: transcript[t.turn]?.text.slice(0, 300) ?? null,
    })),
  };
}

/** Staff only: plain-language explanation when a speech side-by-side comparison cannot be assembled. */
const COMPARISON_GAP_TEXT: Record<ComparisonGap | 'no_change_recorded', string> = {
  no_change_recorded: 'This detection does not record which call the change was measured in, so there is nothing to compare.',
  recent_not_found: 'The calls behind this change are older than the calls the case page loads, so there is nothing to compare.',
  recent_expired: 'The retention period for the recent calls behind this change has ended, so there is nothing to compare.',
  no_recent_answers: 'No answer to a set question in the recent calls could be found in their recordings, so there is nothing to compare.',
  no_usual_calls: 'There are no earlier calls to compare with.',
  usual_expired: 'The retention period for the earlier calls has ended, so there is nothing to compare with.',
  no_usual_answers: 'The earlier calls have no recorded answer to a set question, so there is nothing to compare with yet.',
  no_shared_question: 'The earlier calls answered different set questions from the recent calls, so there is nothing to compare yet.',
};

/**
 * Staff only: the features that shifted, and earlier vs recent answers to the same set questions.
 * Null for cases that are not I3; an I3 case always gets one, saying why when nothing can be compared.
 */
function speechComparisonView(c: StoredCase, r: Resident, calls: CallRecord[], retention: CallMediaRetention | undefined, now: Date) {
  if (c.rule !== 'I3') return null;
  const change = pickLatestSpeechShift(c.detections);
  const baseline = computePersonalBaseline(calls.flatMap((x) => (x.speech ? [x.speech] : [])), r.serviceStartedAt);
  const cmp = change
    ? buildSpeechSideBySide(
        change,
        calls.map((x) => {
          const expired = checkCallMediaExpiry(x, retention, now).expired;
          return { callId: x.id, at: x.startedAt, hasRecording: Boolean(x.audioUri), expired, clips: expired ? [] : (x.analysis?.clips ?? []) };
        }),
        baseline ? { from: baseline.from, to: baseline.to } : null,
        collectShiftedCallIds(c.detections),
      )
    : null;
  const gap = change ? cmp!.gap : 'no_change_recorded';
  return {
    callId: cmp?.callId ?? null,
    at: cmp?.at ?? c.detections.at(-1)?.detectedAt ?? null,
    changes: (cmp?.changes ?? []).map((ch) => ({
      feature: ch.feature,
      label: formatSpeechShiftDetail(ch),
      baselineMean: ch.baselineMean,
      recentMean: ch.recentMean,
    })),
    averagedOver: cmp?.averagedOver ?? null,
    recentCalls: cmp?.recentCalls ?? 0,
    recentRecordings: cmp?.recentRecordings ?? 0,
    usualCalls: cmp?.usualCalls ?? 0,
    usualRecordings: cmp?.usualRecordings ?? 0,
    questions: cmp?.questions ?? [],
    message: gap ? COMPARISON_GAP_TEXT[gap] : null,
  };
}

/** Staff only: the senior's personal normal band per feature and measuring method. */
function speechBaselineView(calls: CallRecord[], serviceStartedAt: string) {
  const b = computePersonalBaseline(calls.flatMap((x) => (x.speech ? [x.speech] : [])), serviceStartedAt);
  if (!b) return null;
  const ranges: Partial<Record<SpeechFeature, Partial<Record<MeasurementMethod, ReturnType<typeof personalNormalBand>>>>> = {};
  for (const f of SPEECH_METRICS) {
    for (const m of ['audio', 'transcript'] as const) {
      const st = lookupBaselineMetric(b, f, m);
      if (st) ranges[f] = { ...ranges[f], [m]: personalNormalBand(f, st) };
    }
  }
  return { from: b.from, to: b.to, callCount: b.callCount, ranges };
}

export const FAMILY_WINDOW_DAYS = 14;
/** Tag trends compare the latest calls with the same number of calls before them. */
export const FAMILY_TREND_CALLS = 7;
const FAMILY_TRENDS_SHOWN = 8;

/** Replaces the model's free-text headline on an I1 emergency call with care-team follow-up status. */
function emergencyHeadline(name: string, status: string): string {
  return `KopiChat let the care team know about something ${name} said in this call. Care team follow-up: ${status}.`;
}

function familyHeadline(r: Resident, c: CallRecord, cases: StoredCase[]): string | null {
  const emergency = cases.find((x) => x.rule === 'I1' && x.detections.some((d) => d.evidence.some((e) => e.callId === c.id)));
  if (emergency) return emergencyHeadline(r.name, CASE_STATUS_LABELS[emergency.status]);
  // Generated free text can mention mood even when no mood tag was extracted.
  return r.consent?.shareMood ? (c.wellbeing?.headline ?? null) : null;
}

type LifeStates = Record<LifeDomain, DomainState>;

const perLifeDomain = (state: (d: LifeDomain) => DomainState) => Object.fromEntries(LIFE_DOMAINS.map((d) => [d, state(d)])) as LifeStates;
const familyDomains = (r: Resident, state: (d: LifeDomain) => DomainState) =>
  perLifeDomain((d) => (d === 'mood' && !r.consent?.shareMood ? 'unmentioned' : state(d)));
const familyTagIds = (w: CallWellbeing) => w.tags.map((t) => t.id).filter(isNokShareableTag);
const shiftDate = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * The latest call's domains, one column per senior-local day (null: no call that connected)
 * and how often each next-of-kin-visible tag came up.
 */
function familyGlance(r: Resident, calls: CallRecord[], cases: StoredCase[], now: Date) {
  const connected = [...calls].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const dateOf = (c: CallRecord) => formatZonedCalendarDate(new Date(c.startedAt), r.timeZone);
  const today = formatZonedCalendarDate(now, r.timeZone);
  const days = Array.from({ length: FAMILY_WINDOW_DAYS }, (_, i) => shiftDate(today, i + 1 - FAMILY_WINDOW_DAYS)).map((date) => {
    const onDay = connected.filter((c) => dateOf(c) === date);
    const tagged = onDay.flatMap((c) => (c.wellbeing ? [c.wellbeing] : []));
    return {
      date,
      tagged: tagged.length > 0,
      domains: onDay.length ? familyDomains(r, (d) => rollupDomainMood(tagged.map((w) => w.domains[d] ?? 'unmentioned'))) : null,
    };
  });
  const tagged = connected.flatMap((c) => (c.wellbeing ? [c.wellbeing] : []));
  const trends = computeWellnessTrends(tagged.map(familyTagIds), FAMILY_TREND_CALLS)
    .slice(0, FAMILY_TRENDS_SHOWN)
    .map(({ id, ...counts }) => ({ ...describeTag(id), ...counts }));
  const latest = connected[0];
  return {
    shareMood: Boolean(r.consent?.shareMood),
    latest: latest
      ? {
          startedAt: latest.startedAt,
          headline: familyHeadline(r, latest, cases),
          domains: latest.wellbeing ? familyDomains(r, (d) => latest.wellbeing!.domains[d] ?? 'unmentioned') : null,
        }
      : null,
    days,
    trends,
  };
}

type FamilyTodayStatus = 'talked' | 'before_call' | 'waiting' | 'calling' | 'missed' | 'interrupted' | 'no_reply' | 'paused';

const familyConnected = (c: CallRecord) => c.status === 'completed' && classifyMissedAttempt(attemptOf(c)) === null;
const noReply = (c: CallRecord) => c.status === 'completed' && c.conversation?.endedBy === 'silent_after_greeting';

/**
 * A missed call needs a recorded attempt. The schedule alone only tells us when a call was due.
 * A staff-requested call counts only once it connected: today's check-in is the daily call.
 */
function familyToday(calls: CallRecord[], now: Date, timeZone: string, next: Date | null): { status: FamilyTodayStatus; at: string | null } {
  const date = formatZonedCalendarDate(now, timeZone);
  const attempts = calls
    .filter((c) => c.trigger !== 'staff' || familyConnected(c))
    .filter((c) => Date.parse(c.startedAt) <= now.getTime() && formatZonedCalendarDate(new Date(c.startedAt), timeZone) === date)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const talked = attempts.find((c) => familyConnected(c) && !noReply(c));
  if (talked) return { status: 'talked', at: talked.startedAt };

  const latest = attempts.find((c) => c.status !== 'scheduled' || c.providerCallId);
  if (latest) {
    const at = latest.startedAt;
    if (latest.status === 'in_progress' || latest.status === 'scheduled') return { status: 'calling', at };
    if (latest.status === 'no_answer') return { status: 'missed', at };
    if (noReply(latest)) return { status: 'no_reply', at };
    return { status: 'interrupted', at };
  }
  if (!next) return { status: 'paused', at: null };
  return { status: formatZonedCalendarDate(next, timeZone) === date ? 'before_call' : 'waiting', at: null };
}

/**
 * FAM-02, FAM-03, FAM-04. Deliberately excludes recordings, transcripts, speech analysis and the
 * turns, basis and confidence behind tags, so seniors can talk freely. Only `family` tags are
 * listed; mood is shown as a domain state only with PDPA approval.
 */
export function presentNokDashboard(r: Resident, calls: CallRecord[], cases: StoredCase[], now: Date) {
  const since = now.getTime() - FAMILY_WINDOW_DAYS * 86_400_000;
  const finished = calls.filter((c) => Date.parse(c.startedAt) >= since && c.status !== 'scheduled' && c.status !== 'in_progress');
  const next = r.active && hasRecordedConsent(r.callConsent) ? computeNextCheckInTime(r.callTime, r.timeZone, now) : null;
  return {
    resident: { id: r.id, name: r.name, portrait: r.portrait ?? null },
    timeZone: r.timeZone,
    today: familyToday(calls, now, r.timeZone, next),
    nextCallAt: next?.toISOString() ?? null,
    glance: familyGlance(r, finished.filter(familyConnected), cases, now),
    calls: finished.map((c) => {
      const connected = familyConnected(c);
      const w = connected ? c.wellbeing : undefined;
      return {
        startedAt: c.startedAt,
        connected,
        ...(noReply(c) ? { noReply: true } : {}),
        // Whether notes are still to come, and nothing about why: a missing note must not read as a quiet day.
        notesPending: connected && (c.analysisPending || extractReviewGaps(c).some((g) => g.part === 'review')),
        durationSec: connected ? (c.durationSec ?? null) : null,
        summary: connected && r.consent?.shareMood ? (c.familySummary ?? null) : null,
        headline: connected ? familyHeadline(r, c, cases) : null,
        domains: w ? familyDomains(r, (d) => w.domains[d] ?? 'unmentioned') : null,
        tags: w ? familyTagIds(w).map((id) => describeTag(id)) : [],
      };
    }),
    alerts: cases
      .map((c) => ({ c, sent: c.notifications.filter((n) => n.recipient === 'family') }))
      .filter(({ sent }) => sent.length > 0)
      .map(({ c, sent }) => ({
        sentAt: sent.map((n) => n.sentAt).sort()[0]!,
        channels: [...new Set(sent.map((n) => n.channel))],
        // Per message, without addresses; null until the provider reports (and always for email and push).
        deliveries: sent.map((n) => ({ channel: n.channel, status: n.delivery?.status ?? null, errorCode: n.delivery?.errorCode ?? null })),
        caseStatus: c.status,
        caseStatusLabel: CASE_STATUS_LABELS[c.status],
      }))
      .sort((a, b) => b.sentAt.localeCompare(a.sentAt)),
    staff: { name: r.staff.name, phone: r.staff.phone, email: r.staff.email ?? null },
  };
}

/**
 * What AAC staff need to know about the AI budget: nothing, until it pauses check-in calls.
 * Always states plainly that emergency contact is unaffected.
 */
export function presentBudgetNotice(ledger: SpendLedger, policy: SpendPolicy) {
  const s = evaluateMonthlyBudget(ledger, policy);
  if (!s.paused) return null;
  return {
    month: s.month,
    paused: true as const,
    note: 'New check-in calls have stopped for this month. Emergency contact is unaffected.',
  };
}
