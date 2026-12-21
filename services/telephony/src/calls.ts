import {
  acquireLineLock,
  acquireVoiceCallPermit,
  buildManualCallId,
  buildScheduledDialId,
  computeCallHoldMicros,
  computeNextCheckInTime,
  consentWithdrawalCount,
  currentBudgetMonth,
  estimateVoiceCallMicros,
  finalizeBudgetHold,
  formatZonedCalendarDate,
  hasRecordedConsent,
  holdBudgetMicros,
  isCallConsentValid,
  isCheckInWindowDue,
  STAFF_REQUEST_HOLD_MS,
} from '@kopichat/core';
import {
  isOrgVerifiedForOutreach,
  isSandboxOrg,
  isTargetAddressPermitted,
  type CallRecord,
  type CallStatus,
  type Resident,
  type Store,
} from '@kopichat/store';
import { PLACE_CALL_PATH, type TaskQueue } from '@kopichat/cloud';
import type { TelephonyConfig } from './config.js';
import { renderCheckInTwiml, TelephonyError, type TelephonyProvider } from './twilio.js';
import { reserveConnectionAttempt } from './bridge.js';

export interface CallDeps {
  /** A clock that only moves forward, for the after-stream deadline. Overridable for tests. */
  monotonicMs?: () => number;
  /** The longest the after-stream request may take, covering every read and write. */
  afterStreamDeadlineMs?: number;
  /** Waits between reads when a stream's ending has not been written yet. Overridable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Told when a store call in the after-stream path timed out or failed; never changes the answer. */
  onDiagnostic?: (d: { reason: 'timeout' | 'store_error' | 'queue_error'; step: string; code?: string }) => void;
  store: Store;
  queue: TaskQueue;
  telephony: TelephonyProvider;
  config: Pick<
    TelephonyConfig,
    | 'publicBaseUrl'
    | 'voiceStreamUrl'
    | 'sayVoice'
    | 'ringTimeoutSec'
    | 'maxCallSec'
    | 'maxConversationSec'
    | 'maxAttempts'
    | 'retryDelaySec'
    | 'dispatchLookbackMin'
    | 'spend'
    | 'gateway'
  > & { twilio: Pick<TelephonyConfig['twilio'], 'voiceFrom'> };
  now: () => Date;
  newToken: () => string;
}

export { PLACE_CALL_PATH } from '@kopichat/cloud';
/** Cloud Tasks redeliveries of a retryable Twilio error before this attempt is marked failed. */
export const PLACEMENT_RETRIES = 3;
/** Long enough for Twilio's "initiated" callback to record the Call SID if our own write was lost. */
export const DIAL_LEASE_MS = 120_000;
const DISPATCH_CONCURRENCY = 25;
/** How soon a daily check-in that found the line busy looks again. */
export const LINE_BUSY_RECHECK_SEC = 60;

export interface PlaceCallInput {
  residentId: string;
  localDate: string;
  attempt: number;
  consentRevision?: number;
  /** Set when AAC staff asked KopiChat to call now. `attempt` is then always 0 and unused. */
  staff?: { seq: number; requestedBy: string };
}

export function buildDailyCallId(localDate: string, attempt: number): string {
  return `${localDate}-${attempt}`;
}

/** The call document this task dials: the daily series, or the staff series for the day. */
export function resolveCallId(input: PlaceCallInput): string {
  return input.staff ? buildManualCallId(input.localDate, input.staff.seq) : buildDailyCallId(input.localDate, input.attempt);
}

const UID = /^[A-Za-z0-9_-]{1,128}$/;

export function validateDialTaskPayload(body: unknown, maxAttempts: number): PlaceCallInput | null {
  const b = body as Partial<PlaceCallInput> | null;
  if (!b || typeof b !== 'object') return null;
  if (typeof b.residentId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(b.residentId)) return null;
  if (typeof b.localDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.localDate)) return null;
  if (!Number.isInteger(b.attempt) || b.attempt! < 0 || b.attempt! >= maxAttempts) return null;
  const revision = b.consentRevision;
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0)) return null;
  const input = { residentId: b.residentId, localDate: b.localDate, attempt: b.attempt!, ...(revision ? { consentRevision: revision } : {}) };
  if (b.staff === undefined) return input;
  const st = b.staff as Partial<NonNullable<PlaceCallInput['staff']>> | null;
  if (!st || !Number.isInteger(st.seq) || st.seq! < 1 || st.seq! > 999) return null;
  if (typeof st.requestedBy !== 'string' || !UID.test(st.requestedBy) || b.attempt !== 0) return null;
  return { ...input, staff: { seq: st.seq!, requestedBy: st.requestedBy } };
}

