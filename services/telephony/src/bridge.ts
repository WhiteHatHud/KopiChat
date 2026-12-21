import { checkVoiceAvailability, isCallConsentValid } from '@kopichat/core';
import {
  isOrgVerifiedForOutreach,
  isTargetAddressPermitted,
  TERMINAL_LEG_OUTCOMES,
  type CallRecord,
  type ConversationEnd,
  type EmergencyLeg,
  type EmergencyLegOutcome,
  type Resident,
} from '@kopichat/store';
import { enqueueCheckInRetry, type CallDeps } from './calls.js';
import { escapeTwimlText, renderMediaStreamTwiml, TelephonyError } from './twilio.js';

/** Media streams per call: the first one plus reconnects after the gateway drops. */
export const MAX_STREAMS = 3;
export const ALERT_RING_TIMEOUT_SEC = 45;
export const EMERGENCY_TRANSFER_PATH = '/tasks/emergency-transfer';
/** Twilio reports each alert call's progress here (record-only). */
export const LEG_STATUS_PATH = '/twilio/leg-status';
/**
 * How long a transfer's claim on a leg keeps another delivery of the same task away. Longer than a
 * Twilio request takes (10 s) with room to spare, short enough that a transfer that died after
 * claiming does not hold the leg for long.
 */
export const LEG_CLAIM_TTL_MS = 60_000;

export interface CallIds {
  residentId: string;
  callId: string;
}

const HANGUP = '<Response><Hangup/></Response>';

export function buildEmergencyRoomName(ids: CallIds): string {
  return `kopichat-${ids.residentId}-${ids.callId}`;
}

function query(ids: CallIds): string {
  return `residentId=${encodeURIComponent(ids.residentId)}&callId=${encodeURIComponent(ids.callId)}`;
}

function renderSay(deps: CallDeps, text: string): string {
  return `<Say voice="${escapeTwimlText(deps.config.sayVoice)}" language="en-SG">${escapeTwimlText(text)}</Say>`;
}

/** The wait for an admitted attempt's ending is bounded by elapsed time, not by a count of polls. */
const AFTER_STREAM_WAIT_MS = 2000;
const AFTER_STREAM_STEP_MS = 200;
/** Never more reads than the budget allows, even when the clock does not move. */
const AFTER_STREAM_MAX_READS = AFTER_STREAM_WAIT_MS / AFTER_STREAM_STEP_MS + 1;

export type AttemptReservation =
  | { kind: 'reserved'; attemptId: string; attempts: number }
  | { kind: 'refused'; reason: 'not_live' | 'media_expired' | 'cap' }
  | { kind: 'superseded' };

/**
 * Reserves the connection attempt a `<Connect>` is about to be rendered for (ADR 0008). The
 * reservation is counted at once, so an attempt that never reaches the gateway still uses one of
 * `MAX_STREAMS`. The write may be run again by the store; every flag is reset on each run.
 *
 * - `after`: the attempt this one follows. A repeated request for the same predecessor gets the
 *   attempt already reserved for it, and a request that follows an attempt already left behind is
 *   `superseded`.
 * - `reuseUnadmitted`: the first placement was retried; the unadmitted first reservation is reused.
 */
