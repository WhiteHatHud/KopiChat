/**
 * Validated functional check-in questions woven gently into KopiChat calls for Singapore AACs
 * and community nurses. Uses published English instruments (ULS-3, PHQ-2, FRAIL, STEADI) alongside
 * standardized functional daily-living prompts (AAC-check) covering seven ageing domains.
 *
 * Wording and response options are fixed verbatim so published cutoffs remain meaningful, and
 * KopiChat strictly flags areas for professional clinical review rather than issuing diagnoses.
 */

export type Instrument = 'ULS-3' | 'PHQ-2' | 'FRAIL' | 'STEADI' | 'AAC-check';

/** Seven functional ageing domains reviewed by Singapore AAC care teams and community nurses. */
export type FunctionalDomain = 'iadl' | 'mobility' | 'nutrition' | 'oral' | 'housebound' | 'cognition' | 'mood';

export interface ItemOption {
  label: string;
  score: number;
  risk: boolean;
}

export interface ScreenItem {
  id: string;
  instrument: Instrument;
  text: string;
  recall?: string;
  options: readonly ItemOption[];
  checkItem?: number;
  domain: FunctionalDomain;
  sensitive?: boolean;
}

const FREQUENCY: readonly ItemOption[] = [
  { label: 'Hardly ever or never', score: 1, risk: false },
  { label: 'Some of the time', score: 2, risk: false },
  { label: 'Often', score: 3, risk: true },
];

const PHQ: readonly ItemOption[] = [
  { label: 'Not at all', score: 0, risk: false },
  { label: 'Several days', score: 1, risk: false },
  { label: 'More than half the days', score: 2, risk: true },
  { label: 'Nearly every day', score: 3, risk: true },
];

const YES_IS_RISK: readonly ItemOption[] = [
  { label: 'Yes', score: 1, risk: true },
  { label: 'No', score: 0, risk: false },
];

const NO_IS_RISK: readonly ItemOption[] = [
  { label: 'Yes', score: 0, risk: false },
  { label: 'No', score: 1, risk: true },
];

const FRAIL_FATIGUE: readonly ItemOption[] = [
  { label: 'All or most of the time', score: 1, risk: true },
  { label: 'None or some of the time', score: 0, risk: false },
];