export interface DispatchResult {
  checked: number;
  enqueued: number;
  alreadyQueued: number;
  errors: { residentId: string; message: string }[];
}

/**
 * Runs every minute from Cloud Scheduler. Looks back several minutes so a missed tick or a
 * slow run never drops a call; deterministic task names make the overlap harmless.
 */
export async function enqueueDueCheckIns(deps: CallDeps): Promise<DispatchResult> {
  const now = deps.now();
  const windowStart = new Date(now.getTime() - deps.config.dispatchLookbackMin * 60_000);
  const residents = await deps.store.listActiveResidents();
  const result: DispatchResult = { checked: residents.length, enqueued: 0, alreadyQueued: 0, errors: [] };
  // Read once per organization per run. `executeOutboundCall` checks again: this only saves the task.
  // A sandbox organization's test phones ring when someone presses "Call now", not every day.
  const verified = new Map<string, Promise<boolean>>();
  const mayCall = (orgId: string) => {
    let known = verified.get(orgId);
    if (!known) {
      known = (orgId ? deps.store.getOrganization(orgId) : Promise.resolve(null)).then(
        (o) => isOrgVerifiedForOutreach(o) && !isSandboxOrg(o),
      );
      verified.set(orgId, known);
    }
    return known;
  };

  const handle = async (r: Resident) => {
    try {
      if (r.synthetic) return;
      if (!hasRecordedConsent(r.callConsent)) return;
      if (!isCheckInWindowDue(r.callTime, r.timeZone, windowStart, now)) return;
      if (!(await mayCall(r.orgId))) return;
      const date = formatZonedCalendarDate(computeNextCheckInTime(r.callTime, r.timeZone, windowStart), r.timeZone);
      const consentRevision = consentWithdrawalCount(r.callConsent);
      const outcome = await deps.queue.enqueue({
        name: buildScheduledDialId(r.id, date, 0),
        path: PLACE_CALL_PATH,
        body: { residentId: r.id, localDate: date, attempt: 0, ...(consentRevision ? { consentRevision } : {}) } satisfies PlaceCallInput,
      });
      if (outcome === 'created') result.enqueued++;
      else result.alreadyQueued++;
    } catch (err) {
      result.errors.push({ residentId: r.id, message: (err as Error).message });
    }
  };
  for (let i = 0; i < residents.length; i += DISPATCH_CONCURRENCY) {
    await Promise.all(residents.slice(i, i + DISPATCH_CONCURRENCY).map(handle));
  }
  return result;
}

export type PlaceCallOutcome =
  | { outcome: 'placed'; providerCallId: string }
  | {
      outcome: 'skipped';
      reason:
        | 'inactive'
        | 'synthetic'
        | 'consent_required'
        | 'organization_unverified'
        | 'demo_scheduled_off'
        | 'destination_not_allowed'
        | 'already_handled'
        | 'budget_exhausted'
        | 'gateway_unavailable'
        | 'line_busy'
        | 'request_lapsed';
    }
  /** The daily check-in found the line busy with another call and will look again shortly. */
  | { outcome: 'deferred'; reason: 'line_busy' }
  | { outcome: 'retry_later'; reason: 'dial_in_progress' | 'provider_unavailable' }
  | { outcome: 'failed'; retryScheduled: boolean; code?: string };

/** Identifies one call's budget hold, so a redelivered task settles the same one it reserved. */
export const buildCallBudgetHoldId = (residentId: string, callId: string) => `call:${residentId}/${callId}`;

/**
 * Holds this call's worst-case cost against the month before the phone rings, and refuses the call
 * if the month cannot afford it. The check and the reservation are the same transaction, so two
 * workers dialing at once cannot both take the last of the budget.
 *
 * Only the daily check-in goes through here. Reaching next-of-kin and AAC staff about an I1 emergency
 * does not: a ceiling that stops somebody being told their mother has collapsed is not a ceiling worth having.
 */