export async function reserveConnectionAttempt(
  deps: CallDeps,
  ids: CallIds,
  opts: { after?: string; reuseUnadmitted?: boolean } = {},
): Promise<AttemptReservation> {
  let result: AttemptReservation = { kind: 'refused', reason: 'not_live' };
  const attemptId = deps.newToken();
  await deps.store.updateCall(ids.residentId, ids.callId, (c) => {
    result = { kind: 'refused', reason: 'not_live' };
    if (c.status !== 'scheduled' && c.status !== 'in_progress') return null;
    if (c.mediaExpiredAt) {
      result = { kind: 'refused', reason: 'media_expired' };
      return null;
    }
    const conn = c.connection;
    if (opts.after !== undefined && conn) {
      if (conn.currentId !== opts.after) {
        result = conn.successorOf === opts.after ? { kind: 'reserved', attemptId: conn.currentId, attempts: conn.attempts } : { kind: 'superseded' };
        return null;
      }
    }
    if (opts.reuseUnadmitted && conn && conn.attempts === 1 && !conn.admittedId) {
      result = { kind: 'reserved', attemptId: conn.currentId, attempts: conn.attempts };
      return null;
    }
    // A call from before attempts were counted has only its admitted streams to go by.
    const used = conn?.attempts ?? c.streams ?? 0;
    if (used >= MAX_STREAMS) {
      result = { kind: 'refused', reason: 'cap' };
      return null;
    }
    result = { kind: 'reserved', attemptId, attempts: used + 1 };
    return {
      ...c,
      connection: {
        attempts: used + 1,
        currentId: attemptId,
        ...(opts.after !== undefined ? { successorOf: opts.after } : {}),
        reservedAt: deps.now().toISOString(),
      },
    };
  });
  return result;
}

/** A read that gives up after `ms`, so a slow store cannot hold the webhook past its deadline. */
async function readWithin<T>(ms: number, read: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const out = await Promise.race([read, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), Math.max(1, ms))))]);
  clearTimeout(timer);
  return out;
}

/** The ending of this very attempt is on the record. */
function endingOf(call: CallRecord, attemptId: string) {
  return call.conversation?.attemptId === attemptId ? call.conversation : undefined;
}

/**
 * Twilio requests this when the Voice Gateway closes the media stream. The gateway records why
 * the conversation ended before closing, so this decides the next step:
 * emergency -> bridge the senior into a conference with next-of-kin and AAC staff;
 * normal end -> hang up; gateway error or dropped stream -> reconnect (a few times), then apologize
 * and retry later.
 *
 * `attemptId` names the connection attempt (ADR 0008) this request follows. Only that attempt's own
 * ending decides, and the next `<Connect>` is reserved, and counted, before it is rendered. A
 * request without one (an older URL) reads the record as it did before attempts.
 *
 * A gateway the breaker has given up on skips the reconnections and the retry. The senior is on
 * the phone by then and has to be told something, so there is still an apology, but it no longer
 * promises a call back in a few minutes when nothing is going to call back.
 */
