import { buildAlertDispatchTask, buildReviewTask, enqueueAlertDispatches, type TaskQueue } from '@kopichat/cloud';
import {
  currentBudgetMonth,
  decodePcmWav,
  estimateReviewMicros,
  formatZonedCalendarDate,
  pickDailyCheckItems,
  recordDirectSpend,
  type AnalysisFailure,
  type AnalysisGap,
  type Detection,
  type ImpactId,
  type Locale,
  type PcmAudio,
  type SpendSettings,
  type TimingSource,
} from '@kopichat/core';
import {
  checkCallMediaExpiry,
  completeFollowUpFromCall,
  fetchSeniorSpeechHistory,
  locateActiveFollowUp,
  NotFoundError,
  persistCallbackRequest,
  persistImpactSignals,
  silenceClaimFor,
  queueCompanionshipNotice,
  type CallRecord,
  type Store,
} from '@kopichat/store';
import { evaluateCall } from './analysis.js';
import { CallReviewError, type CallReviewer, type ModelReview } from './model.js';
import { analyzeCallAudio, type RecordingSource, type SpeechListener } from './voice.js';

export interface WorkerDeps {
  store: Store;
  reviewer: CallReviewer;
  /** Both are needed to measure speech from the recording; without them I3 uses text features only. */
  recordings?: RecordingSource;
  listener?: SpeechListener;
  /** This service's own queue, used by the sweep. */
  queue: TaskQueue;
  /** Notification worker queue; without it the notifier's sweep picks the entries up. */
  notifications?: TaskQueue;
  now: () => Date;
  newId: () => string;
  config: { leaseSec: number; settleSec: number; modelAttempts: number; staffLocale: Locale; appBaseUrl: string; spend: SpendSettings };
}

export interface CallRef {
  residentId: string;
  callId: string;
}

/** Records what one Gemini request cost. Failing to record it must not fail the analysis. */
async function recordReviewTokenCost(deps: WorkerDeps, tokens: { in: number; out: number }): Promise<void> {
  const now = deps.now();
  const micros = estimateReviewMicros(tokens.in, tokens.out, deps.config.spend.prices);
  try {
    await deps.store.mutateSpendLedger(currentBudgetMonth(now), (l) => recordDirectSpend(l, micros, now));
  } catch {
    // The month's total will be short by one request; the call itself is more important.
  }
}

export type AnalyzeOutcome =
  /** `incomplete` lists what could not be checked; `errors` carries the raw reasons for the log only. */
  | { outcome: 'analyzed'; rules: ImpactId[]; model: boolean; incomplete: AnalysisGap[]; errors?: string[] }
  /** Nothing to do (already analysed, or the resident no longer exists). */
  | { outcome: 'done' }
  | { outcome: 'not_found' }
  /** Another worker holds the call. */
  | { outcome: 'busy' }
  /** The stream may still reconnect, or the model failed in a retryable way; Cloud Tasks retries. */
  | { outcome: 'retry'; reason: string };

const ID = /^[A-Za-z0-9_-]{1,128}$/;

export function parseReviewTaskPayload(body: unknown): CallRef | null {
  const b = body as { residentId?: unknown; callId?: unknown } | null;
  if (typeof b?.residentId !== 'string' || typeof b.callId !== 'string') return null;
  return ID.test(b.residentId) && ID.test(b.callId) ? { residentId: b.residentId, callId: b.callId } : null;
}

const REVIEW_FAILURES: Record<CallReviewError['kind'], AnalysisFailure> = {
  unavailable: 'model_unavailable',
  rejected: 'model_rejected',
  invalid_output: 'model_invalid_output',
};

/**
 * Turns a rejected review or measurement into a category staff can read. `stored` says whether the
 * recording was fetched: a failure before that is storage, a failure after it that is not the model
 * is the file itself.
 */
function classifyFailure(part: AnalysisGap['part'], err: unknown, stored = true): AnalysisGap {
  if (err instanceof CallReviewError) return { part, failure: REVIEW_FAILURES[err.kind] };
  if (part === 'voice') return { part, failure: stored ? 'recording_unreadable' : 'recording_missing' };
  return { part, failure: 'unknown' };
}

const leaseActive = (c: CallRecord, nowIso: string) => !!c.analysisLease && c.analysisLease > nowIso;

function parsedOrUndefined(wav: Buffer): PcmAudio | undefined {
  try {
    return decodePcmWav(wav);
  } catch {
    return undefined;
  }
}

/** True while a pass staff asked for has not run yet: a finished pass is newer than the request. */
const reanalysisDue = (c: CallRecord) => {
  const asked = c.reanalysis?.requestedAt;
  return !!asked && (!c.analysis || asked > c.analysis.at);
};