async function holdBudgetForCall(deps: CallDeps, residentId: string, callId: string): Promise<boolean> {
  const now = deps.now();
  const { prices, policy } = deps.config.spend;
  const micros = computeCallHoldMicros(deps.config.maxConversationSec, prices);
  const lease = { id: buildCallBudgetHoldId(residentId, callId), micros, at: now.toISOString() };
  const after = await deps.store.mutateSpendLedger(currentBudgetMonth(now), (l) => holdBudgetMicros(l, lease, policy, now));
  return after !== null;
}

/** Replaces the budget hold with what the call actually cost, once Twilio says how long it ran. */
export async function finalizeCallBudget(
  deps: CallDeps,
  residentId: string,
  callId: string,
  durationSec: number | undefined,
): Promise<void> {
  const now = deps.now();
  const actual = durationSec === undefined ? undefined : estimateVoiceCallMicros(durationSec, deps.config.spend.prices);
  await deps.store.mutateSpendLedger(currentBudgetMonth(now), (l) =>
    finalizeBudgetHold(l, buildCallBudgetHoldId(residentId, callId), actual, now),
  );
}

/**
 * Refuses the call when the last calls told us the conversation cannot happen, and otherwise takes
 * the one trial call a cooldown allows. One transaction, for the same reason the budget's is: two
 * workers that both read an expired cooldown would otherwise both ring somebody.
 *
 * Only the daily check-in comes through here. Reaching next-of-kin and AAC staff about an emergency goes
 * straight to the provider and is not gated on anything, because the thing that is broken is the
 * conversation, and an alert call does not need one.
 */
async function acquireVoiceGatewayPermit(deps: CallDeps): Promise<boolean> {
  const now = deps.now();
  const after = await deps.store.mutateGatewayBreaker((b) => acquireVoiceCallPermit(b, now, deps.config.gateway));
  return after !== null;
}

/** Longest a dialled call can hold the line: ringing, the whole call, and a minute for the callback. */
const lineHoldMs = (deps: CallDeps) => (deps.config.ringTimeoutSec + deps.config.maxCallSec + 60) * 1000;

/** Takes (or extends) the senior's line for this call, in one transaction on the resident. */
async function lockSeniorLine(deps: CallDeps, residentId: string, callId: string): Promise<boolean> {
  let claimed = false;
  await deps.store.updateResident(residentId, (r) => {
    const slot = acquireLineLock(r.callSlot, callId, deps.now(), lineHoldMs(deps));
    claimed = slot !== null;
    return slot ? { ...r, callSlot: slot } : r;
  });
  return claimed;
}

/**
 * Frees the line once this call is over or will not happen. A failure here is not worth failing
 * the request for: the slot's deadline frees the line anyway.
 */
export async function releaseSeniorLine(deps: CallDeps, residentId: string, callId: string): Promise<void> {
  try {
    await deps.store.updateResident(residentId, (r) => {
      // Only the call that holds the line frees it: a late callback must not free someone else's.
      if (r.callSlot?.callId !== callId) return r;
      const { callSlot: _slot, ...rest } = r;
      return rest;
    });
  } catch {
    // Deleted resident, or a write that failed; nothing is held for longer than the deadline.
  }
}

/**
 * The daily check-in rang while AAC staff had KopiChat on the line to this resident. It is not a failed
 * attempt and is not retried as one: the same task runs again in a minute, under a name of its own
 * so Cloud Tasks does not take it for the one already running. The line's deadline bounds how many
 * times this can happen.
 */
async function deferDailyCheckIn(deps: CallDeps, input: PlaceCallInput): Promise<void> {
  const now = deps.now().getTime();
  await deps.queue.enqueue({
    name: `${buildScheduledDialId(input.residentId, input.localDate, input.attempt)}-wait-${Math.floor(now / 60_000)}`,
    path: PLACE_CALL_PATH,
    body: input,
    scheduleAt: new Date(now + LINE_BUSY_RECHECK_SEC * 1000),
  });
}