export async function handlePostStreamTwiml(deps: CallDeps, ids: CallIds, attemptId?: string): Promise<string> {
  let call = await deps.store.getCall(ids.residentId, ids.callId);
  if (!call) return HANGUP;
  // Which attempt this request is for decides whose ending counts.
  let ended: ConversationEnd | undefined;
  let repeated = false;
  const conn = call.connection;
  if (attemptId !== undefined && conn && !call.emergency) {
    if (conn.currentId !== attemptId) {
      // Either a repeat of the request that already reserved the next attempt, or an attempt left behind.
      if (conn.successorOf !== attemptId) return HANGUP;
      repeated = true;
    } else {
      let own = endingOf(call, attemptId);
      if (!own) {
        // Twilio can ask before the gateway's write lands. An attempt the gateway never admitted has
        // nothing to wait for beyond a moment for an admission in flight.
        const admitted = conn.admittedId === attemptId;
        const budget = admitted ? AFTER_STREAM_WAIT_MS : AFTER_STREAM_STEP_MS;
        const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        const t0 = deps.now().getTime();
        for (let i = 0; i < AFTER_STREAM_MAX_READS; i++) {
          const left = budget - (deps.now().getTime() - t0);
          if (left < AFTER_STREAM_STEP_MS && i > 0) break;
          await sleep(Math.min(AFTER_STREAM_STEP_MS, Math.max(1, left)));
          const remaining = budget - (deps.now().getTime() - t0);
          const again = await readWithin(Math.max(1, remaining), deps.store.getCall(ids.residentId, ids.callId));
          if (again === null) return HANGUP;
          if (!again) break;
          call = again;
          own = endingOf(call, attemptId);
          if (call.emergency || own || call.connection?.currentId !== attemptId) break;
          if (!admitted) break;
        }
        // The call has moved on (a newer attempt took over, or an emergency began) while we waited.
        if (!call.emergency && call.connection?.currentId !== attemptId) {
          if (call.connection?.successorOf !== attemptId) return HANGUP;
          repeated = true;
        }
      }
      // No ending after the wait: Twilio only asks while the call is still live, so the stream dropped.
      ended = own?.endedBy;
    }
  } else if (attemptId === undefined || !conn) {
    ended = call.conversation?.endedBy;
  }
  if (call.emergency) {
    return (
      '<Response><Dial><Conference startConferenceOnEnter="false" endConferenceOnExit="true" beep="false" ' +
      `waitUrl="${escapeTwimlText(`${deps.config.publicBaseUrl}/twilio/hold?${query(ids)}`)}" waitMethod="POST">` +
      `${escapeTwimlText(buildEmergencyRoomName(ids))}</Conference></Dial></Response>`
    );
  }
  // An intentional ending hangs up. A failure, or a stream that just closed (ADR 0006), reconnects.
  if (!repeated && ended && ended !== 'gateway_error' && ended !== 'stream_dropped') return HANGUP;

  const resident = await deps.store.getResident(ids.residentId);
  if (!resident?.active || !isCallConsentValid(resident.callConsent, call.consentRevision)) return HANGUP;

  // The gateway records what went wrong before closing the stream, so this reads a verdict about
  // this very call. Reconnecting into a fault that meets every session identically costs nine Live
  // sessions and three rings a day for one senior, all of them ending in the same apology.
  const down = checkVoiceAvailability(await deps.store.getGatewayBreaker(), deps.now(), deps.config.gateway) === 'down';

  if (!down && deps.config.voiceStreamUrl && call.streamToken) {
    const reservation = await reserveConnectionAttempt(deps, ids, attemptId !== undefined && conn ? { after: attemptId } : {});
    if (reservation.kind === 'reserved') {
      return renderMediaStreamTwiml({
        ...ids,
        streamUrl: deps.config.voiceStreamUrl,
        streamToken: call.streamToken,
        attemptId: reservation.attemptId,
        afterStreamUrl: `${deps.config.publicBaseUrl}/twilio/after-stream?${query(ids)}&attempt=${encodeURIComponent(reservation.attemptId)}`,
      });
    }
    // A call that is over, or whose media is gone, is not reconnected and not apologised to.
    if (reservation.kind === 'superseded' || reservation.reason !== 'cap') return HANGUP;
  }

  // Only the daily check-in has a next attempt. A staff-requested call is not retried, so it must
  // not promise a call back that nothing is going to make.
  const retry = !down && call.attempt !== undefined && !!call.localDate;
  await deps.store.updateCall(ids.residentId, ids.callId, (c) => ({
    ...c,
    failure: {
      ...(down ? { code: 'gateway_unavailable' } : {}),
      message: 'The conversation could not be continued (Voice Gateway unavailable)',
      retryable: retry,
    },
  }));
  const queued =
    retry &&
    (await enqueueCheckInRetry(deps, {
      residentId: ids.residentId,
      localDate: call.localDate!,
      attempt: call.attempt!,
      ...(call.consentRevision ? { consentRevision: call.consentRevision } : {}),
    }));
  const apology = down
    ? "I'm sorry, our system isn't working at the moment, so we can't talk today. Your care team can see that we could not reach you. Goodbye."
    : queued
      ? "I'm sorry, we're having a technical problem. We will call you back in a few minutes. Goodbye."
      : "I'm sorry, we're having a technical problem, so we can't talk right now. Your care team can see that the call did not work. Goodbye.";
  return `<Response>${renderSay(deps, apology)}<Hangup/></Response>`;
}

