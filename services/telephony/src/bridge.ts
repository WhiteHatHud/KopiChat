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
import { enqueuePreparedRetry, prepareCheckInRetry, type CallDeps } from './calls.js';
import { errorCode } from './errorCode.js';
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

/** The marker a call from before attempts gets as the predecessor of its first reservation. */
export const LEGACY_PREDECESSOR = 'legacy';

/**
 * Reserves the next attempt on a call record, or says why not. Pure: used inside the transactions
 * that write it, which the store may run more than once.
 */
function reserveOn(
  c: CallRecord,
  opts: { after?: string; reuseUnadmitted?: boolean },
  attemptId: string,
  reservedAt: string,
): { result: AttemptReservation; next: CallRecord | null } {
  if (c.status !== 'scheduled' && c.status !== 'in_progress') return { result: { kind: 'refused', reason: 'not_live' }, next: null };
  if (c.mediaExpiredAt) return { result: { kind: 'refused', reason: 'media_expired' }, next: null };
  const conn = c.connection;
  if (opts.after !== undefined && conn && conn.currentId !== opts.after) {
    return {
      result: conn.successorOf === opts.after ? { kind: 'reserved', attemptId: conn.currentId, attempts: conn.attempts } : { kind: 'superseded' },
      next: null,
    };
  }
  if (opts.reuseUnadmitted && conn && conn.attempts === 1 && !conn.admittedId) {
    return { result: { kind: 'reserved', attemptId: conn.currentId, attempts: conn.attempts }, next: null };
  }
  // A call from before attempts has only its admitted streams to go by.
  const used = conn?.attempts ?? c.streams ?? 0;
  if (used >= MAX_STREAMS) return { result: { kind: 'refused', reason: 'cap' }, next: null };
  return {
    result: { kind: 'reserved', attemptId, attempts: used + 1 },
    next: {
      ...c,
      connection: {
        attempts: used + 1,
        currentId: attemptId,
        ...(opts.after !== undefined ? { successorOf: opts.after } : {}),
        reservedAt,
        priorEnding: endingFingerprint(c.conversation),
      },
    },
  };
}

/**
 * Reserves the connection attempt a `<Connect>` is about to be rendered for (ADR 0008). The
 * reservation is counted at once, so an attempt that never reaches the gateway still uses one of
 * `MAX_STREAMS`. The write may be run again by the store; every flag is reset on each run.
 */
export async function reserveConnectionAttempt(
  deps: CallDeps,
  ids: CallIds,
  opts: { after?: string; reuseUnadmitted?: boolean } = {},
): Promise<AttemptReservation> {
  let result: AttemptReservation = { kind: 'refused', reason: 'not_live' };
  const attemptId = deps.newToken();
  await deps.store.updateCall(ids.residentId, ids.callId, (c) => {
    const r = reserveOn(c, opts, attemptId, deps.now().toISOString());
    result = r.result;
    return r.next;
  });
  return result;
}

/** Names an ending without relying on a clock comparison between services. */
function endingFingerprint(e: CallRecord['conversation']): string {
  return e ? `${e.at}|${e.endedBy}` : 'none';
}

const INTENTIONAL = (e: ConversationEnd) => e !== 'gateway_error' && e !== 'stream_dropped';

/**
 * This attempt's own ending, if it is on the record. An ending carries the attempt that wrote it. One
 * written by a gateway from before attempts carries none, and counts only if it is not the ending
 * that was already there when this attempt was reserved (compared by content, not by time, so skew
 * between the services' clocks cannot matter).
 */
function ownEnding(c: CallRecord, attemptId: string, conn: NonNullable<CallRecord['connection']>) {
  const e = c.conversation;
  if (!e) return undefined;
  if (e.attemptId !== undefined) return e.attemptId === attemptId ? e : undefined;
  return e.stream === undefined && endingFingerprint(e) !== (conn.priorEnding ?? 'none') ? e : undefined;
}

type Decision =
  | { kind: 'conference' }
  | { kind: 'hangup' }
  | { kind: 'connect'; attemptId: string }
  | { kind: 'apology'; down: boolean; retry: boolean };

