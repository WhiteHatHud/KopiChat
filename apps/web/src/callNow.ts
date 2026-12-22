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
  emergencyLegs?: { role: 'staff' | 'family'; outcome: string | null; answered: boolean; acknowledged: boolean }[];
}

/** While a call is in one of these, the button keeps following it. */
export function isManualCallActive(status: CallProgress['status']): boolean {
  return status === 'requested' || status === 'scheduled' || status === 'in_progress';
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
        return `${name} may need help now. KopiChat is phoning AAC care staff and next-of-kin to join the call.`;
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
        if (p.emergencyLegs?.length) {
          // Picking up and pressing 1 are different facts: a voicemail picks up, and only a press is a person joining.
          const n = p.emergencyLegs.length;
          const answered = p.emergencyLegs.filter((leg) => leg.answered).length;
          const joined = p.emergencyLegs.filter((leg) => leg.acknowledged).length;
          const picked = `${answered} of ${n} alert ${n === 1 ? 'call was' : 'calls were'} answered`;
          const pressed = joined ? `${joined} pressed 1 to join` : 'nobody has pressed 1 to join';
          return `KopiChat treated this call as an emergency and phoned care staff and next-of-kin. ${picked}; ${pressed}.`;
        }
        return 'KopiChat treated this call as an emergency and phoned care staff and next-of-kin. Open the case to see who was alerted.';
      }
      if (p.endedBy === 'gateway_error' || p.endedBy === 'stream_dropped') return 'The call dropped because of a technical problem on our side.';
      if (p.endedBy === 'silent_after_greeting' || p.endedBy === 'stopped_responding') {
        return `The call connected, but ${name} did not speak with KopiChat.`;
      }
      return `Call ended${p.durationSec !== null ? ` after ${formatDurationSec(p.durationSec)}` : ''}. Its notes appear once it has been analyzed.`;
  }
}