/**
 * Played to the senior while next-of-kin or AAC staff are being reached. Read again on every loop,
 * so once the transfer has found nobody it could ring, the senior stops being told that someone is
 * coming. A wait URL may only play, say, pause and redirect, so the message changes rather than hanging up.
 */
export async function renderEmergencyHoldTwiml(deps: CallDeps, ids?: CallIds): Promise<string> {
  const call = ids ? await deps.store.getCall(ids.residentId, ids.callId) : null;
  const text = call?.emergency?.nobodyRung
    ? 'We could not reach your family or care staff by phone. Please call 995 for an SCDF ambulance now. Your care team can see what you told us.'
    : 'We are contacting your family and care staff right now. Please stay on the line. If you can, call 995 for an SCDF ambulance.';
  const again = `${deps.config.publicBaseUrl}/twilio/hold${ids ? `?${query(ids)}` : ''}`;
  return `<Response>${renderSay(deps, text)}<Pause length="15"/><Redirect method="POST">${escapeTwimlText(again)}</Redirect></Response>`;
}

export function collectEmergencyContacts(r: Resident): Pick<EmergencyLeg, 'recipient' | 'to'>[] {
  const out: Pick<EmergencyLeg, 'recipient' | 'to'>[] = [];
  const add = (recipient: 'staff' | 'family', to: string | undefined) => {
    if (to && /^\+[1-9]\d{7,14}$/.test(to) && to !== r.phone && !out.some((t) => t.to === to)) out.push({ recipient, to });
  };
  add('family', r.family?.voice ?? r.family?.sms);
  add('staff', r.staff.voice ?? r.staff.phone);
  return out;
}

export function renderEmergencyBridgeTwiml(deps: CallDeps, r: Resident, ids: CallIds): string {
  const action = escapeTwimlText(`${deps.config.publicBaseUrl}/twilio/alert-response?${query(ids)}`);
  const gather = (text: string) => `<Gather numDigits="1" timeout="8" action="${action}" method="POST">${renderSay(deps, text)}</Gather>`;
  return (
    '<Response>' +
    gather(
      `This is an urgent call from KopiChat, the daily check-in service for ${r.name}. ` +
        `During today's call, ${r.name} said something that suggests they may need help right now. ` +
        `Press 1 to be connected to ${r.name} now.`,
    ) +
    gather(`Press 1 to be connected to ${r.name}.`) +
    renderSay(deps, `We could not connect you. Please call ${r.name} or 995 for an SCDF ambulance as soon as possible. Goodbye.`) +
    '</Response>'
  );
}

export const SANDBOX_LEG_REFUSED = 'Not rung: this is a sandbox organization, and the number is not one of its registered test phones';

export type TransferOutcome =
  | { outcome: 'skipped'; reason: 'no_emergency' | 'no_contacts' | 'organization_unverified' }
  | { outcome: 'placed'; legs: EmergencyLeg[] }
  | { outcome: 'retry_later'; legs: EmergencyLeg[] };

/**
 * Phones next-of-kin and AAC staff at the same time; whoever presses 1 joins the senior's conference.
 * Legs already placed are never dialed again when the task is retried.
 */