/**
 * A redelivered task, or a second pass after a reconnect, must not add the same evidence twice. A
 * pass staff asked for also leaves alone what they already closed for this call: it is there for
 * what the first pass could not check, and an I1 found by keywords then was already handled.
 */
async function filterDuplicateSignals(store: Store, call: CallRecord, detections: Detection[]): Promise<Detection[]> {
  if (!detections.length) return detections;
  const cases = await store.listCasesByResident(call.residentId);
  const again = reanalysisDue(call);
  return detections.filter(
    (d) =>
      !cases.some(
        (c) => c.rule === d.rule && (again || c.status !== 'closed') && c.detections.some((x) => x.evidence.some((e) => e.callId === call.id)),
      ),
  );
}

/** How long after the last stream of a call ended it is taken to be over, if telephony never said so. */
const FOLLOW_UP_OVER_AFTER_MS = 5 * 60 * 1000;

/**
 * Reviews one finished check-in call across all five KopiChat impacts (I1–I5). `attempt` is the
 * Cloud Tasks retry count; after `modelAttempts` the call finishes without the model so an outage
 * never blocks deterministic checks (I1 acute symptoms, I4 silence, I5 body pain). Calls missing
 * model review or audio timing are recorded with `analysis.incomplete` so AAC staff know what was
 * not fully checked and can trigger re-analysis.
 */
