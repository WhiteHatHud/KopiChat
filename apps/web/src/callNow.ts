import { formatDurationSec } from './format';

/** One call's progress as the API reports it. */
export interface CallProgress {
  id: string;
  status: 'requested' | 'scheduled' | 'in_progress' | 'completed' | 'no_answer' | 'failed';
  trigger: 'staff' | null;
  requestedBy: string | null;
  startedAt: string;
  endedAt: string | null;
  durationSec: number | null;
  endedBy: string | null;
  failureCode: string | null;
  /** Staff only. `placed`: a call was actually made; `settled`: nothing more is expected from the leg. No identifiers. */
  /** The transfer found nobody to dial. */
  emergencyNobodyRung?: boolean;
  emergencyLegs?: { role: 'staff' | 'family'; outcome: string | null; answered: boolean; acknowledged: boolean; placed: boolean; settled: boolean }[];
}

/** While a call is in one of these, the button keeps following it. */
export function isManualCallActive(status: CallProgress['status']): boolean {
  return status === 'requested' || status === 'scheduled' || status === 'in_progress';
}

/**
 * After the senior's call has ended, alert calls may still be dialled, ring, or record a press of 1.
 * This is a best-effort window, not a guarantee: the 45 s ring timeout (`ALERT_RING_TIMEOUT_SEC`,
 * services/telephony/src/bridge.ts) does not bound how long the transfer task takes to be delivered,
 * retried, or to have its callbacks written. A later press of 1 may only show after reopening the page.
 */
export const FOLLOW_ALERTS_MS = 120_000;

/** An ended emergency whose alerts may still change: legs not yet written, or one not settled. */
function alertsMayChange(p: CallProgress): boolean {
  if (p.endedBy !== 'emergency') return false;
  if (!p.emergencyLegs?.length) return !p.emergencyNobodyRung;
  return p.emergencyLegs.some((leg) => !leg.settled);
}

/** Whether to poll again. `terminalSince` is a monotonic time (performance.now) when the call was first seen ended. */
export function shouldKeepFollowing(p: CallProgress, nowMs: number, terminalSince: number | null): boolean {
  if (isManualCallActive(p.status)) return true;
  if (terminalSince === null || !alertsMayChange(p)) return false;
  return nowMs - terminalSince < FOLLOW_ALERTS_MS;
}

/** The normal gap between requests. */
export const POLL_MS = 3000;
/** The longest gap after repeated errors; polling never gives up on a call that may still be active. */
export const MAX_POLL_DELAY_MS = 30_000;

export interface PollState {
  /** The newest good response, or null before any. */
  last: CallProgress | null;
  /** performance.now() when the call was first seen ended. */
  terminalSince: number | null;
  /** Failed requests in a row; a good response resets it. */
  errors: number;
}

/** The gap before the next request: the normal pace for a blip, then doubling to the cap while errors continue. */
function backoffMs(errors: number): number {
  return errors <= 1 ? POLL_MS : Math.min(POLL_MS * 2 ** (errors - 1), MAX_POLL_DELAY_MS);
}

/**
 * One decision, taken when the next request is scheduled and again when its timer fires. An error is
 * judged on the last good response. Errors slow the polling down (`backoffMs`) but never stop it for a
 * call that is, or may be, active, so the status recovers once the service does; an ended call is
 * followed only inside `FOLLOW_ALERTS_MS`.
 */
export function pollDecision(s: PollState, nowMs: number): { keep: boolean; delayMs: number; state: PollState } {
  const delayMs = backoffMs(s.errors);
  if (!s.last) return { keep: true, delayMs, state: s };
  const terminalSince = s.terminalSince ?? (isManualCallActive(s.last.status) ? null : nowMs);
  return { keep: shouldKeepFollowing(s.last, nowMs, terminalSince), delayMs, state: { ...s, terminalSince } };
}

export interface PollStepDeps<T> {
  token: () => Promise<T>;
  request: (token: T) => Promise<CallProgress>;
  /** A monotonic clock (performance.now). */
  now: () => number;
  /** True once the button has been cleaned up. */
  isCancelled: () => boolean;
}

/**
 * One request, with the decision taken again after the token wait, because that wait can outlast the
 * follow window or the button. No request is sent if the window has ended or the button is gone.
 * `progress` is the new good response, or null.
 */
export async function runPollStep<T>(deps: PollStepDeps<T>, state: PollState): Promise<{ state: PollState; progress: CallProgress | null; requested: boolean }> {
  let token: T;
  try {
    token = await deps.token();
  } catch {
    return { state: { ...state, errors: state.errors + 1 }, progress: null, requested: false };
  }
  if (deps.isCancelled()) return { state, progress: null, requested: false };
  const d = pollDecision(state, deps.now());
  if (!d.keep) return { state: d.state, progress: null, requested: false };
  try {
    const progress = await deps.request(token);
    return { state: { ...d.state, last: progress, errors: 0 }, progress, requested: true };
  } catch {
    return { state: { ...d.state, errors: d.state.errors + 1 }, progress: null, requested: true };
  }
}

