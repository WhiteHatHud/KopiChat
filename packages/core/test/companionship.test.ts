import { describe, expect, it } from 'vitest';
import {
  composeCompanionshipAlerts,
  evaluateCompanionship,
  formatCompanionshipMessage,
  shouldNotifyNokCompanionship,
  type CallSignal,
} from '../src/companionship.js';
import { CYCLE_DAYS, type ItemAnswer } from '../src/functionalCheck.js';

const ASOF = '2026-10-20';

const uls3 = (date: string, options: [number, number, number]): ItemAnswer[] => [
  { date, itemId: 'uls3.companionship', option: options[0] },
  { date, itemId: 'uls3.left_out', option: options[1] },
  { date, itemId: 'uls3.isolated', option: options[2] },
];

const back = (days: number) => new Date(Date.parse(`${ASOF}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const signal = (date: string, over: Partial<CallSignal> = {}): CallSignal => ({ date, tagIds: [], ...over });

describe('evaluateCompanionship', () => {
  it('evaluates ULS-3 completeness, thresholds, and worsening across rotations', () => {
    const partial = uls3(back(1), [2, 2, 2]).slice(0, 2);
    expect(evaluateCompanionship(partial, [], ASOF).status).toBe('incomplete');
    expect(evaluateCompanionship(uls3(back(1), [0, 0, 1]), [], ASOF)).toMatchObject({ status: 'settled', current: { score: 4 } });
    expect(evaluateCompanionship(uls3(back(1), [1, 1, 1]), [], ASOF)).toMatchObject({ status: 'lonely', current: { score: 6 } });

    const crossed = [...uls3(back(CYCLE_DAYS + 1), [0, 0, 1]), ...uls3(back(1), [2, 2, 2])];
    expect(evaluateCompanionship(crossed, [], ASOF).status).toBe('worsening');
    const climbed = [...uls3(back(CYCLE_DAYS + 1), [1, 1, 1]), ...uls3(back(1), [2, 2, 2])];
    expect(evaluateCompanionship(climbed, [], ASOF).status).toBe('worsening');
    const wobble = [...uls3(back(CYCLE_DAYS + 1), [1, 2, 2]), ...uls3(back(1), [2, 2, 2])];
    expect(evaluateCompanionship(wobble, [], ASOF).status).toBe('lonely');
    expect(evaluateCompanionship(uls3(back(CYCLE_DAYS * 2 + 1), [2, 2, 2]), [], ASOF).status).toBe('incomplete');
  });

  it('tracks conversation signals and callback requests without overruling the scale', () => {
    const lonelyCall = (date: string) => signal(date, { tagIds: ['mood.lonely'] });
    const a = evaluateCompanionship([], [lonelyCall(back(1)), lonelyCall(back(3)), signal(back(5), { tagIds: ['mood.cheerful'] })], ASOF);
    expect(a).toMatchObject({ calls: 3, callsWithSignal: 2, heardInCalls: true });
    expect(evaluateCompanionship([], [lonelyCall(back(1))], ASOF).heardInCalls).toBe(false);
    expect(evaluateCompanionship([], [signal(back(1), { askedForContact: true })], ASOF)).toMatchObject({ contactRequests: 1, heardInCalls: true });
    expect(evaluateCompanionship([], [signal(back(1), { tagIds: ['mood.low'] }), signal(back(2), { tagIds: ['mood.low'] })], ASOF).callsWithSignal).toBe(0);
    expect(evaluateCompanionship(uls3(back(1), [0, 0, 1]), [lonelyCall(back(1)), lonelyCall(back(2))], ASOF)).toMatchObject({
      status: 'settled',
      heardInCalls: true,
    });
  });

  it('notifies next-of-kin only on new or worsening companionship signals with KopiChat copy', () => {
    const assess = (answers: ItemAnswer[]) => evaluateCompanionship(answers, [], ASOF);
    expect(shouldNotifyNokCompanionship(assess(uls3(back(1), [2, 2, 2])))).toBe(true);
    expect(shouldNotifyNokCompanionship(assess([...uls3(back(CYCLE_DAYS + 1), [2, 2, 2]), ...uls3(back(1), [2, 2, 2])]))).toBe(false);
    expect(shouldNotifyNokCompanionship(assess([]))).toBe(false);

    const sms = formatCompanionshipMessage('Uncle Tan', 'https://kopichat.example/family', 'sms');
    expect(sms.body.length).toBeLessThanOrEqual(160);
    expect(sms.body).toContain('KopiChat');
    expect(sms.body).not.toMatch(/https?:|\d{5,}|UCLA|ULS|score|diagnos/i);

    const ctx = { residentId: 'res-1', preferredName: 'Uncle Tan', cycleStart: '2026-10-09', dashboardUrl: 'https://kopichat.example/family' };
    const msgs = composeCompanionshipAlerts(ctx, { sms: '+6591234567', email: 'nok@example.sg' });
    expect(msgs.map((m) => m.channel)).toEqual(['sms', 'email']);
    expect(composeCompanionshipAlerts(ctx, {})).toEqual([]);
  });
});