export async function initiateEmergencyBridge(deps: CallDeps, ids: CallIds): Promise<TransferOutcome> {
  const [resident, call] = await Promise.all([deps.store.getResident(ids.residentId), deps.store.getCall(ids.residentId, ids.callId)]);
  if (!resident || !call?.emergency) return { outcome: 'skipped', reason: 'no_emergency' };
  // A call only starts for a verified organization; this holds whatever else comes to create one.
  const org = resident.orgId ? await deps.store.getOrganization(resident.orgId) : null;
  const nobody = async <T>(result: T): Promise<T> => {
    await deps.store.updateCall(ids.residentId, ids.callId, (c) => (c.emergency ? { ...c, emergency: { ...c.emergency, nobodyRung: true } } : null));
    return result;
  };
  if (!isOrgVerifiedForOutreach(org)) return nobody({ outcome: 'skipped', reason: 'organization_unverified' } as const);
  const targets = collectEmergencyContacts(resident);
  if (!targets.length) return nobody({ outcome: 'skipped', reason: 'no_contacts' } as const);

  // Rung already, or refused for good: a retry for another leg must not ring these again.
  // Claimed recently by another delivery of this task: that delivery is dialling it.
  // The claim is taken in the same write that reads the legs, so two deliveries cannot both take a leg.
  const nowMs = deps.now().getTime();
  const claimedAt = deps.now().toISOString();
  // Names this delivery's dials. Callbacks and writes that carry another id belong to another attempt.
  const attemptId = deps.newToken();
  const mine = new Set<string>();
  let heldByOther = false;
  await deps.store.updateCall(ids.residentId, ids.callId, (c) => {
    mine.clear();
    heldByOther = false;
    if (!c.emergency) return null;
    const existing = c.emergency.legs ?? [];
    const legs = [...existing];
    for (const t of targets) {
      const leg = existing.find((l) => l.to === t.to);
      if (leg && (leg.providerCallId || (leg.error && !leg.retryable))) continue;
      if (leg?.claimedAt && nowMs - Date.parse(leg.claimedAt) < LEG_CLAIM_TTL_MS) {
        heldByOther = true;
        continue;
      }
      mine.add(t.to);
      const claimed: EmergencyLeg = { recipient: t.recipient, to: t.to, claimedAt, attemptId };
      const at = legs.findIndex((l) => l.to === t.to);
      if (at >= 0) legs[at] = claimed;
      else legs.push(claimed);
    }
    return mine.size ? { ...c, emergency: { ...c.emergency, legs } } : null;
  });

  let retry = heldByOther;
  const results = await Promise.all(
    targets
      .filter((t) => mine.has(t.to))
      .map(async (t): Promise<EmergencyLeg> => {
        // Kept as a leg, so staff can see who was not rung and why.
        if (!isTargetAddressPermitted(org, 'voice', t.to)) return { ...t, error: SANDBOX_LEG_REFUSED };
        try {
          const { providerCallId } = await deps.telephony.placeCall({
            to: t.to,
            from: deps.config.twilio.voiceFrom,
            twiml: renderEmergencyBridgeTwiml(deps, resident, ids),
            statusCallbackUrl: `${deps.config.publicBaseUrl}${LEG_STATUS_PATH}?${query(ids)}&leg=${t.recipient}&attempt=${encodeURIComponent(attemptId)}`,
            ringTimeoutSec: ALERT_RING_TIMEOUT_SEC,
            maxCallSec: deps.config.maxCallSec,
          });
          return { ...t, providerCallId };
        } catch (err) {
          const retryable = !(err instanceof TelephonyError) || err.retryable;
          if (retryable) retry = true;
          return { ...t, error: (err as Error).message, ...(retryable ? { retryable: true } : {}) };
        }
      }),
  );
  const at = deps.now().toISOString();
  let stale = false;
  const updated = await deps.store.updateCall(ids.residentId, ids.callId, (c) => {
    stale = false;
    // Merged into the claimed leg, because a status callback can have reached it before this write.
    // Only a leg this attempt still owns is touched: if its claim expired and another delivery took
    // the leg over, what this attempt dialled is left out rather than written over the newer claim.
    const legs = (c.emergency!.legs ?? []).map((l) => {
      const r = results.find((x) => x.to === l.to);
      if (!r) return l;
      if (l.attemptId !== attemptId) {
        stale = true;
        return l;
      }
      const { claimedAt: _claimed, ...rest } = l;
      // The same attempt can have bound the id from a callback already; it is the same call.
      if (rest.providerCallId && r.providerCallId && rest.providerCallId !== r.providerCallId) {
        stale = true;
        return l;
      }
      return r.providerCallId ? advanceLeg({ ...rest, ...r }, 'accepted', at) : { ...rest, ...r };
    });
    const nobodyRung = !retry && !stale && !legs.some((l) => l.providerCallId);
    return { ...c, emergency: { ...c.emergency!, legs, ...(nobodyRung ? { nobodyRung } : {}) } };
  });
  const legs = updated.emergency!.legs!;
  return retry || stale ? { outcome: 'retry_later', legs } : { outcome: 'placed', legs };
}