export async function processCallReview(deps: WorkerDeps, ref: CallRef, attempt = 0): Promise<AnalyzeOutcome> {
  const { store, config } = deps;
  const now = deps.now();
  const nowIso = now.toISOString();

  const found = await store.getCall(ref.residentId, ref.callId);
  if (!found) return { outcome: 'not_found' };
  if (!found.analysisPending || found.mediaExpiredAt) return { outcome: 'done' };
  if (found.conversation && now.getTime() - Date.parse(found.conversation.at) < config.settleSec * 1000) {
    return { outcome: 'retry', reason: 'settling' };
  }

  let claimed = false;
  let lease = new Date(now.getTime() + config.leaseSec * 1000).toISOString();
  const call = await store.updateCall(ref.residentId, ref.callId, (c) => {
    claimed = false;
    if (!c.analysisPending || c.mediaExpiredAt || leaseActive(c, nowIso)) return null;
    claimed = true;
    return { ...c, analysisLease: lease };
  });
  if (!claimed) return call.analysisPending ? { outcome: 'busy' } : { outcome: 'done' };

  const release = (patch: Partial<CallRecord>, analysedTurns?: number) =>
    store.updateCall(ref.residentId, ref.callId, (c) => {
      if (c.mediaExpiredAt || c.analysisLease !== lease) return null;
      const { analysisLease: _lease, ...rest } = c;
      const pending = analysedTurns === undefined ? c.analysisPending : (c.transcript?.length ?? 0) > analysedTurns;
      return { ...rest, ...patch, analysisPending: pending };
    });

  try {
    const resident = await store.getResident(ref.residentId);
    if (!resident) {
      await release({}, Number.MAX_SAFE_INTEGER);
      return { outcome: 'done' };
    }
    const mediaExpired = async () => {
      const org = await store.getOrganization(resident.orgId);
      return checkCallMediaExpiry(call, org?.callMediaRetention, deps.now()).expired;
    };
    if (await mediaExpired()) {
      await release({}, Number.MAX_SAFE_INTEGER);
      return { outcome: 'done' };
    }
    const transcript = call.transcript ?? [];

    const spoke = transcript.some((t) => t.speaker === 'resident');
    const { recordings, listener } = deps;
    const audioUri = call.source !== 'imported' && spoke && recordings && listener ? call.audioUri : undefined;
    let stored = false;
    // Approved staff follow-up question this call was told to ask, if any. Staff-requested and imported calls skip this.
    const askedFollowUp = call.source !== 'imported' && call.trigger !== 'staff' ? await locateActiveFollowUp(store, ref.residentId, call.id) : null;
    // Kept to locate screened answer clips in the same recording without re-downloading.
    const kept: { wav?: Buffer } = {};
    const [reviewed, measured] = await Promise.allSettled([
      spoke
        ? deps.reviewer.review({
            preferredName: resident.preferredName,
            transcript,
            staffLocale: config.staffLocale,
            ...(resident.language ? { language: resident.language } : {}),
            // A call staff asked for does not ask the daily set questions, so there are no
            // answers in it to look for, and none the model should think it found.
            items:
              call.trigger === 'staff'
                ? []
                : pickDailyCheckItems(
                    resident.serviceStartedAt.slice(0, 10),
                    call.localDate ?? formatZonedCalendarDate(new Date(call.startedAt), resident.timeZone),
                  ),
            ...(askedFollowUp ? { followUp: { question: askedFollowUp.followUp.question } } : {}),
            // Charged, not reserved. The call has already happened; reviewing it is not something
            // the budget is allowed to refuse, only something it has to know about.
            onUsage: (t) => void recordReviewTokenCost(deps, t),
          })
        : Promise.resolve(null),
      audioUri
        ? recordings!.read(audioUri).then((data) => {
            stored = true;
            kept.wav = data;
            return analyzeCallAudio(data, transcript, listener!, (t) => void recordReviewTokenCost(deps, t));
          })
        : Promise.resolve(null),
    ]);
    const message = (err: unknown) => (err as Error)?.message ?? String(err);
    const modelError = reviewed.status === 'rejected' ? message(reviewed.reason) : undefined;
    const voiceError = measured.status === 'rejected' ? message(measured.reason) : undefined;
    const retryReview = reviewed.status === 'rejected' && (reviewed.reason instanceof CallReviewError ? reviewed.reason.retryable : true);
    // Storage hiccups and model outages are worth retrying; an unreadable file is not.
    const retryVoice = measured.status === 'rejected' && (!stored || (measured.reason instanceof CallReviewError && measured.reason.retryable));
    if ((retryReview || retryVoice) && attempt + 1 < config.modelAttempts) {
      await release({});
      return { outcome: 'retry', reason: (retryReview ? modelError : voiceError)! };
    }
    const incomplete: AnalysisGap[] = [
      ...(reviewed.status === 'rejected' ? [classifyFailure('review', reviewed.reason)] : []),
      ...(measured.status === 'rejected' ? [classifyFailure('voice', measured.reason, stored)] : []),
    ];
    const review: ModelReview | null = reviewed.status === 'fulfilled' ? reviewed.value : null;
    const voice = measured.status === 'fulfilled' ? measured.value : null;
    const timing: TimingSource = call.source === 'imported' ? 'transcript' : (voice ?? 'unavailable');
    const audioQuality = voice?.audioQuality ?? undefined;
    const audio = kept.wav ? parsedOrUndefined(kept.wav) : undefined;

    const history = (await fetchSeniorSpeechHistory(store, resident)).filter((c) => c.id !== call.id);
    const result = evaluateCall({
      resident,
      call,
      transcript,
      history,
      review,
      timing,
      ...(audioQuality !== undefined ? { audioQuality } : {}),
      ...(audio ? { audio } : {}),
      model: deps.reviewer.model,
      ...(modelError ? { modelError } : {}),
      ...(voiceError ? { voiceError } : {}),
      incomplete,
      now,
    });

    // The no-response escalation is applied under its claim, which handles its own replay, so it skips
    // the evidence-based duplicate filter: an open I1 holding speech evidence from this call must not
    // make the backstop disappear. Everything else is filtered as before.
    const ending = call.conversation;
    const isSilenceEscalation = (d: Detection) => d.rule === 'I1' && d.noResponse !== undefined && !!ending?.noResponseEscalated;
    const silence = result.detections.filter(isSilenceEscalation);
    const detections = [...(await filterDuplicateSignals(store, call, result.detections.filter((d) => !isSilenceEscalation(d)))), ...silence];
    if (await mediaExpired()) {
      await release({}, Number.MAX_SAFE_INTEGER);
      return { outcome: 'done' };
    }
    // Keep the cleanup worker out while we publish case evidence and the final analysis update.
    const nextLease = new Date(deps.now().getTime() + config.leaseSec * 1000).toISOString();
    let renewed = false;
    await store.updateCall(ref.residentId, ref.callId, (c) => {
      renewed = !c.mediaExpiredAt && c.analysisLease === lease;
      return renewed ? { ...c, analysisLease: nextLease } : null;
    });
    if (!renewed) return { outcome: 'done' };
    lease = nextLease;
    if (detections.length) {
      // The no-response escalation (the backstop for a case the gateway did not record) goes through the
      // same claim the gateway uses, so both writers together make one case and one set of entries. It
      // is recognised by the escalation marker, not by its text; every other signal, including a
      // speech-based I1 from the same call, keeps its own path.
      const claimed = detections.filter(isSilenceEscalation);
      const plain = detections.filter((d) => !isSilenceEscalation(d));
      const options = { now, newId: deps.newId, appBaseUrl: config.appBaseUrl };
      const outbox = plain.length ? (await persistImpactSignals(store, resident, plain, options)).outbox : [];
      for (const d of claimed) {
        const claim = silenceClaimFor({ callId: call.id, ...(ending?.attemptId ? { attemptId: ending.attemptId } : {}), ...(ending?.stream !== undefined ? { stream: ending.stream } : {}) });
        outbox.push(...(await persistImpactSignals(store, resident, [d], { ...options, signalClaim: claim })).outbox);
      }
      // Under each entry's stored attempt count, as the notifier's sweep queues them.
      if (deps.notifications) await Promise.allSettled(outbox.map((e) => deps.notifications!.enqueue(buildAlertDispatchTask(e.id, e.attempts))));
    }

    // Imported history is a record of calls that already happened; nobody is waiting on it.
    if (call.source !== 'imported') {
      const queued: string[] = [];
      const request = result.update.analysis.contactRequest;
      if (request) {
        const entry = await persistCallbackRequest(store, resident, call.id, request, now);
        if (entry?.status === 'pending') queued.push(entry.id);
      }
      const notices = await queueCompanionshipNotice(store, resident, [{ ...call, ...result.update }, ...history], {
        asOf: result.update.analysis.intake.date,
        now,
        appBaseUrl: config.appBaseUrl,
      });
      queued.push(...notices.map((e) => e.id));
      if (deps.notifications && queued.length) await enqueueAlertDispatches(deps.notifications, queued);
    }

    // Staff follow-up question settlement: only mark "no answer" once the call is over so a
    // reconnecting stream still has a chance to carry the senior's answer.
    let stillOpen = false;
    if (askedFollowUp) {
      const over = Boolean(call.endedAt) || !call.conversation || now.getTime() - Date.parse(call.conversation.at) >= FOLLOW_UP_OVER_AFTER_MS;
      const settled = await completeFollowUpFromCall(store, askedFollowUp, call.id, transcript, review?.followUp, now, deps.newId, over);
      stillOpen = !over && (settled === null || settled.status === 'asked');
    }

    await release(result.update, stillOpen ? undefined : transcript.length);
    const errors = [modelError, voiceError].filter((e): e is string => !!e);
    return {
      outcome: 'analyzed',
      rules: detections.map((d) => d.rule),
      model: review !== null,
      incomplete,
      ...(errors.length ? { errors } : {}),
    };
  } catch (err) {
    // Hand the call back so the retried task can claim it straight away.
    await release({}).catch(() => undefined);
    if (err instanceof NotFoundError) return { outcome: 'not_found' };
    throw err;
  }
}