/** Ordered so consecutive pairs never place two sensitive questions in the same chat. */
export const SCREEN_ITEMS: readonly ScreenItem[] = [
  {
    id: 'uls3.companionship',
    instrument: 'ULS-3',
    text: 'How often do you feel that you lack companionship?',
    options: FREQUENCY,
    domain: 'mood',
    sensitive: true,
  },
  {
    id: 'aac.out_weekly',
    instrument: 'AAC-check',
    text: 'Do you go out of your flat at least once a week?',
    options: NO_IS_RISK,
    checkItem: 16,
    domain: 'housebound',
  },
  {
    id: 'uls3.left_out',
    instrument: 'ULS-3',
    text: 'How often do you feel left out?',
    options: FREQUENCY,
    domain: 'mood',
    sensitive: true,
  },
  {
    id: 'aac.chewing',
    instrument: 'AAC-check',
    text: 'Compared with six months ago, has it become harder to eat firm foods?',
    options: YES_IS_RISK,
    checkItem: 13,
    domain: 'oral',
  },
  {
    id: 'uls3.isolated',
    instrument: 'ULS-3',
    text: 'How often do you feel isolated from others?',
    options: FREQUENCY,
    domain: 'mood',
    sensitive: true,
  },
  {
    id: 'aac.choking',
    instrument: 'AAC-check',
    text: 'Do you ever choke on tea, kopi, soup or other drinks?',
    options: YES_IS_RISK,
    checkItem: 14,
    domain: 'oral',
  },
  {
    id: 'phq2.interest',
    instrument: 'PHQ-2',
    recall: 'Over the last two weeks, how often have you been bothered by',
    text: 'little interest or pleasure in doing things?',
    options: PHQ,
    checkItem: 22,
    domain: 'mood',
    sensitive: true,
  },
  {
    id: 'aac.out_less',
    instrument: 'AAC-check',
    text: 'Compared with last year, are you going out less often?',
    options: YES_IS_RISK,
    checkItem: 17,
    domain: 'housebound',
  },
  {
    id: 'phq2.down',
    instrument: 'PHQ-2',
    recall: 'Over the last two weeks, how often have you been bothered by',
    text: 'feeling down, depressed, or hopeless?',
    options: PHQ,
    checkItem: 21,
    domain: 'mood',
    sensitive: true,
  },
  {
    id: 'aac.dry_mouth',
    instrument: 'AAC-check',
    text: 'Does a dry mouth bother you?',
    options: YES_IS_RISK,
    checkItem: 15,
    domain: 'oral',
  },
  {
    id: 'frail.resistance',
    instrument: 'FRAIL',
    text: 'By yourself, and not using aids, do you have any difficulty walking up ten steps without resting?',
    options: YES_IS_RISK,
    checkItem: 6,
    domain: 'mobility',
  },
  {
    id: 'aac.repeating',
    instrument: 'AAC-check',
    text: 'Do people around you say that you ask the same thing over and over, or that you are forgetting things?',
    options: YES_IS_RISK,
    checkItem: 18,
    domain: 'cognition',
  },
  {
    id: 'frail.ambulation',
    instrument: 'FRAIL',
    text: 'By yourself, and not using aids, do you have any difficulty walking several hundred yards?',
    options: YES_IS_RISK,
    checkItem: 8,
    domain: 'mobility',
  },
  {
    id: 'aac.date',
    instrument: 'AAC-check',
    text: 'Are there times when you do not know what today\u2019s date is?',
    options: YES_IS_RISK,
    checkItem: 20,
    domain: 'cognition',
  },
  {
    id: 'frail.fatigue',
    instrument: 'FRAIL',
    recall: 'Thinking about the past four weeks,',
    text: 'how much of the time did you feel tired?',
    options: FRAIL_FATIGUE,
    checkItem: 25,
    domain: 'mood',
  },
  {
    id: 'aac.phone',
    instrument: 'AAC-check',
    text: 'Do you look up a phone number yourself and make the call?',
    options: NO_IS_RISK,
    checkItem: 19,
    domain: 'cognition',
  },
  {
    id: 'aac.weight_loss',
    instrument: 'AAC-check',
    text: 'In the last six months, have you lost two to three kilograms or more in weight?',
    options: YES_IS_RISK,
    checkItem: 11,
    domain: 'nutrition',
  },
  {
    id: 'aac.shopping',
    instrument: 'AAC-check',
    text: 'Do you do your own everyday marketing or grocery shopping?',
    options: NO_IS_RISK,
    checkItem: 2,
    domain: 'iadl',
  },
  {
    id: 'steadi.fall_year',
    instrument: 'STEADI',
    text: 'Have you fallen in the past year?',
    options: YES_IS_RISK,
    checkItem: 9,
    domain: 'mobility',
  },
  {
    id: 'aac.transport',
    instrument: 'AAC-check',
    text: 'Do you go out on your own by bus or MRT?',
    options: NO_IS_RISK,
    checkItem: 1,
    domain: 'iadl',
  },
  {
    id: 'steadi.fall_fear',
    instrument: 'STEADI',
    text: 'Do you worry about falling?',
    options: YES_IS_RISK,
    checkItem: 10,
    domain: 'mobility',
  },
  {
    id: 'aac.banking',
    instrument: 'AAC-check',
    text: 'Do you manage your own money at the bank or ATM?',
    options: NO_IS_RISK,
    checkItem: 3,
    domain: 'iadl',
  },
  {
    id: 'steadi.unsteady',
    instrument: 'STEADI',
    text: 'Do you feel unsteady when standing or walking?',
    options: YES_IS_RISK,
    domain: 'mobility',
  },
  {
    id: 'aac.visit_friends',
    instrument: 'AAC-check',
    text: 'Do you visit friends or neighbours at their homes?',
    options: NO_IS_RISK,
    checkItem: 4,
    domain: 'iadl',
  },
  {
    id: 'steadi.chair',
    instrument: 'STEADI',
    recall: 'Tell me whether this is true for you:',
    text: 'I need to push with my hands to stand up from a chair.',
    options: YES_IS_RISK,
    checkItem: 7,
    domain: 'mobility',
  },
  {
    id: 'aac.advise',
    instrument: 'AAC-check',
    text: 'Do family or friends come to you for advice?',
    options: NO_IS_RISK,
    checkItem: 5,
    domain: 'iadl',
  },
] as const;

