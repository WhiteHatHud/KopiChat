/** Six daily life domains shown on family summaries, plus practical needs and speech (staff-only). */
export const WELLBEING_DOMAINS = ['body', 'food', 'sleep', 'mood', 'social', 'activity', 'practical', 'speech'] as const;
export type WellbeingDomain = (typeof WELLBEING_DOMAINS)[number];

export const LIFE_DOMAINS = ['body', 'food', 'sleep', 'mood', 'social', 'activity'] as const satisfies readonly WellbeingDomain[];
export type LifeDomain = (typeof LIFE_DOMAINS)[number];

export type TagPolarity = 'positive' | 'concern';
export type TagAudience = 'family' | 'family_with_consent' | 'staff';
export type TagBasis = 'said' | 'inferred';
export type DomainState = 'good' | 'mixed' | 'concern' | 'unmentioned';

export interface WellbeingTagDef {
  id: string;
  domain: WellbeingDomain;
  polarity: TagPolarity;
  label: string;
  audience: TagAudience;
  hint?: string;
}

/** Curated tag taxonomy for Singapore senior check-ins. */
export const WELLBEING_TAGS = [
  { id: 'body.feeling_well', domain: 'body', polarity: 'positive', label: 'Feeling well', audience: 'family' },
  { id: 'body.energetic', domain: 'body', polarity: 'positive', label: 'Full of energy', audience: 'family' },
  { id: 'body.tired', domain: 'body', polarity: 'concern', label: 'Tired', audience: 'family' },
  { id: 'body.pain', domain: 'body', polarity: 'concern', label: 'Body pain or aches', audience: 'family', hint: 'body pain, joint aches, stiffness, soreness, or discomfort' },
  { id: 'body.unwell', domain: 'body', polarity: 'concern', label: 'Unwell (cold or flu)', audience: 'family' },
  { id: 'body.dizzy', domain: 'body', polarity: 'concern', label: 'Dizzy or giddy', audience: 'family' },
  { id: 'body.fall', domain: 'body', polarity: 'concern', label: 'Fall or near-fall', audience: 'family', hint: 'a fall or near-fall in the last few days that still troubles them' },
  { id: 'body.recovered_fall', domain: 'body', polarity: 'concern', label: 'Recent fall (recovered)', audience: 'family', hint: 'a fall in the last two weeks that they say they have recovered from' },

  { id: 'food.ate_well', domain: 'food', polarity: 'positive', label: 'Ate well', audience: 'family' },
  { id: 'food.cooked', domain: 'food', polarity: 'positive', label: 'Cooked a meal', audience: 'family' },
  { id: 'food.ate_little', domain: 'food', polarity: 'concern', label: 'Ate little', audience: 'family', hint: 'ate much less than usual or no appetite' },
  { id: 'food.skipped_meals', domain: 'food', polarity: 'concern', label: 'Skipped meals', audience: 'family', hint: 'missed meals; not a planned fast before a polyclinic blood test' },
  { id: 'food.low_fluids', domain: 'food', polarity: 'concern', label: 'Not drinking enough', audience: 'family', hint: 'has drunk little water, kopi, or tea' },

  { id: 'sleep.slept_well', domain: 'sleep', polarity: 'positive', label: 'Slept well', audience: 'family' },
  { id: 'sleep.slept_badly', domain: 'sleep', polarity: 'concern', label: 'Slept badly', audience: 'family' },
  { id: 'sleep.up_at_night', domain: 'sleep', polarity: 'concern', label: 'Up at night', audience: 'family' },

  { id: 'mood.cheerful', domain: 'mood', polarity: 'positive', label: 'Cheerful', audience: 'family_with_consent' },
  { id: 'mood.calm', domain: 'mood', polarity: 'positive', label: 'Calm', audience: 'family_with_consent' },
  { id: 'mood.looking_forward', domain: 'mood', polarity: 'positive', label: 'Looking forward to something', audience: 'family_with_consent' },
  { id: 'mood.low', domain: 'mood', polarity: 'concern', label: 'Feeling low', audience: 'family_with_consent' },
  { id: 'mood.worried', domain: 'mood', polarity: 'concern', label: 'Worried', audience: 'family_with_consent' },
  { id: 'mood.lonely', domain: 'mood', polarity: 'concern', label: 'Lonely', audience: 'family_with_consent' },
  { id: 'mood.irritable', domain: 'mood', polarity: 'concern', label: 'Irritable', audience: 'family_with_consent' },

  { id: 'social.family_contact', domain: 'social', polarity: 'positive', label: 'Talked with family', audience: 'family', hint: 'spoke with or saw a family member recently' },
  { id: 'social.saw_friends', domain: 'social', polarity: 'positive', label: 'Saw friends or neighbours', audience: 'family' },
  { id: 'social.had_visitor', domain: 'social', polarity: 'positive', label: 'Had a visitor', audience: 'family' },
  { id: 'social.no_contact', domain: 'social', polarity: 'concern', label: 'No contact for days', audience: 'family' },
  { id: 'social.missed_group', domain: 'social', polarity: 'concern', label: 'Missed AAC or regular group', audience: 'family' },

  { id: 'activity.went_out', domain: 'activity', polarity: 'positive', label: 'Went out', audience: 'family', hint: 'went out of the flat, e.g. kopitiam, wet market, polyclinic, AAC' },
  { id: 'activity.walk', domain: 'activity', polarity: 'positive', label: 'Went for a walk or exercise', audience: 'family' },
  { id: 'activity.gardening', domain: 'activity', polarity: 'positive', label: 'Gardening or plants', audience: 'family', hint: 'gardening or tending corridor/community garden plants' },
  { id: 'activity.hobby', domain: 'activity', polarity: 'positive', label: 'Enjoyed a hobby', audience: 'family' },
  { id: 'activity.stayed_in', domain: 'activity', polarity: 'concern', label: 'Stayed in all day', audience: 'family' },
  { id: 'activity.chores_hard', domain: 'activity', polarity: 'concern', label: 'Finding chores hard', audience: 'family', hint: 'struggling with housework, marketing bags, or cooking' },

  { id: 'practical.medication', domain: 'practical', polarity: 'concern', label: 'Medication question', audience: 'family_with_consent' },
  { id: 'practical.shopping', domain: 'practical', polarity: 'concern', label: 'Needs marketing help', audience: 'family_with_consent' },
  { id: 'practical.appointment', domain: 'practical', polarity: 'concern', label: 'Polyclinic or GP appointment soon', audience: 'family_with_consent' },
  { id: 'practical.home_problem', domain: 'practical', polarity: 'concern', label: 'Problem at home', audience: 'family_with_consent', hint: 'something broken or not working in the flat' },
  { id: 'practical.money_worry', domain: 'practical', polarity: 'concern', label: 'Scam or money worry', audience: 'family_with_consent' },

  { id: 'speech.as_usual', domain: 'speech', polarity: 'positive', label: 'Speech as usual', audience: 'staff', hint: 'only when speech is explicitly discussed as normal; never by default' },
  { id: 'speech.slower', domain: 'speech', polarity: 'concern', label: 'Slower speech', audience: 'staff', hint: 'senior notes words coming slowly or sentences trailing off unfinished' },
  { id: 'speech.hard_to_follow', domain: 'speech', polarity: 'concern', label: 'Harder to follow', audience: 'staff' },
  { id: 'speech.repeating', domain: 'speech', polarity: 'concern', label: 'Repeating themselves', audience: 'staff' },
] as const satisfies readonly WellbeingTagDef[];