const NOT_PLACED: Record<string, string> = {
  budget_exhausted: "This month's AI budget is used up, so the call was not made.",
  gateway_unavailable: "KopiChat's conversations are not working at the moment, so the call was not made.",
  line_busy: 'Another call to them was already under way, so this one was not made.',
  paused: 'Calls were paused for them before KopiChat could call, so the call was not made.',
  consent_required: 'They have not agreed to calls from KopiChat, so the call was not made.',
  organization_unverified: 'KopiChat has not verified your organization yet, so the call was not made.',
  synthetic: 'This is a demo senior, so KopiChat does not call them.',
  destination_not_allowed: 'Their number is not one of this demo organization’s test phones, so the call was not made.',
  not_placed: 'The call did not start within a few minutes. You can ask again.',
};

/** The recorded state of the dialled alert calls. A press of 1 is a keypress, never a confirmed join. */
function alertCounts(dialled: readonly NonNullable<CallProgress['emergencyLegs']>[number][]): string {
  const n = dialled.length;
  const pressed = dialled.filter((leg) => leg.acknowledged).length;
  const answered = dialled.filter((leg) => leg.answered || leg.acknowledged).length;
  const presses = pressed === 0 ? 'No press of 1 has been recorded.' : pressed === 1 ? '1 press of 1 has been recorded.' : `${pressed} presses of 1 have been recorded.`;
  return `So far, ${answered} of ${n} alert ${n === 1 ? 'call' : 'calls'} ${n === 1 || answered === 1 ? 'was' : 'were'} answered. ${presses}`;
}

/** What the button says about the call, in a sentence AAC staff can act on. */
export function formatManualCallStatus(p: CallProgress, name: string): string {
  switch (p.status) {
    case 'requested':
      return `KopiChat will call ${name} in a moment.`;
    case 'scheduled':
      return `Ringing ${name}…`;
    case 'in_progress':
      // The conversation has ended as an emergency and the senior is on hold for the live bridge.
      if (p.endedBy === 'emergency') {
        if (p.emergencyNobodyRung) return `${name} may need help now. KopiChat could not reach any care contact automatically; open the case.`;
        const legs = p.emergencyLegs;
        if (legs?.length && legs.every((leg) => leg.settled)) {
          // Every alert call has ended, so nothing more is on its way: say what was recorded, never that someone is being alerted.
          const dialled = legs.filter((leg) => leg.placed);
          if (!dialled.length) return `${name} may need help now. KopiChat could not reach any care contact automatically; open the case.`;
          if (!dialled.some((leg) => leg.answered || leg.acknowledged)) return `${name} may need help now. KopiChat’s alert calls were not answered; open the case.`;
          return `${name} may need help now. ${alertCounts(dialled)}`;
        }
        return `${name} may need help now. KopiChat is alerting care contacts to join the call.`;
      }
      return `KopiChat is on the call with ${name}.`;
    case 'no_answer':
      return `${name} did not answer.`;
    case 'failed': {
      const reason = p.failureCode ? NOT_PLACED[p.failureCode] : undefined;
      return reason ?? 'The call could not be made.';
    }
    case 'completed':
      if (p.endedBy === 'emergency') {
        // Only calls KopiChat dialled count, and the legs can still change, so this is the last recorded state.
        // Nothing is said about who was alerted without evidence of a dial (no legs, or nobody to dial).
        const dialled = p.emergencyLegs?.filter((leg) => leg.placed) ?? [];
        if (!dialled.length) return 'KopiChat treated this call as an emergency. Open the case for alert details.';
        const who = [dialled.some((l) => l.role === 'staff') && 'care staff', dialled.some((l) => l.role === 'family') && 'next-of-kin'].filter(Boolean).join(' and ');
        return `KopiChat treated this call as an emergency and dialled ${who}. ${alertCounts(dialled)}`;
      }
      if (p.endedBy === 'gateway_error' || p.endedBy === 'stream_dropped') return 'The call dropped because of a technical problem on our side.';
      if (p.endedBy === 'silent_after_greeting' || p.endedBy === 'stopped_responding') {
        return `The call connected, but ${name} did not speak with KopiChat.`;
      }
      return `Call ended${p.durationSec !== null ? ` after ${formatDurationSec(p.durationSec)}` : ''}. Its notes appear once it has been analyzed.`;
  }
}