export async function enqueueCheckInRetry(deps: CallDeps, input: PlaceCallInput): Promise<boolean> {
  const next = await prepareCheckInRetry(deps, input);
  if (!next) return false;
  await enqueuePreparedRetry(deps, next);
  return true;
}

/** The retry that would follow `input`, or null if there is none (attempts used up, resident inactive, consent gone). Reads the store only. */
export async function prepareCheckInRetry(deps: CallDeps, input: PlaceCallInput): Promise<PlaceCallInput | null> {
  const next = input.attempt + 1;
  if (next >= deps.config.maxAttempts) return null;
  const resident = await deps.store.getResident(input.residentId);
  if (!resident?.active || !isCallConsentValid(resident.callConsent, input.consentRevision)) return null;
  return { ...input, attempt: next };
}

/** Queues a retry made by `prepareCheckInRetry`. Calls the queue only. */
export async function enqueuePreparedRetry(deps: CallDeps, retry: PlaceCallInput): Promise<void> {
  await deps.queue.enqueue({
    name: buildScheduledDialId(retry.residentId, retry.localDate, retry.attempt),
    path: PLACE_CALL_PATH,
    body: retry satisfies PlaceCallInput,
    scheduleAt: new Date(deps.now().getTime() + deps.config.retryDelaySec * 1000),
  });
}

function withoutLease(c: CallRecord): CallRecord {
  const { dialLease: _lease, ...rest } = c;
  return rest;
}

type Refusal =
  | 'inactive'
  | 'synthetic'
  | 'consent_required'
  | 'organization_unverified'
  | 'demo_scheduled_off'
  | 'destination_not_allowed'
  | 'request_lapsed';

const REFUSED: Record<Refusal, { code: string; message: string }> = {
  inactive: { code: 'paused', message: 'Calls were paused for this resident before the call could be made' },
  synthetic: { code: 'synthetic', message: 'A synthetic demo resident is never called' },
  consent_required: { code: 'consent_required', message: 'The resident has not agreed to calls from KopiChat' },
  organization_unverified: { code: 'organization_unverified', message: 'KopiChat has not verified this organization yet, so it does not call anyone for it' },
  demo_scheduled_off: { code: 'demo_scheduled_off', message: 'A sandbox organization has no daily check-in; its test phones ring only when staff ask' },
  destination_not_allowed: {
    code: 'destination_not_allowed',
    message: 'This is a sandbox organization, and the number is not one of its registered test phones',
  },
  // The same code the API reports once the request's hold has run out, so both say the same thing.
  request_lapsed: { code: 'not_placed', message: 'The request lapsed before the call could be made' },
};

/**
 * A staff request is only good while it holds the line. After that the API has told staff the call
 * did not start and let them ask again, so a task that arrives late (a Cloud Tasks backlog, an
 * outage) must not ring the resident anyway, unseen by anyone. A newer request replaces it too.
 */
function staffRequestLapsed(r: Resident, callId: string, now: Date): boolean {
  const asked = r.lastStaffCall;
  return !asked || asked.callId !== callId || now.getTime() - Date.parse(asked.at) > STAFF_REQUEST_HOLD_MS;
}

/**
 * A staff call refused before it was dialled still gets a record, so the member of staff following
 * it reads why rather than "about to ring", and the line the request held is freed at once instead
 * of keeping the daily check-in waiting. A record that already exists is left alone: the call was
 * made, and this is a redelivered task.
 */
async function refuseManualCall(
  deps: CallDeps,
  r: Resident,
  input: PlaceCallInput & { staff: NonNullable<PlaceCallInput['staff']> },
  reason: keyof typeof REFUSED,
): Promise<PlaceCallOutcome> {
  const callId = resolveCallId(input);
  const at = deps.now().toISOString();
  const created = await deps.store.createCallIfAbsent({
    id: callId,
    residentId: r.id,
    source: 'live',
    status: 'failed',
    channel: r.channel,
    startedAt: at,
    endedAt: at,
    analysisPending: false,
    createdAt: at,
    trigger: 'staff',
    requestedBy: input.staff.requestedBy,
    localDate: input.localDate,
    failure: { ...REFUSED[reason], retryable: false },
  });
  if (created) await releaseSeniorLine(deps, r.id, callId);
  return { outcome: 'skipped', reason };
}