const LEG_RANK: Record<EmergencyLegOutcome, number> = { accepted: 0, ringing: 1, answered: 2, completed: 3, no_answer: 3, busy: 3, failed: 3, canceled: 3 };

/**
 * Moves a leg to `outcome` if that is forward of where it is. A final state is never replaced, and
 * a late or repeated callback (ringing after answered, say) changes nothing. Twilio's callbacks are
 * not guaranteed to arrive in order, or at all.
 */
export function advanceLeg(leg: EmergencyLeg, outcome: EmergencyLegOutcome, at: string, errorCode?: string): EmergencyLeg {
  if (leg.outcome && TERMINAL_LEG_OUTCOMES.has(leg.outcome)) return leg;
  const have = leg.outcome ? LEG_RANK[leg.outcome] : -1;
  // A call can be reported answered before its ringing was: a time not yet known is still kept.
  const stamp: Partial<EmergencyLeg> =
    outcome === 'accepted' ? (leg.acceptedAt ? {} : { acceptedAt: at })
    : outcome === 'ringing' ? (leg.ringingAt ? {} : { ringingAt: at })
    : outcome === 'answered' ? (leg.answeredAt ? {} : { answeredAt: at })
    : { endedAt: at };
  if (LEG_RANK[outcome] <= have) return Object.keys(stamp).length && !TERMINAL_LEG_OUTCOMES.has(outcome) ? { ...leg, ...stamp } : leg;
  return { ...leg, ...stamp, outcome, outcomeAt: at, ...(errorCode && outcome === 'failed' ? { errorCode } : {}) };
}

/** Twilio's `CallStatus` for an outbound call, as an outcome; `undefined` for a status that says nothing new. */
export function legOutcomeFromTwilio(callStatus: string | undefined): EmergencyLegOutcome | undefined {
  switch (callStatus) {
    case 'queued':
    case 'initiated':
      return 'accepted';
    case 'ringing':
      return 'ringing';
    case 'in-progress':
      return 'answered';
    case 'completed':
      return 'completed';
    case 'busy':
      return 'busy';
    case 'no-answer':
      return 'no_answer';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'canceled';
    default:
      return undefined;
  }
}

/** `stale`: the callback belongs to an earlier attempt or another call; it is ignored. */
export type LegStatusResult = 'updated' | 'unchanged' | 'unknown_leg' | 'stale';

/**
 * Records one status callback on the leg it is about, and on no other. Record-only: it neither
 * decides nor delays anything the transfer does.
 */