/**
 * The whole after-stream decision, taken on one record inside one write (ADR 0008): an emergency
 * is bridged, a call that is over or an attempt left behind is hung up on, an intentional ending
 * hangs up, and only then is the next attempt reserved or the failure recorded. `resident` and
 * `down` were read before the write; nothing safety-critical depends on them going stale.
 */
function decideAfterStream(
  c: CallRecord,
  o: { attemptId?: string; residentOk: boolean; down: boolean; canStream: boolean; newId: string; now: string },
): { decision: Decision; next: CallRecord | null } {
  const out = (decision: Decision, next: CallRecord | null = null) => ({ decision, next });
  if (c.emergency) return out({ kind: 'conference' });
  if (c.status !== 'scheduled' && c.status !== 'in_progress') return out({ kind: 'hangup' });
  const conn = c.connection;
  let after: string | undefined;
  let repeated = false;
  let ended: ConversationEnd | undefined;
  if (conn && o.attemptId !== undefined) {
    if (conn.currentId === o.attemptId) {
      after = o.attemptId;
      ended = ownEnding(c, o.attemptId, conn)?.endedBy;
    } else if (conn.successorOf === o.attemptId) repeated = true;
    else return out({ kind: 'hangup' });
  } else if (conn) {
    // An unstamped request on a record that has attempts: only the replay of the one that moved a
    // call from before attempts onto them is answered.
    if (conn.successorOf !== LEGACY_PREDECESSOR) return out({ kind: 'hangup' });
    repeated = true;
  } else {
    // A call from before attempts: its ending can only be an unstamped one from an older gateway.
    after = LEGACY_PREDECESSOR;
    ended = c.conversation?.attemptId === undefined ? c.conversation?.endedBy : undefined;
  }
  if (!repeated && ended && INTENTIONAL(ended)) return out({ kind: 'hangup' });
  if (!o.residentOk) return out({ kind: 'hangup' });
  // The same answer as the request that reserved the successor, and nothing is written for it.
  if (repeated) return out({ kind: 'connect', attemptId: conn!.currentId });

  const apology = (down: boolean, retry: boolean) =>
    out(
      { kind: 'apology', down, retry: retry && !down },
      {
        ...c,
        failure: {
          ...(down ? { code: 'gateway_unavailable' } : {}),
          message: 'The conversation could not be continued (Voice Gateway unavailable)',
          retryable: retry && !down,
        },
      },
    );
  // Only the daily check-in has a next attempt. A staff-requested call is not retried.
  const retryable = c.attempt !== undefined && !!c.localDate;
  if (o.down) return apology(true, false);
  if (!o.canStream || c.mediaExpiredAt) return apology(false, retryable);
  const r = reserveOn(c, { ...(after !== undefined ? { after } : {}) }, o.newId, o.now);
  if (r.result.kind === 'reserved') return out({ kind: 'connect', attemptId: r.result.attemptId }, r.next);
  return r.result.kind === 'refused' && r.result.reason === 'cap' ? apology(false, retryable) : out({ kind: 'hangup' });
}

const TIMED_OUT = Symbol('timed out');

/** Waits for `work` for at most `ms`; the work carries on after that and its outcome is ignored. A rejection counts as not finishing. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  // A rejection is as unknown as a timeout: the caller treats both the same way.
  const out = await Promise.race([
    work.catch((): typeof TIMED_OUT => TIMED_OUT),
    new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), Math.max(1, ms)))),
  ]);
  clearTimeout(timer);
  return out;
}

const MAX_HANDLER_MS = 8000;

/**
 * Twilio requests this when the Voice Gateway closes the media stream. The gateway records why
 * the conversation ended before closing, so this decides the next step:
 * emergency -> bridge the senior into a conference with next-of-kin and AAC staff;
 * normal end -> hang up; gateway error or dropped stream -> reconnect (a few times), then apologize
 * and retry later.
 *
 * `attemptId` names the connection attempt (ADR 0008) this request follows. Only that attempt's own
 * ending decides, and the decision itself is one store write (`decideAfterStream`), so an ending or
 * an emergency that lands while this request reads the resident and the breaker is not missed.
 * A request without an attempt id (an older URL) is a call from before attempts.
 *
 * Every dependency is bounded by one deadline from entry (`MAX_HANDLER_MS`). If a read or the
 * decision does not finish in time the state is not known, and the senior is never hung up on for
 * that: the answer pauses and redirects to this same decision (`deferred` counts the redirects, at
 * most `MAX_DEFERRALS`), which finds an emergency, or a reservation that committed late, and acts on
 * it. Only after the last deferral is the senior told, without a promise, that the call cannot
 * continue, and nothing is queued. Work that was still running when a request gave up can land
 * afterwards (a failure record, a retry task); that is the cost of not waiting for it.
 *
 * A gateway the breaker has given up on skips the reconnections and the retry. The senior is on
 * the phone by then and has to be told something, so there is still an apology, but it no longer
 * promises a call back in a few minutes when nothing is going to call back.
 */