/**
 * Places one call attempt. Safe under Cloud Tasks at-least-once delivery: the call document is
 * created once, and a short lease ensures only one worker dials it.
 */
export async function executeOutboundCall(deps: CallDeps, input: PlaceCallInput, taskRetryCount: number): Promise<PlaceCallOutcome> {
  const r = await deps.store.getResident(input.residentId);
  if (!r) return { outcome: 'skipped', reason: 'inactive' };
  const org = r.orgId ? await deps.store.getOrganization(r.orgId) : null;
  const refused: Refusal | null = !r.active
    ? 'inactive'
    : // Synthetic residents are not real people; whatever number they carry is not theirs to be rung on.
      r.synthetic
      ? 'synthetic'
      : !isCallConsentValid(r.callConsent, input.consentRevision)
        ? 'consent_required'
        : !isOrgVerifiedForOutreach(org)
          ? 'organization_unverified'
          : isSandboxOrg(org) && !input.staff
            ? 'demo_scheduled_off'
            : !isTargetAddressPermitted(org, 'voice', r.phone)
              ? 'destination_not_allowed'
              : null;
  if (refused) return input.staff ? refuseManualCall(deps, r, { ...input, staff: input.staff }, refused) : { outcome: 'skipped', reason: refused };

  const staff = input.staff;
  const callId = resolveCallId(input);
  // Only before the call exists: once a run has created it, the request was taken up in time and a
  // redelivered task carries on with it as usual.
  if (staff && staffRequestLapsed(r, callId, deps.now()) && !(await deps.store.getCall(r.id, callId))) {
    return refuseManualCall(deps, r, { ...input, staff }, 'request_lapsed');
  }
  const at = deps.now().toISOString();
  const token = deps.newToken();
  let streamToken = deps.newToken();
  const created = await deps.store.createCallIfAbsent({
    id: callId,
    residentId: r.id,
    source: 'live',
    status: 'scheduled',
    channel: r.channel,
    startedAt: at,
    analysisPending: false,
    createdAt: at,
    ...(staff ? { trigger: 'staff' as const, requestedBy: staff.requestedBy } : { attempt: input.attempt }),
    localDate: input.localDate,
    dialLease: { token, at },
    streamToken,
    ...(input.consentRevision ? { consentRevision: input.consentRevision } : {}),
  });

  if (!created) {
    const current = await deps.store.updateCall(r.id, callId, (c) => {
      if (c.providerCallId || c.status !== 'scheduled') return null;
      if (c.dialLease && deps.now().getTime() - Date.parse(c.dialLease.at) < DIAL_LEASE_MS) return null;
      return { ...c, dialLease: { token, at }, streamToken: c.streamToken ?? streamToken };
    });
    if (current.providerCallId || current.status !== 'scheduled') return { outcome: 'skipped', reason: 'already_handled' };
    if (current.dialLease?.token !== token) return { outcome: 'retry_later', reason: 'dial_in_progress' };
    streamToken = current.streamToken!;
  }

  // With streaming on, the first connection attempt is reserved before anything is taken for the
  // call, and the TwiML that carries it is only rendered if the reservation holds (ADR 0008). A
  // placement that is tried again reuses an unadmitted first reservation instead of counting twice.
  // The test-message mode has no stream, so it has no attempt.
  let attemptId: string | undefined;
  if (deps.config.voiceStreamUrl) {
    const reservation = await reserveConnectionAttempt(deps, { residentId: r.id, callId }, { reuseUnadmitted: true });
    if (reservation.kind !== 'reserved') {
      // A staff call already holds the line from the request; nobody will place it now, so it fails
      // and frees the line rather than leaving the next request to wait for the hold to expire.
      await deps.store.updateCall(r.id, callId, (c) =>
        c.dialLease?.token !== token
          ? null
          : staff
            ? { ...withoutLease(c), status: 'failed', endedAt: deps.now().toISOString(), failure: { code: 'not_connectable', message: 'The call could not be connected', retryable: false } }
            : withoutLease(c),
      );
      if (staff) await releaseSeniorLine(deps, r.id, callId);
      return { outcome: 'skipped', reason: 'already_handled' };
    }
    attemptId = reservation.attemptId;
  }

  // The line first: a call that cannot ring yet must take neither the gateway's trial call nor
  // money from the month. Staff calls already hold it from the request; the daily check-in takes
  // it here, and waits for a staff call that is still going rather than ringing into it.
  if (!(await lockSeniorLine(deps, r.id, callId))) {
    if (staff) {
      await deps.store.updateCall(r.id, callId, (c) => ({
        ...withoutLease(c),
        status: 'failed',
        endedAt: deps.now().toISOString(),
        failure: { code: 'line_busy', message: 'Another call to this resident was already under way', retryable: false },
      }));
      return { outcome: 'skipped', reason: 'line_busy' };
    }
    await deps.store.updateCall(r.id, callId, (c) => (c.dialLease?.token === token ? withoutLease(c) : null));
    await deferDailyCheckIn(deps, input);
    return { outcome: 'deferred', reason: 'line_busy' };
  }

  // Before the budget, because money reserved for a call that will not work is money the month
  // cannot spend on a call that would. `retryable` is false on purpose: nothing is scheduled to
  // try this attempt again, and the honest record is that today's check-in did not happen. What
  // brings calls back is the breaker's own cooldown, not this document.
  if (!(await acquireVoiceGatewayPermit(deps))) {
    await deps.store.updateCall(r.id, callId, (c) => ({
      ...withoutLease(c),
      status: 'failed',
      endedAt: deps.now().toISOString(),
      failure: {
        code: 'gateway_unavailable',
        message: 'The Voice Gateway could not hold a conversation on the last calls, so this one was not placed',
        retryable: false,
      },
    }));
    await releaseSeniorLine(deps, r.id, callId);
    return { outcome: 'skipped', reason: 'gateway_unavailable' };
  }

  // After the lease, so a refused call is recorded against this attempt rather than retried forever.
  if (!(await holdBudgetForCall(deps, r.id, callId))) {
    await deps.store.updateCall(r.id, callId, (c) => ({
      ...withoutLease(c),
      status: 'failed',
      endedAt: deps.now().toISOString(),
      failure: { code: 'budget_exhausted', message: 'The monthly AI budget is used up; no new calls are being placed', retryable: false },
    }));
    await releaseSeniorLine(deps, r.id, callId);
    return { outcome: 'skipped', reason: 'budget_exhausted' };
  }

  // Consent can change while the worker acquires the line, checks the gateway, or reserves spend.
  const latest = await deps.store.getResident(r.id);
  if (!latest?.active || !isCallConsentValid(latest.callConsent, input.consentRevision)) {
    const reason = latest?.active ? 'consent_required' : 'inactive';
    await deps.store.updateCall(r.id, callId, (c) => ({
      ...withoutLease(c),
      status: 'failed',
      endedAt: deps.now().toISOString(),
      failure: { ...REFUSED[reason], retryable: false },
    }));
    await Promise.all([finalizeCallBudget(deps, r.id, callId, 0), releaseSeniorLine(deps, r.id, callId)]);
    return { outcome: 'skipped', reason };
  }

  const query = `residentId=${encodeURIComponent(r.id)}&callId=${encodeURIComponent(callId)}`;

  try {
    const { providerCallId } = await deps.telephony.placeCall({
      to: latest.phone,
      from: deps.config.twilio.voiceFrom,
      twiml: renderCheckInTwiml({
        residentId: r.id,
        callId,
        preferredName: latest.preferredName,
        streamUrl: deps.config.voiceStreamUrl,
        streamToken,
        ...(attemptId ? { attemptId } : {}),
        afterStreamUrl: `${deps.config.publicBaseUrl}/twilio/after-stream?${query}${attemptId ? `&attempt=${encodeURIComponent(attemptId)}` : ''}`,
        sayVoice: deps.config.sayVoice,
      }),
      statusCallbackUrl: `${deps.config.publicBaseUrl}/twilio/status?${query}`,
      ringTimeoutSec: deps.config.ringTimeoutSec,
      maxCallSec: deps.config.maxCallSec,
    });
    await deps.store.updateCall(r.id, callId, (c) => ({ ...withoutLease(c), providerCallId: c.providerCallId ?? providerCallId }));
    return { outcome: 'placed', providerCallId };
  } catch (err) {
    const e = err instanceof TelephonyError ? err : new TelephonyError((err as Error).message, true);
    // No call was made, so the reservation is released rather than written off; the next attempt
    // takes its own.
    await finalizeCallBudget(deps, r.id, callId, 0);
    if (e.retryable && taskRetryCount < PLACEMENT_RETRIES) {
      await deps.store.updateCall(r.id, callId, (c) => (c.dialLease?.token === token ? withoutLease(c) : null));
      return { outcome: 'retry_later', reason: 'provider_unavailable' };
    }
    await deps.store.updateCall(r.id, callId, (c) => ({
      ...withoutLease(c),
      status: 'failed',
      endedAt: deps.now().toISOString(),
      failure: { ...(e.code ? { code: e.code } : {}), message: e.message, retryable: e.retryable },
    }));
    await releaseSeniorLine(deps, r.id, callId);
    // Staff calls are not retried: the member of staff sees it failed and can ask again.
    const retryScheduled = e.retryable && !staff ? await enqueueCheckInRetry(deps, input) : false;
    return { outcome: 'failed', retryScheduled, ...(e.code ? { code: e.code } : {}) };
  }
}

