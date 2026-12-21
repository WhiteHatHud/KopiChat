import { checkVoiceAvailability, isCallConsentValid } from '@kopichat/core';
import { isOrgVerifiedForOutreach, isTargetAddressPermitted, type EmergencyLeg, type Resident } from '@kopichat/store';
import { enqueueCheckInRetry, type CallDeps } from './calls.js';
import { escapeTwimlText, renderMediaStreamTwiml, TelephonyError } from './twilio.js';

/** Media streams per call: the first one plus reconnects after the gateway drops. */
export const MAX_STREAMS = 3;
export const ALERT_RING_TIMEOUT_SEC = 45;
export const EMERGENCY_TRANSFER_PATH = '/tasks/emergency-transfer';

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

/**
 * Twilio requests this when the Voice Gateway closes the media stream. The gateway records why
 * the conversation ended before closing, so this decides the next step:
 * emergency -> bridge the senior into a conference with next-of-kin and AAC staff;
 * normal end -> hang up; gateway error or dropped stream -> reconnect (a few times), then apologize
 * and retry later.
 *
 * A gateway the breaker has given up on skips the reconnections and the retry. The senior is on
 * the phone by then and has to be told something, so there is still an apology, but it no longer
 * promises a call back in a few minutes when nothing is going to call back.
 */
export async function handlePostStreamTwiml(deps: CallDeps, ids: CallIds): Promise<string> {
  const call = await deps.store.getCall(ids.residentId, ids.callId);
  if (!call) return HANGUP;
  if (call.emergency) {
    return (
      '<Response><Dial><Conference startConferenceOnEnter="false" endConferenceOnExit="true" beep="false" ' +
      `waitUrl="${escapeTwimlText(`${deps.config.publicBaseUrl}/twilio/hold?${query(ids)}`)}" waitMethod="POST">` +
      `${escapeTwimlText(buildEmergencyRoomName(ids))}</Conference></Dial></Response>`
    );
  }
  const ended = call.conversation?.endedBy;
  // An intentional ending hangs up. A failure, or a stream that just closed (ADR 0006), reconnects.
  if (ended && ended !== 'gateway_error' && ended !== 'stream_dropped') return HANGUP;

  const resident = await deps.store.getResident(ids.residentId);
  if (!resident?.active || !isCallConsentValid(resident.callConsent, call.consentRevision)) return HANGUP;

  // The gateway records what went wrong before closing the stream, so this reads a verdict about
  // this very call. Reconnecting into a fault that meets every session identically costs nine Live
  // sessions and three rings a day for one senior, all of them ending in the same apology.
  const down = checkVoiceAvailability(await deps.store.getGatewayBreaker(), deps.now(), deps.config.gateway) === 'down';

  if (!down && deps.config.voiceStreamUrl && call.streamToken && (call.streams ?? 0) < MAX_STREAMS) {
    return renderMediaStreamTwiml({
      ...ids,
      streamUrl: deps.config.voiceStreamUrl,
      streamToken: call.streamToken,
      afterStreamUrl: `${deps.config.publicBaseUrl}/twilio/after-stream?${query(ids)}`,
    });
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

export function collectEmergencyContacts(r: Resident): Omit<EmergencyLeg, 'providerCallId' | 'error'>[] {
  const out: Omit<EmergencyLeg, 'providerCallId' | 'error'>[] = [];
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
  const settled = new Set((call.emergency.legs ?? []).filter((l) => l.providerCallId || (l.error && !l.retryable)).map((l) => l.to));
  let retry = false;
  const results = await Promise.all(
    targets
      .filter((t) => !settled.has(t.to))
      .map(async (t): Promise<EmergencyLeg> => {
        // Kept as a leg, so staff can see who was not rung and why.
        if (!isTargetAddressPermitted(org, 'voice', t.to)) return { ...t, error: SANDBOX_LEG_REFUSED };
        try {
          const { providerCallId } = await deps.telephony.placeCall({
            to: t.to,
            from: deps.config.twilio.voiceFrom,
            twiml: renderEmergencyBridgeTwiml(deps, resident, ids),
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
  const updated = await deps.store.updateCall(ids.residentId, ids.callId, (c) => {
    const legs = [...(c.emergency!.legs ?? []).filter((l) => !results.some((r) => r.to === l.to)), ...results];
    const nobodyRung = !retry && !legs.some((l) => l.providerCallId);
    return { ...c, emergency: { ...c.emergency!, legs, ...(nobodyRung ? { nobodyRung } : {}) } };
  });
  const legs = updated.emergency!.legs!;
  return retry ? { outcome: 'retry_later', legs } : { outcome: 'placed', legs };
}

/** Next-of-kin or AAC staff answered the alert call. */
export async function handleEmergencyKeypress(deps: CallDeps, ids: CallIds, digits: string | undefined): Promise<string> {
  const [resident, call] = await Promise.all([deps.store.getResident(ids.residentId), deps.store.getCall(ids.residentId, ids.callId)]);
  const name = resident?.name ?? 'the resident';
  if (digits !== '1') {
    return `<Response>${renderSay(deps, `Please call ${name} or 995 for an SCDF ambulance as soon as possible. Goodbye.`)}<Hangup/></Response>`;
  }
  if (!call || call.status !== 'in_progress') {
    return `<Response>${renderSay(deps, `${name}'s call has already ended. Please call ${name} directly or call 995 for an SCDF ambulance. Goodbye.`)}<Hangup/></Response>`;
  }
  return (
    `<Response>${renderSay(deps, `Connecting you to ${name} now.`)}` +
    '<Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="false" beep="false">' +
    `${escapeTwimlText(buildEmergencyRoomName(ids))}</Conference></Dial></Response>`
  );
}