export interface SweepResult {
  queued: number;
  errors: string[];
}

/**
 * A pass staff asked for gets a task name of its own. Under the hourly key alone it would collide
 * with a sweep task that already ran for this call in the same hour, and Cloud Tasks would drop it.
 * The hour stays in the name so a task that gave up can be queued again the next hour.
 */
function taskKey(c: CallRecord, hour: string): string {
  return reanalysisDue(c) ? `reanalysis-${c.reanalysis!.requestedAt.replace(/\D/g, '')}-${hour}` : `sweep-${hour}`;
}

/**
 * Safety net (Cloud Scheduler): queues finished calls whose analysis task was lost, and calls that
 * AAC staff asked to have analysed again (the API only marks them pending; this is what runs them).
 */
export async function sweepPendingReviews(deps: WorkerDeps, opts: { minAgeSec?: number; limit?: number } = {}): Promise<SweepResult> {
  const now = deps.now();
  const nowIso = now.toISOString();
  const cutoff = now.getTime() - (opts.minAgeSec ?? deps.config.settleSec + 300) * 1000;
  const limit = opts.limit ?? 100;
  const hour = nowIso.slice(0, 13).replace(/\D/g, '');

  const due: CallRecord[] = [];
  for (const r of await deps.store.listActiveResidents()) {
    if (due.length >= limit) break;
    for (const c of await deps.store.listCalls(r.id, { limit: 50 })) {
      const endedAt = c.conversation?.at ?? c.endedAt ?? c.createdAt;
      if (c.analysisPending && !leaseActive(c, nowIso) && Date.parse(endedAt) <= cutoff) due.push(c);
    }
  }
  const batch = due.slice(0, limit);
  const results = await Promise.allSettled(batch.map((c) => deps.queue.enqueue(buildReviewTask(c.residentId, c.id, taskKey(c, hour)))));
  const errors = results.flatMap((r, i) => (r.status === 'rejected' ? [`${batch[i]!.id}: ${(r.reason as Error)?.message ?? r.reason}`] : []));
  return { queued: batch.length - errors.length, errors };
}