export async function recordLegStatus(
  deps: CallDeps,
  ids: CallIds,
  recipient: string | undefined,
  attempt: string | undefined,
  params: Record<string, string>,
): Promise<LegStatusResult> {
  const outcome = legOutcomeFromTwilio(params.CallStatus);
  const sid = params.CallSid;
  if (!outcome || !sid || (recipient !== 'family' && recipient !== 'staff')) return 'unknown_leg';
  const at = deps.now().toISOString();
  let result: LegStatusResult = 'unknown_leg';
  await deps.store.updateCall(ids.residentId, ids.callId, (c: CallRecord) => {
    result = 'unknown_leg';
    const legs = c.emergency?.legs;
    if (!legs) return null;
    // The leg is the one the attempt in the URL owns. A recipient can have more than one leg (a
    // number that changed between attempts), so the recipient alone does not say which. A leg written
    // before attempt ids existed has none: then only a callback with none and the leg's own call id counts.
    const i = attempt
      ? legs.findIndex((l) => l.recipient === recipient && l.attemptId === attempt)
      : legs.findIndex((l) => l.recipient === recipient && !l.attemptId && l.providerCallId === sid);
    if (i < 0) {
      // A leg exists for this recipient but this callback is not for it: an earlier attempt's, or a stranger's.
      result = legs.some((l) => l.recipient === recipient) ? 'stale' : 'unknown_leg';
      return null;
    }
    const leg = legs[i]!;
    if (leg.providerCallId && leg.providerCallId !== sid) {
      result = 'stale';
      return null;
    }
    const next = advanceLeg(leg.providerCallId ? leg : { ...leg, providerCallId: sid }, outcome, at, params.ErrorCode);
    result = next === leg ? 'unchanged' : 'updated';
    if (next === leg) return null;
    return { ...c, emergency: { ...c.emergency!, legs: legs.map((l, n) => (n === i ? next : l)) } };
  });
  return result;
}

/**
 * Next-of-kin or AAC staff pressed a key on the alert call. `alertCallSid` is Twilio's id for that
 * alert call, so the press can be recorded against its leg.
 */
export async function handleEmergencyKeypress(deps: CallDeps, ids: CallIds, digits: string | undefined, alertCallSid?: string): Promise<string> {
  const [resident, first] = await Promise.all([deps.store.getResident(ids.residentId), deps.store.getCall(ids.residentId, ids.callId)]);
  const name = resident?.name ?? 'the resident';
  if (digits !== '1') {
    return `<Response>${renderSay(deps, `Please call ${name} or 995 for an SCDF ambulance as soon as possible. Goodbye.`)}<Hangup/></Response>`;
  }
  // Bounded, so a slow or contended write cannot hold up connecting the person who answered.
  if (first && alertCallSid) await withinMs(ACK_WRITE_MAX_MS, acknowledgeLeg(deps, ids, alertCallSid));
  // Decided on the call as it is now, not as it was before the wait.
  const call = await deps.store.getCall(ids.residentId, ids.callId);
  // The status callback for a call that is already in the stream can still be on its way, so
  // `scheduled` is accepted, but only for an emergency call that has its own Twilio id and has not ended.
  const open = call && !call.endedAt && (call.status === 'in_progress' || (call.status === 'scheduled' && !!call.emergency && !!call.providerCallId));
  if (!open) {
    return `<Response>${renderSay(deps, `${name}'s call has already ended. Please call ${name} directly or call 995 for an SCDF ambulance. Goodbye.`)}<Hangup/></Response>`;
  }
  return (
    `<Response>${renderSay(deps, `Connecting you to ${name} now.`)}` +
    '<Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="false" beep="false">' +
    `${escapeTwimlText(buildEmergencyRoomName(ids))}</Conference></Dial></Response>`
  );
}

const ACK_WRITE_MAX_MS = 1000;

/** Waits for `work` for at most `ms`; it keeps running after that, and its outcome is ignored. */
async function withinMs(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

/** Records that a person pressed 1 on this alert call. A failure here must not stop them being connected. */
async function acknowledgeLeg(deps: CallDeps, ids: CallIds, alertCallSid: string): Promise<void> {
  const at = deps.now().toISOString();
  try {
    await deps.store.updateCall(ids.residentId, ids.callId, (c) => {
      const legs = c.emergency?.legs;
      if (!legs?.some((l) => l.providerCallId === alertCallSid && !l.acknowledgedAt)) return null;
      return { ...c, emergency: { ...c.emergency!, legs: legs.map((l) => (l.providerCallId === alertCallSid && !l.acknowledgedAt ? { ...l, acknowledgedAt: at } : l)) } };
    });
  } catch {
    // Record-only.
  }
}
