import { describe, expect, it } from 'vitest';
import {
  DOMAIN_LABELS,
  LIFE_DOMAINS,
  WELLBEING_DOMAINS,
  WELLBEING_TAG_IDS,
  WELLBEING_TAGS,
  computeWellnessTrends,
  getWellnessTag,
  isNokShareableTag,
  isWellnessTagCode,
  mapWellnessDomains,
  rollupDomainMood,
} from '../src/wellnessTags.js';

describe('wellness tag taxonomy', () => {
  it('has unique domain-prefixed ids and clean English labels', () => {
    expect(new Set(WELLBEING_TAG_IDS).size).toBe(WELLBEING_TAGS.length);
    for (const t of WELLBEING_TAGS) {
      expect(t.id).toMatch(new RegExp(`^${t.domain}\\.[a-z_]+$`));
      expect(t.label.trim()).not.toBe('');
    }
    for (const d of WELLBEING_DOMAINS) {
      expect(WELLBEING_TAGS.some((t) => t.domain === d)).toBe(true);
      expect(DOMAIN_LABELS[d]).toBeTruthy();
    }
    expect(LIFE_DOMAINS).toEqual(['body', 'food', 'sleep', 'mood', 'social', 'activity']);
  });

  it('enforces family vs staff audience boundaries', () => {
    expect(isNokShareableTag('food.ate_little')).toBe(true);
    expect(isNokShareableTag('body.pain')).toBe(true);
    expect(isNokShareableTag('mood.lonely')).toBe(false);
    expect(isNokShareableTag('practical.money_worry')).toBe(false);
    expect(isNokShareableTag('speech.slower')).toBe(false);
    expect(isWellnessTagCode('food.ate_little')).toBe(true);
    expect(isWellnessTagCode('__proto__')).toBe(false);
    expect(getWellnessTag('body.recovered_fall').label).toContain('recovered');
  });

  it('maps domain states and computes tag trends accurately', () => {
    expect(mapWellnessDomains(['food.ate_little', 'body.tired', 'body.feeling_well', 'sleep.slept_well', 'unknown.tag'])).toEqual({
      body: 'mixed',
      food: 'concern',
      sleep: 'good',
      mood: 'unmentioned',
      social: 'unmentioned',
      activity: 'unmentioned',
      practical: 'unmentioned',
      speech: 'unmentioned',
    });
    expect(rollupDomainMood(['good', 'concern'])).toBe('mixed');
    expect(rollupDomainMood([])).toBe('unmentioned');

    const calls = (n: number, ids: string[]) => Array.from({ length: n }, () => ids);
    const recent = [...calls(4, ['food.ate_little', 'activity.stayed_in']), ...calls(3, ['activity.gardening'])];
    const before = [...calls(1, ['food.ate_little']), ...calls(5, ['activity.gardening']), ...calls(1, ['activity.gardening'])];
    const t = computeWellnessTrends([...recent, ...before]);
    expect(t[0]).toMatchObject({ id: 'food.ate_little', last: 4, previous: 1, direction: 'more' });
    expect(computeWellnessTrends([])).toEqual([]);
  });
});