const TERMINAL: ReadonlySet<CallStatus> = new Set(['completed', 'no_answer', 'failed']);

export interface StatusUpdateResult {
  status: CallStatus;
  retryScheduled: boolean;
}

/**
 * Twilio status callbacks. Callbacks can arrive out of order or more than once, so terminal
 * states are never overwritten and a retry is scheduled only on the transition into "failed".
 * Busy / no-answer are recorded but not retried.
 */
export async function processCallStatusWebhook(
  deps: CallDeps,
  ids: { residentId: string; callId: string },
  params: Record<string, string>,
): Promise<StatusUpdateResult> {
  const twilioStatus = params.CallStatus ?? '';
  const sid = params.CallSid;
  let becameFailed = false;
  const updated = await deps.store.updateCall(ids.residentId, ids.callId, (c) => {
    becameFailed = false;
    if (c.providerCallId && sid && c.providerCallId !== sid) return null;
    let next: CallRecord = c;
    if (!c.providerCallId && sid) next = { ...withoutLease(c), providerCallId: sid };
    if (TERMINAL.has(c.status)) return next === c ? null : next;
    const endedAt = deps.now().toISOString();
    switch (twilioStatus) {
      case 'in-progress':
        if (c.status === 'scheduled') next = { ...next, status: 'in_progress' };
        break;
      case 'completed': {
        const duration = Number.parseInt(params.CallDuration ?? '', 10);
        next = { ...next, status: 'completed', endedAt, ...(Number.isFinite(duration) ? { durationSec: duration } : {}) };
        break;
      }
      case 'busy':
      case 'no-answer':
        next = { ...next, status: 'no_answer', endedAt };
        break;
      case 'failed':
      case 'canceled':
        becameFailed = true;
        next = {
          ...next,
          status: 'failed',
          endedAt,
          failure: { ...(params.ErrorCode ? { code: params.ErrorCode } : {}), message: `Twilio reported ${twilioStatus}`, retryable: true },
        };
        break;
    }
    return next === c ? null : next;
  });
  // The call is over, so its reservation is replaced by what it really cost. A call that never
  // connected cost nothing; one that did is billed for the seconds Twilio reports. `finalizeBudgetHold`
  // ignores a reservation that is already gone, which is what makes a repeated callback harmless.
  if (TERMINAL.has(updated.status)) {
    await finalizeCallBudget(deps, ids.residentId, ids.callId, updated.status === 'completed' ? updated.durationSec : 0);
    await releaseSeniorLine(deps, ids.residentId, ids.callId);
  }
  let retryScheduled = false;
  if (becameFailed && updated.status === 'failed' && updated.attempt !== undefined && updated.localDate) {
    retryScheduled = await enqueueCheckInRetry(deps, {
      residentId: ids.residentId,
      localDate: updated.localDate,
      attempt: updated.attempt,
      ...(updated.consentRevision ? { consentRevision: updated.consentRevision } : {}),
    });
  }
  return { status: updated.status, retryScheduled };
}
