import { describe, expect, it } from 'vitest';
import { FOLLOW_ALERTS_MS, formatManualCallStatus, isManualCallActive, MAX_POLL_DELAY_MS, POLL_MS, pollDecision, runPollStep, type PollState, shouldKeepFollowing, type CallProgress } from '../src/callNow';

const p = (overrides: Partial<CallProgress>): CallProgress => ({
  id: '2026-10-01-now-1',
  status: 'requested',
  trigger: 'staff',
  requestedBy: 'staff-1',
  startedAt: '2026-10-01T03:00:00.000Z',
  endedAt: null,
  durationSec: null,
  endedBy: null,
  failureCode: null,
  ...overrides,
});

describe('following a call staff asked for', () => {
  it('keeps following until the call has ended', () => {
    expect(['requested', 'scheduled', 'in_progress'].every((s) => isManualCallActive(s as CallProgress['status']))).toBe(true);
    expect(['completed', 'no_answer', 'failed'].some((s) => isManualCallActive(s as CallProgress['status']))).toBe(false);
  });

  it('says where the call is', () => {
    expect(formatManualCallStatus(p({ status: 'scheduled' }), 'Auntie Mei')).toBe('Ringing Auntie Mei…');
    expect(formatManualCallStatus(p({ status: 'in_progress' }), 'Auntie Mei')).toBe('KopiChat is on the call with Auntie Mei.');
    expect(formatManualCallStatus(p({ status: 'no_answer' }), 'Auntie Mei')).toBe('Auntie Mei did not answer.');
    expect(formatManualCallStatus(p({ status: 'completed', durationSec: 185, endedBy: 'agent' }), 'Auntie Mei')).toContain('after 3:05');
  });

  it('says why a call was not made, and when it ended badly', () => {
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: 'budget_exhausted' }), 'Auntie Mei')).toContain('budget');
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: '21219' }), 'Auntie Mei')).toBe('The call could not be made.');
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: 'paused' }), 'Auntie Mei')).toContain('paused');
    expect(formatManualCallStatus(p({ status: 'failed', failureCode: 'not_placed' }), 'Auntie Mei')).toContain('You can ask again');
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'silent_after_greeting' }), 'Auntie Mei')).toContain('did not speak');
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'emergency' }), 'Auntie Mei')).toContain('emergency');
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'stream_dropped' }), 'Auntie Mei')).toBe('The call dropped because of a technical problem on our side.');
  });

  it('does not claim anyone joined an emergency call, and says when the senior is waiting for them', () => {
    expect(formatManualCallStatus(p({ status: 'in_progress', endedBy: 'emergency' }), 'Auntie Mei')).toBe(
      'Auntie Mei may need help now. KopiChat is alerting care contacts to join the call.',
    );
    expect(formatManualCallStatus(p({ status: 'completed', endedBy: 'emergency' }), 'Auntie Mei')).not.toMatch(/put through|connected/);
  });

  describe('emergency alert calls', () => {
    type Leg = NonNullable<CallProgress['emergencyLegs']>[number];
    const done = (emergencyLegs: CallProgress['emergencyLegs'], more: Partial<CallProgress> = {}) =>
      formatManualCallStatus(p({ status: 'completed', endedBy: 'emergency', emergencyLegs, ...more }), 'Auntie Mei');
    const leg = (role: Leg['role'], o: Partial<Leg> = {}): Leg => ({ role, outcome: 'ringing', answered: false, acknowledged: false, placed: true, settled: false, ...o });
    const neutral = 'KopiChat treated this call as an emergency. Open the case for alert details.';

    it('reads as the last recorded state, keeps answered and pressed 1 apart, and never says joined', () => {
      const text = done([leg('staff', { outcome: 'answered', answered: true }), leg('family')]);
      expect(text).toBe('KopiChat treated this call as an emergency and dialled care staff and next-of-kin. So far, 1 of 2 alert calls was answered. No press of 1 has been recorded.');
      expect(text).not.toMatch(/joined|acknowledged|to join|phoned|rang/);
    });

    it('says how many presses of 1 were recorded only when there were some', () => {
      expect(done([leg('staff', { answered: true, acknowledged: true }), leg('family', { answered: true })])).toContain('So far, 2 of 2 alert calls were answered. 1 press of 1 has been recorded.');
      expect(done([leg('staff', { answered: true, acknowledged: true }), leg('family', { answered: true, acknowledged: true })])).toContain('2 presses of 1 have been recorded.');
      expect(done([leg('staff', { answered: true, acknowledged: true })])).toContain('So far, 1 of 1 alert call was answered. 1 press of 1 has been recorded.');
      expect(done([leg('staff'), leg('family')])).toContain('0 of 2 alert calls were answered.');
      expect(done([leg('staff')])).toContain('0 of 1 alert call was answered.');
    });

    it('never reports a press of 1 on a call it counts as unanswered', () => {
      expect(done([leg('staff', { answered: false, acknowledged: true }), leg('family')])).toContain('1 of 2 alert calls was answered. 1 press of 1 has been recorded.');
    });

    it('names only the roles that were actually dialled', () => {
      const text = done([leg('staff', { answered: true }), leg('family', { placed: false, outcome: null, settled: true })]);
      expect(text).toContain('dialled care staff.');
      expect(text).toContain('1 of 1 alert call was answered');
      expect(text).not.toMatch(/next-of-kin/);
      expect(done([leg('staff', { placed: false, outcome: null }), leg('family')])).toContain('dialled next-of-kin.');
    });

    it('does not say anyone was dialled when no leg was', () => {
      expect(done([leg('staff', { placed: false, outcome: null }), leg('family', { placed: false, outcome: 'failed', settled: true })])).toBe(neutral);
    });

    it('does not claim anyone was alerted when there is no placement evidence: no legs, empty legs, or nobody rung', () => {
      expect(done(undefined)).toBe(neutral);
      expect(done([])).toBe(neutral);
      expect(done(undefined, { emergencyNobodyRung: true })).toBe(neutral);
    });

    it('does not promise an alert while the call is in progress and nobody could be dialled', () => {
      const text = formatManualCallStatus(p({ status: 'in_progress', endedBy: 'emergency', emergencyNobodyRung: true }), 'Auntie Mei');
      expect(text).toBe('Auntie Mei may need help now. KopiChat could not reach any care contact automatically; open the case.');
      expect(text).not.toMatch(/alerting|joining|to join/);
    });

    it('does not name who is being alerted before placement is known', () => {
      const text = formatManualCallStatus(p({ status: 'in_progress', endedBy: 'emergency' }), 'Auntie Mei');
      expect(text).toBe('Auntie Mei may need help now. KopiChat is alerting care contacts to join the call.');
    });
  });

  describe('when to stop following', () => {
    const ended = (legs: CallProgress['emergencyLegs'], more: Partial<CallProgress> = {}) => p({ status: 'completed', endedBy: 'emergency', emergencyLegs: legs, ...more });
    const ringing = { role: 'staff' as const, outcome: 'ringing', answered: false, acknowledged: false, placed: true, settled: false };
    const t0 = 1_000_000;

    it('follows an active call, and an ended one without alerts stops at once', () => {
      expect(shouldKeepFollowing(p({ status: 'in_progress' }), t0, null)).toBe(true);
      expect(shouldKeepFollowing(p({ status: 'completed', endedBy: 'agent' }), t0, t0)).toBe(false);
      expect(shouldKeepFollowing(ended(undefined, { endedBy: 'agent' }), t0, t0)).toBe(false);
    });

    it('keeps following an ended call while a leg is unsettled, for a bounded time', () => {
      expect(shouldKeepFollowing(ended([ringing]), t0 + 1000, t0)).toBe(true);
      expect(shouldKeepFollowing(ended([ringing]), t0 + FOLLOW_ALERTS_MS, t0)).toBe(false);
    });

    it('keeps following while a transfer holds a claim, or a retryable leg has not been dialled', () => {
      expect(shouldKeepFollowing(ended([{ ...ringing, placed: false, outcome: null }]), t0 + 1000, t0)).toBe(true);
    });

    it('keeps following, within the window, when the emergency is recorded but its legs are not yet', () => {
      expect(shouldKeepFollowing(ended(undefined), t0 + 1000, t0)).toBe(true);
      expect(shouldKeepFollowing(ended([]), t0 + 1000, t0)).toBe(true);
      expect(shouldKeepFollowing(ended(undefined), t0 + FOLLOW_ALERTS_MS, t0)).toBe(false);
      expect(shouldKeepFollowing(ended(undefined, { emergencyNobodyRung: true }), t0 + 1000, t0)).toBe(false);
    });

    it('stops once every leg has settled', () => {
      expect(shouldKeepFollowing(ended([{ ...ringing, outcome: 'completed', settled: true }]), t0 + 1000, t0)).toBe(false);
      expect(shouldKeepFollowing(ended([{ ...ringing, placed: false, outcome: null, settled: true }]), t0 + 1000, t0)).toBe(false);
    });
  });

  describe('in-progress emergency whose alert calls have all ended', () => {
    const live = (legs: CallProgress['emergencyLegs']) => formatManualCallStatus(p({ status: 'in_progress', endedBy: 'emergency', emergencyLegs: legs }), 'Auntie Mei');
    const l = (o: object) => ({ role: 'staff' as const, outcome: 'busy', answered: false, acknowledged: false, placed: true, settled: true, ...o });
    const alerting = 'Auntie Mei may need help now. KopiChat is alerting care contacts to join the call.';

    it('says the alert calls were not answered once every dialled leg has settled unanswered', () => {
      expect(live([l({}), l({ role: 'family', outcome: 'no_answer' })])).toBe('Auntie Mei may need help now. KopiChat’s alert calls were not answered; open the case.');
    });

    it('says nobody could be dialled when every leg ended without a dial', () => {
      expect(live([l({ placed: false, outcome: null })])).toBe('Auntie Mei may need help now. KopiChat could not reach any care contact automatically; open the case.');
    });

    it('reports the recorded outcome, not "alerting", once every leg has settled and some were answered', () => {
      expect(live([l({ outcome: 'completed', answered: true })])).toBe('Auntie Mei may need help now. So far, 1 of 1 alert call was answered. No press of 1 has been recorded.');
      expect(live([l({ outcome: 'completed', answered: true, acknowledged: true }), l({ role: 'family' })])).toBe(
        'Auntie Mei may need help now. So far, 1 of 2 alert calls was answered. 1 press of 1 has been recorded.',
      );
      expect(live([l({ outcome: 'completed', answered: true, acknowledged: true })])).not.toMatch(/alerting|joined/);
    });

    it('keeps the alerting text while a leg is unsettled, or legs are unknown', () => {
      expect(live([l({}), l({ role: 'family', outcome: 'ringing', settled: false })])).toBe(alerting);
      expect(live([l({ outcome: 'answered', answered: true, settled: false })])).toBe(alerting);
      expect(live(undefined)).toBe(alerting);
      expect(live([])).toBe(alerting);
    });
  });

  describe('each poll decision, when scheduling and when the timer fires', () => {
    const rung = [{ role: 'staff' as const, outcome: 'ringing', answered: false, acknowledged: false, placed: true, settled: false }];
    const ended = () => p({ status: 'completed', endedBy: 'emergency', emergencyLegs: rung });
    const st = (o: Partial<PollState> = {}): PollState => ({ last: null, terminalSince: null, errors: 0, ...o });

    it('starts the window the first time an ended call is seen, and never restarts it', () => {
      const first = pollDecision(st({ last: ended() }), 500);
      expect(first).toEqual({ keep: true, delayMs: POLL_MS, state: st({ last: ended(), terminalSince: 500 }) });
      expect(pollDecision(first.state, 500 + FOLLOW_ALERTS_MS - 1).keep).toBe(true);
      expect(pollDecision(first.state, 500 + FOLLOW_ALERTS_MS).keep).toBe(false);
    });

    it('backs off after repeated errors, up to a cap, and returns to the normal pace after one good response', () => {
      const delays = [0, 1, 2, 3, 4, 5, 6, 40].map((errors) => pollDecision(st({ last: p({ status: 'in_progress' }), errors }), 1).delayMs);
      expect(delays).toEqual([POLL_MS, POLL_MS, 6000, 12000, 24000, MAX_POLL_DELAY_MS, MAX_POLL_DELAY_MS, MAX_POLL_DELAY_MS]);
      expect(MAX_POLL_DELAY_MS).toBe(30_000);
    });

    it('never gives up on an active call or on one that has not loaded, so status recovers by itself', () => {
      expect(pollDecision(st({ errors: 500 }), 1).keep).toBe(true);
      expect(pollDecision(st({ last: p({ status: 'in_progress' }), errors: 500 }), 1).keep).toBe(true);
    });

    it('still ends the follow window of an ended call whatever the errors', () => {
      expect(pollDecision(st({ last: ended(), terminalSince: 0, errors: 9 }), FOLLOW_ALERTS_MS).keep).toBe(false);
    });
  });

  describe('one poll step', () => {
    const rung = [{ role: 'staff' as const, outcome: 'ringing', answered: false, acknowledged: false, placed: true, settled: false }];
    const endedAt0: PollState = { last: p({ status: 'completed', endedBy: 'emergency', emergencyLegs: rung }), terminalSince: 0, errors: 0 };
    const make = (o: { now?: () => number; cancelled?: () => boolean; tokenGate?: () => void } = {}) => {
      const requests: string[] = [];
      let clock = 0;
      const deps = {
        token: async () => {
          o.tokenGate?.();
          return 'tok';
        },
        request: async (t: string) => {
          requests.push(t);
          return p({ status: 'in_progress' });
        },
        now: o.now ?? (() => clock),
        isCancelled: o.cancelled ?? (() => false),
      };
      return { deps, requests, setClock: (n: number) => (clock = n) };
    };

    it('asks once and records the answer', async () => {
      const t = make();
      const r = await runPollStep(t.deps, { last: null, terminalSince: null, errors: 3 });
      expect(t.requests).toEqual(['tok']);
      expect(r).toMatchObject({ requested: true, progress: { status: 'in_progress' }, state: { errors: 0 } });
    });

    it('makes no request when the token arrives after the follow window has ended', async () => {
      const t = make();
      const r = await runPollStep({ ...t.deps, token: async () => { t.setClock(FOLLOW_ALERTS_MS + 5); return 'tok'; } }, endedAt0);
      expect(t.requests).toEqual([]);
      expect(r.requested).toBe(false);
    });

    it('makes no request when the button was cleaned up while the token was awaited', async () => {
      let cancelled = false;
      const t = make({ cancelled: () => cancelled, tokenGate: () => { cancelled = true; } });
      const r = await runPollStep(t.deps, { last: null, terminalSince: null, errors: 0 });
      expect(t.requests).toEqual([]);
      expect(r.requested).toBe(false);
    });

    it('counts a failed token or request as one error, and reports no progress', async () => {
      const t = make();
      const bad = await runPollStep({ ...t.deps, request: async () => { throw new Error('x'); } }, { last: null, terminalSince: null, errors: 1 });
      expect(bad).toMatchObject({ requested: true, progress: null, state: { errors: 2 } });
      const noToken = await runPollStep({ ...t.deps, token: async () => { throw new Error('x'); } }, { last: null, terminalSince: null, errors: 1 });
      expect(noToken).toMatchObject({ requested: false, progress: null, state: { errors: 2 } });
    });
  });
});
