import { describe, expect, it } from 'vitest';
import {
  ANSWER_WINDOW_DAYS,
  CYCLE_DAYS,
  FUNCTIONAL_DOMAIN_LABELS,
  ITEMS_PER_CALL,
  SCREEN_ITEMS,
  getCheckItem,
  latestValidAnswers,
  pickDailyCheckItems,
  resolveOptionIndex,
  rotationStartDate,
  summarizeFunctionalDomains,
  summarizeOverallFunction,
  tallyScaleScore,
  type FunctionalDomain,
  type ItemAnswer,
} from '../src/functionalCheck.js';

const START = '2026-01-01';

function answer(itemId: string, label: string, date = START): ItemAnswer {
  const item = getCheckItem(itemId);
  const option = resolveOptionIndex(item, label);
  if (option === null) throw new Error(`${itemId} has no option ${label}`);
  return { date, itemId, option };
}

describe('Singapore functional check-in items & rotation', () => {
  it('defines unique items with Singapore English phrasing and valid domains', () => {
    expect(new Set(SCREEN_ITEMS.map((i) => i.id)).size).toBe(SCREEN_ITEMS.length);
    for (const item of SCREEN_ITEMS) {
      expect(item.id).toMatch(/^[a-z0-9]+\.[a-z_]+$/);
      expect(FUNCTIONAL_DOMAIN_LABELS[item.domain]).toBeTruthy();
      expect(item.options.some((o) => o.risk)).toBe(true);
      expect(item.options.some((o) => !o.risk)).toBe(true);
    }
    expect(getCheckItem('aac.transport').text).toContain('bus or MRT');
    expect(getCheckItem('aac.banking').text).toContain('bank or ATM');
    expect(getCheckItem('aac.choking').text).toContain('kopi');
    expect(() => getCheckItem('uls3.nonsense')).toThrow('Unknown screening item');
  });

  it('rotates two items per day without pairing two sensitive questions', () => {
    const seen: string[] = [];
    for (let d = 0; d < CYCLE_DAYS; d += 1) {
      const date = new Date(Date.parse(`${START}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
      const items = pickDailyCheckItems(START, date);
      expect(items.length).toBeLessThanOrEqual(ITEMS_PER_CALL);
      expect(items.filter((i) => i.sensitive).length).toBeLessThanOrEqual(1);
      seen.push(...items.map((i) => i.id));
    }
    expect(seen).toEqual(SCREEN_ITEMS.map((i) => i.id));
    expect(CYCLE_DAYS % 7).not.toBe(0);
    expect(rotationStartDate(START, '2026-01-05')).toBe(START);
  });

  it('keeps newest answers within the active window', () => {
    const answers = [answer('aac.out_weekly', 'No', '2026-01-01'), answer('aac.out_weekly', 'Yes', '2026-01-05')];
    expect(latestValidAnswers(answers, '2026-01-06').get('aac.out_weekly')!.date).toBe('2026-01-05');
    const old = new Date(Date.parse(`${START}T00:00:00Z`) + ANSWER_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
    expect(latestValidAnswers([answer('aac.out_weekly', 'No', START)], old).size).toBe(0);
  });
});

describe('tallyScaleScore & domain summaries', () => {
  const status = (answers: ItemAnswer[], domain: FunctionalDomain) =>
    summarizeFunctionalDomains(answers, START).find((d) => d.domain === domain)!;

  it('scores ULS-3, PHQ-2, STEADI accurately and keeps partial FRAIL unread', () => {
    expect(
      tallyScaleScore(
        'ULS-3',
        [
          answer('uls3.companionship', 'Often'),
          answer('uls3.left_out', 'Some of the time'),
          answer('uls3.isolated', 'Some of the time'),
        ],
        START,
      ),
    ).toMatchObject({ score: 7, positive: true });

    expect(
      tallyScaleScore('PHQ-2', [answer('phq2.interest', 'Several days'), answer('phq2.down', 'More than half the days')], START),
    ).toMatchObject({ score: 3, positive: true });

    expect(
      tallyScaleScore(
        'STEADI',
        [answer('steadi.fall_year', 'No'), answer('steadi.unsteady', 'No'), answer('steadi.fall_fear', 'Yes')],
        START,
      ),
    ).toMatchObject({ score: 1, positive: true });

    expect(
      tallyScaleScore(
        'FRAIL',
        [answer('frail.fatigue', 'All or most of the time'), answer('frail.resistance', 'Yes'), answer('frail.ambulation', 'Yes')],
        START,
      ),
    ).toMatchObject({ score: 3, answered: 3, of: 5, askable: 3, positive: null });
  });

  it('summarizes functional domains and overall function', () => {
    expect(
      status(
        [answer('frail.resistance', 'Yes'), answer('frail.ambulation', 'Yes'), answer('steadi.fall_year', 'Yes')],
        'mobility',
      ),
    ).toMatchObject({ flagged: 3, meets: true });
    expect(status([answer('aac.weight_loss', 'Yes')], 'nutrition')).toMatchObject({ answered: 1, of: 2, missing: [12], meets: null });
    expect(status([answer('aac.out_weekly', 'No')], 'housebound')).toMatchObject({ flagged: 1, meets: true });
    expect(status([answer('aac.date', 'Yes')], 'cognition')).toMatchObject({ flagged: 1, meets: true });
    expect(status([answer('aac.shopping', 'No')], 'iadl')).toMatchObject({ flagged: 1, criterion: 0, meets: null });

    const flaggedTen = [
      answer('aac.transport', 'No'),
      answer('aac.shopping', 'No'),
      answer('aac.banking', 'No'),
      answer('aac.visit_friends', 'No'),
      answer('aac.advise', 'No'),
      answer('frail.resistance', 'Yes'),
      answer('frail.ambulation', 'Yes'),
      answer('steadi.fall_year', 'Yes'),
      answer('steadi.fall_fear', 'Yes'),
      answer('aac.weight_loss', 'Yes'),
    ];
    expect(summarizeOverallFunction(flaggedTen, START)).toMatchObject({ flagged: 10, meets: true });
    expect(summarizeOverallFunction(flaggedTen.slice(0, 9), START)).toMatchObject({ flagged: 9, meets: null });
  });
});