export const MAX_DEFERRALS = 2;

export async function handlePostStreamTwiml(deps: CallDeps, ids: CallIds, attemptId?: string, deferred = 0): Promise<string> {
  const mono = deps.monotonicMs ?? (() => performance.now());
  const deadline = mono() + (deps.afterStreamDeadlineMs ?? MAX_HANDLER_MS);
  const left = () => deadline - mono();
  const conference = () =>
    '<Response><Dial><Conference startConferenceOnEnter="false" endConferenceOnExit="true" beep="false" ' +
    `waitUrl="${escapeTwimlText(`${deps.config.publicBaseUrl}/twilio/hold?${query(ids)}`)}" waitMethod="POST">` +
    `${escapeTwimlText(buildEmergencyRoomName(ids))}</Conference></Dial></Response>`;
  // An unknown state is never answered with a hang-up while a deferral is left: an emergency that
  // committed meanwhile would be cut off. The request comes back to this decision, signed with the
  // rest of its URL, and only the last one gives up.
  // An emergency seen by any read, or by the transaction, outlives a stalled or failed commit: it
  // is kept here, and always wins.
  let emergencySeen = false;
  const uncertain = (): string =>
    emergencySeen
      ? conference()
      : deferred < MAX_DEFERRALS
      ? '<Response><Pause length="1"/><Redirect method="POST">' +
        escapeTwimlText(
          `${deps.config.publicBaseUrl}/twilio/after-stream?${query(ids)}${attemptId !== undefined ? `&attempt=${encodeURIComponent(attemptId)}` : ''}&deferred=${deferred + 1}`,
        ) +
        '</Redirect></Response>'
      : `<Response>${renderSay(deps, "I'm sorry, we're having a technical problem, so we can't talk right now. Goodbye.")}<Hangup/></Response>`;
  // A timeout and a rejection both leave the state unknown and are answered the same way; the
  // difference is only reported, so a permanent store failure is not mistaken for slowness.
  const bounded = async <T>(step: string, ms: number, work: Promise<T>, reason: 'store_error' | 'queue_error' = 'store_error'): Promise<T | typeof TIMED_OUT> => {
    let failure: { code: string } | undefined;
    const out = await within(
      ms,
      work.catch((e: unknown) => {
        failure = { code: errorCode(e) };
        throw e;
      }),
    );
    if (out === TIMED_OUT) {
      try {
        // Only the step, the reason and a code: a message can carry a phone number.
        deps.onDiagnostic?.(failure ? { reason, step, code: failure.code } : { reason: 'timeout', step });
      } catch {
        // A reporting hook must never change the answer.
      }
    }
    return out;
  };

  const first = await bounded('first_read', left(), deps.store.getCall(ids.residentId, ids.callId));
  if (first === TIMED_OUT) return uncertain();
  if (!first) return HANGUP;
  if (first.emergency) emergencySeen = true;
  let call: CallRecord = first;
  // Never limited, delayed or waited for.
  if (call.emergency) return conference();

  // Twilio can ask before the gateway's write lands. An attempt the gateway never admitted has
  // nothing to wait for beyond a moment for an admission in flight.
  const conn = call.connection;
  if (attemptId !== undefined && conn && conn.currentId === attemptId && !ownEnding(call, attemptId, conn)) {
    const admitted = conn.admittedId === attemptId;
    const budget = Math.min(admitted ? AFTER_STREAM_WAIT_MS : AFTER_STREAM_STEP_MS, left());
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const t0 = mono();
    for (let i = 0; i < AFTER_STREAM_MAX_READS; i++) {
      const remaining = budget - (mono() - t0);
      if (i > 0 && remaining < AFTER_STREAM_STEP_MS) break;
      await sleep(Math.min(AFTER_STREAM_STEP_MS, Math.max(1, remaining)));
      const again = await bounded('wait_read', Math.min(left(), Math.max(1, budget - (mono() - t0))), deps.store.getCall(ids.residentId, ids.callId));
      if (again === TIMED_OUT || !again) break;
      call = again;
      if (call.emergency) return conference();
      const c2 = call.connection;
      if (!c2 || c2.currentId !== attemptId || ownEnding(call, attemptId, c2) || !admitted) break;
    }
  }

  const resident = await bounded('resident', left(), deps.store.getResident(ids.residentId));
  if (resident === TIMED_OUT) return uncertain();
  const down = await bounded('breaker', left(), deps.store.getGatewayBreaker());
  if (down === TIMED_OUT) return uncertain();
  const residentOk = !!resident?.active && isCallConsentValid(resident.callConsent, call.consentRevision);
  const isDown = checkVoiceAvailability(down, deps.now(), deps.config.gateway) === 'down';
  const canStream = !!deps.config.voiceStreamUrl && !!call.streamToken;

  let decided: Decision | undefined;
  let notifySeen: () => void = () => {};
  let streamToken = call.streamToken;
  const newId = deps.newToken();
  const seen = new Promise<'seen'>((resolve) => (notifySeen = () => resolve('seen')));
  const written = await bounded(
    'decision',
    left(),
    Promise.race([seen, deps.store.updateCall(ids.residentId, ids.callId, (c) => {
      if (c.emergency) {
        emergencySeen = true;
        notifySeen();
      }
      const r = decideAfterStream(c, { ...(attemptId !== undefined ? { attemptId } : {}), residentOk, down: isDown, canStream, newId, now: deps.now().toISOString() });
      decided = r.decision;
      streamToken = c.streamToken;
      return r.next;
    })]),
  );
  if (emergencySeen) return conference();
  if (written === TIMED_OUT || written === 'seen' || !decided) return uncertain();
  const d: Decision = decided;
  const latest = written;

  switch (d.kind) {
    case 'conference':
      return conference();
    case 'hangup':
      return HANGUP;
    case 'connect':
      return renderMediaStreamTwiml({
        ...ids,
        streamUrl: deps.config.voiceStreamUrl!,
        streamToken: streamToken!,
        attemptId: d.attemptId,
        afterStreamUrl: `${deps.config.publicBaseUrl}/twilio/after-stream?${query(ids)}&attempt=${encodeURIComponent(d.attemptId)}`,
      });
    case 'apology': {
      // Authorised by the write that recorded the failure, and only for the call that write was about.
      // Reading the resident for the retry is a store step; only the queue call is a queue step.
      let queued = false;
      if (d.retry && latest.attempt !== undefined && !!latest.localDate) {
        const preparing = prepareCheckInRetry(deps, {
          residentId: ids.residentId,
          localDate: latest.localDate,
          attempt: latest.attempt,
          ...(latest.consentRevision ? { consentRevision: latest.consentRevision } : {}),
        });
        const retry = await bounded('retry_prepare', Math.max(1, left()), preparing);
        if (retry === TIMED_OUT) {
          // The read outlived the deadline. The caller is answered without a promise, but the retry is still
          // queued if the read resolves (one enqueue; nothing else is kept running).
          void preparing.then((late) => (late ? enqueuePreparedRetry(deps, late) : undefined)).catch(() => {});
        } else if (retry) {
          queued = (await bounded('retry_enqueue', Math.max(1, left()), enqueuePreparedRetry(deps, retry).then(() => true as const), 'queue_error')) === true;
        }
      }
      const text = d.down
        ? "I'm sorry, our system isn't working at the moment, so we can't talk today. Your care team can see that we could not reach you. Goodbye."
        : queued
          ? "I'm sorry, we're having a technical problem. We will call you back in a few minutes. Goodbye."
          : "I'm sorry, we're having a technical problem, so we can't talk right now. Your care team can see that the call did not work. Goodbye.";
      return `<Response>${renderSay(deps, text)}<Hangup/></Response>`;
    }
  }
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