const BY_ID = new Map(SCREEN_ITEMS.map((i) => [i.id, i]));

export function getCheckItem(id: string): ScreenItem {
  const item = BY_ID.get(id);
  if (!item) throw new Error(`Unknown screening item: ${id}`);
  return item;
}

export const ANSWER_LABELS: readonly string[] = [
  ...new Set(SCREEN_ITEMS.flatMap((i) => i.options.map((o) => o.label))),
];

export function resolveOptionIndex(item: ScreenItem, label: string): number | null {
  const wanted = label.trim().toLowerCase();
  const index = item.options.findIndex((o) => o.label.toLowerCase() === wanted);
  return index < 0 ? null : index;
}

export const ITEMS_PER_CALL = 2;
export const CYCLE_DAYS = Math.ceil(SCREEN_ITEMS.length / ITEMS_PER_CALL);

const DAY_MS = 86_400_000;

function dayNum(date: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Invalid date: ${date}`);
  const t = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(t)) throw new Error(`Invalid date: ${date}`);
  return Math.round(t / DAY_MS);
}

export function pickDailyCheckItems(serviceStart: string, localDate: string): ScreenItem[] {
  const day = dayNum(localDate) - dayNum(serviceStart);
  const slot = ((day % CYCLE_DAYS) + CYCLE_DAYS) % CYCLE_DAYS;
  return SCREEN_ITEMS.slice(slot * ITEMS_PER_CALL, slot * ITEMS_PER_CALL + ITEMS_PER_CALL);
}

export function rotationStartDate(serviceStart: string, localDate: string): string {
  const day = dayNum(localDate) - dayNum(serviceStart);
  const slot = ((day % CYCLE_DAYS) + CYCLE_DAYS) % CYCLE_DAYS;
  return new Date((dayNum(localDate) - slot) * DAY_MS).toISOString().slice(0, 10);
}

export interface ItemAnswer {
  date: string;
  itemId: string;
  option: number;
}

export const ANSWER_WINDOW_DAYS = CYCLE_DAYS * 2;

export function latestValidAnswers(answers: readonly ItemAnswer[], asOf: string): Map<string, ItemAnswer> {
  const cutoff = dayNum(asOf) - ANSWER_WINDOW_DAYS;
  const latest = new Map<string, ItemAnswer>();
  for (const a of answers) {
    const day = dayNum(a.date);
    if (!BY_ID.has(a.itemId) || day <= cutoff || day > dayNum(asOf)) continue;
    const prev = latest.get(a.itemId);
    if (!prev || a.date > prev.date) latest.set(a.itemId, a);
  }
  return latest;
}

export type ScorableInstrument = 'ULS-3' | 'PHQ-2' | 'FRAIL' | 'STEADI';

export interface InstrumentScore {
  instrument: ScorableInstrument;
  score: number;
  answered: number;
  of: number;
  askable: number;
  cutoff: number;
  positive: boolean | null;
}

const SCALE_THRESHOLDS: Record<ScorableInstrument, { items: string[]; atLeast: number; of: number }> = {
  'ULS-3': { items: ['uls3.companionship', 'uls3.left_out', 'uls3.isolated'], atLeast: 6, of: 3 },
  'PHQ-2': { items: ['phq2.interest', 'phq2.down'], atLeast: 3, of: 2 },
  FRAIL: { items: ['frail.fatigue', 'frail.resistance', 'frail.ambulation'], atLeast: 3, of: 5 },
  STEADI: { items: ['steadi.fall_year', 'steadi.unsteady', 'steadi.fall_fear'], atLeast: 1, of: 3 },
};

export function tallyScaleScore(instrument: ScorableInstrument, answers: readonly ItemAnswer[], asOf: string): InstrumentScore {
  const cutoff = SCALE_THRESHOLDS[instrument];
  const current = latestValidAnswers(answers, asOf);
  let score = 0;
  let answered = 0;
  for (const id of cutoff.items) {
    const a = current.get(id);
    if (!a) continue;
    const option = getCheckItem(id).options[a.option];
    if (!option) continue;
    score += option.score;
    answered += 1;
  }
  const complete = answered === cutoff.of;
  return {
    instrument,
    score,
    answered,
    of: cutoff.of,
    askable: cutoff.items.length,
    cutoff: cutoff.atLeast,
    positive: complete ? score >= cutoff.atLeast : null,
  };
}

const DOMAIN_CRITERIA: Record<FunctionalDomain, { items: number[]; atLeast: number }> = {
  iadl: { items: [1, 2, 3, 4, 5], atLeast: 0 },
  mobility: { items: [6, 7, 8, 9, 10], atLeast: 3 },
  nutrition: { items: [11, 12], atLeast: 2 },
  oral: { items: [13, 14, 15], atLeast: 2 },
  housebound: { items: [16], atLeast: 1 },
  cognition: { items: [18, 19, 20], atLeast: 1 },
  mood: { items: [21, 22, 23, 24, 25], atLeast: 2 },
};

export const FUNCTIONAL_DOMAIN_LABELS: Record<FunctionalDomain, string> = {
  iadl: 'Everyday activities',
  mobility: 'Moving about',
  nutrition: 'Nutrition',
  oral: 'Eating and swallowing',
  housebound: 'Getting out',
  cognition: 'Memory',
  mood: 'Spirits',
};

export interface DomainStatus {
  domain: FunctionalDomain;
  answered: number;
  of: number;
  flagged: number;
  missing: number[];
  criterion: number;
  meets: boolean | null;
}

const ASKABLE_BY_NUMBER = new Map<number, string>(
  SCREEN_ITEMS.filter((i) => i.checkItem !== undefined).map((i) => [i.checkItem!, i.id]),
);

export function summarizeFunctionalDomains(answers: readonly ItemAnswer[], asOf: string): DomainStatus[] {
  const current = latestValidAnswers(answers, asOf);
  return (Object.keys(DOMAIN_CRITERIA) as FunctionalDomain[]).map((domain) => {
    const rule = DOMAIN_CRITERIA[domain];
    const missing: number[] = [];
    let answered = 0;
    let flagged = 0;
    for (const n of rule.items) {
      const id = ASKABLE_BY_NUMBER.get(n);
      if (!id) {
        missing.push(n);
        continue;
      }
      const a = current.get(id);
      if (!a) continue;
      const option = getCheckItem(id).options[a.option];
      if (!option) continue;
      answered += 1;
      if (option.risk) flagged += 1;
    }
    const unanswered = rule.items.length - answered;
    const meets =
      rule.atLeast === 0 ? null : flagged >= rule.atLeast ? true : flagged + unanswered < rule.atLeast ? false : null;
    return { domain, answered, of: rule.items.length, flagged, missing, criterion: rule.atLeast, meets };
  });
}

export const OVERALL_FUNCTION_RULE = { items: 20, atLeast: 10 };

export interface OverallStatus {
  answered: number;
  of: number;
  flagged: number;
  meets: boolean | null;
}

export function summarizeOverallFunction(answers: readonly ItemAnswer[], asOf: string): OverallStatus {
  const current = latestValidAnswers(answers, asOf);
  let answered = 0;
  let flagged = 0;
  for (let n = 1; n <= OVERALL_FUNCTION_RULE.items; n += 1) {
    const id = ASKABLE_BY_NUMBER.get(n);
    if (!id) continue;
    const a = current.get(id);
    if (!a) continue;
    const option = getCheckItem(id).options[a.option];
    if (!option) continue;
    answered += 1;
    if (option.risk) flagged += 1;
  }
  const unanswered = OVERALL_FUNCTION_RULE.items - answered;
  const meets =
    flagged >= OVERALL_FUNCTION_RULE.atLeast ? true : flagged + unanswered < OVERALL_FUNCTION_RULE.atLeast ? false : null;
  return { answered, of: OVERALL_FUNCTION_RULE.items, flagged, meets };
}