export type WellbeingTagId = (typeof WELLBEING_TAGS)[number]['id'];
export const WELLBEING_TAG_IDS: readonly WellbeingTagId[] = WELLBEING_TAGS.map((t) => t.id);

export interface CallTag {
  id: WellbeingTagId;
  turn: number;
  basis: TagBasis;
  confidence: number;
}

export const DOMAIN_LABELS: Record<WellbeingDomain, string> = {
  body: 'Body',
  food: 'Food & drink',
  sleep: 'Sleep',
  mood: 'Mood',
  social: 'Social',
  activity: 'Activity',
  practical: 'Practical needs',
  speech: 'Speech',
};

const BY_ID: ReadonlyMap<string, WellbeingTagDef> = new Map(WELLBEING_TAGS.map((t) => [t.id, t]));

export function isWellnessTagCode(id: string): id is WellbeingTagId {
  return BY_ID.has(id);
}

export function getWellnessTag(id: WellbeingTagId): WellbeingTagDef {
  return BY_ID.get(id)!;
}

export function isNokShareableTag(id: WellbeingTagId): boolean {
  return getWellnessTag(id).audience === 'family';
}

export function rollupDomainMood(states: readonly DomainState[]): DomainState {
  const said = new Set(states.filter((s) => s !== 'unmentioned'));
  if (said.size === 0) return 'unmentioned';
  if (said.size === 1) return [...said][0]!;
  return 'mixed';
}

export function mapWellnessDomains(tagIds: readonly string[]): Record<WellbeingDomain, DomainState> {
  const polarities = new Map<WellbeingDomain, DomainState[]>();
  for (const id of tagIds) {
    const def = BY_ID.get(id);
    if (!def) continue;
    polarities.set(def.domain, [...(polarities.get(def.domain) ?? []), def.polarity === 'positive' ? 'good' : 'concern']);
  }
  return Object.fromEntries(WELLBEING_DOMAINS.map((d) => [d, rollupDomainMood(polarities.get(d) ?? [])])) as Record<WellbeingDomain, DomainState>;
}

export interface TagTrend {
  id: WellbeingTagId;
  last: number;
  previous: number;
  lastCalls: number;
  previousCalls: number;
  direction: 'more' | 'less' | 'same' | null;
}

export const MIN_TREND_CALLS = 3;

export function computeWellnessTrends(calls: readonly (readonly string[])[], window = 7): TagTrend[] {
  const recent = calls.slice(0, window);
  const before = calls.slice(window, window * 2);
  const count = (xs: readonly (readonly string[])[], id: string) => xs.filter((c) => c.includes(id)).length;
  const seen = new Set([...recent, ...before].flat().filter(isWellnessTagCode));
  const trends = [...seen].map((id): TagTrend => {
    const last = count(recent, id);
    const previous = count(before, id);
    const now = last / recent.length;
    const then = before.length ? previous / before.length : 0;
    return {
      id,
      last,
      previous,
      lastCalls: recent.length,
      previousCalls: before.length,
      direction: before.length < Math.min(MIN_TREND_CALLS, window) ? null : now > then ? 'more' : now < then ? 'less' : 'same',
    };
  });
  const order = (id: WellbeingTagId) => WELLBEING_TAG_IDS.indexOf(id);
  const concernFirst = (id: WellbeingTagId) => (getWellnessTag(id).polarity === 'concern' ? 0 : 1);
  return trends.sort((a, b) => b.last - a.last || concernFirst(a.id) - concernFirst(b.id) || b.previous - a.previous || order(a.id) - order(b.id));
}
