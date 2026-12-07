import {
  analyzeStereoVoiceTiming,
  decodePcmWav,
  movingLexicalRatio,
  pickDailyCheckItems,
  SCREEN_ITEMS,
  splitSpeechWords,
  type Turn,
} from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { pearson, renderReport, summarise, type CallResult, type PersonInfo } from '../eval/metrics.js';
import { mixCall, stereoWav, trimSilence, type Clip } from '../eval/mix.js';
import {
  BASELINE_CALL_DAYS,
  CALL_DAYS,
  changeStrength,
  countByKind,
  effectsFor,
  generateScenario,
  PEOPLE,
  RECENT_CALL_DAYS,
  rng,
  SERVICE_STARTED_AT,
} from '../eval/scenario.js';
import { contract, HABITS, heard, MAX_PAUSE_MS, withElderSpeech } from '../eval/elder-speech.js';
import { DEMO_PEOPLE, demoCall, demoProfile } from '../eval/demo-call.js';
import { asLiveTranscript } from '../eval/live-transcript.js';
import { askItem, checkAnswers, describeCheck, REPLIES, withSetQuestions, type AskedItem } from '../eval/set-questions.js';
import { pauseMark, synthesisInput, withoutPauses } from '../eval/tts.js';

const RATE = 8000;

function repairsIn(spoken: string): number {
  const words = withoutPauses(spoken).toLowerCase().split(/\s+/);
  return words.filter((w, i) => w.endsWith('-') || (i > 0 && w.replace(/[,.]$/, '') === words[i - 1])).length;
}

const pausesIn = (spoken: string) => [...spoken.matchAll(/\[pause:(\d+)ms\]/g)].map((m) => Number(m[1]));

function tone(ms: number): Int16Array {
  const n = Math.round((ms * RATE) / 1000);
  return Int16Array.from({ length: n }, (_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / RATE)));
}

describe('synthetic scenario', () => {
  it('is deterministic for a seed and differs between seeds', () => {
    expect(generateScenario(11)).toEqual(generateScenario(11));
    expect(JSON.stringify(generateScenario(12))).not.toEqual(JSON.stringify(generateScenario(11)));
  });

  it('has 5 stable and 5 changing people with 10 baseline and 5 recent calls each', () => {
    const s = generateScenario(1);
    expect(s.people).toHaveLength(10);
    expect(s.people.filter((p) => p.profile.expected === 'none')).toHaveLength(5);
    expect(BASELINE_CALL_DAYS).toHaveLength(10);
    expect(RECENT_CALL_DAYS).toEqual([28, 29, 30, 31, 32]);
    for (const p of s.people) {
      expect(p.calls.map((c) => c.day)).toEqual(CALL_DAYS);
      for (const c of p.calls) {
        const resident = c.turns.filter((t) => t.speaker === 'resident');
        expect(resident).toHaveLength(5);
        expect(splitSpeechWords(resident.map((t) => t.text).join(' ')).length).toBeGreaterThan(90);
        expect(Date.parse(c.startedAt) - Date.parse(SERVICE_STARTED_AT)).toBe(c.day * 86_400_000 + 3_600_000);
      }
    }
  });

  it('limits people and calls for a smoke run', () => {
    const s = generateScenario(1, { people: 2, calls: 3 });
    expect(s.people.map((p) => p.calls.length)).toEqual([3, 3]);
  });

  it('only changes behaviour after the baseline window', () => {
    expect(changeStrength(27)).toBe(0);
    expect(changeStrength(28)).toBeCloseTo(0.7);
    expect(changeStrength(32)).toBe(1);
    expect(effectsFor('slower', 1).gapFactor).toBeCloseTo(1.85);
    expect(effectsFor('repairs', 1).repairFactor).toBe(3);
    expect(effectsFor('vocabulary', 0)).toEqual(effectsFor('none', 1));
    const s = generateScenario(3);
    for (const p of s.people) for (const c of p.calls) if (c.day < 28) expect(c.strength).toBe(0);
  });

  it('keeps the clean text as the transcript and records every inserted disfluency', () => {
    const s = generateScenario(5);
    let total = 0;
    for (const p of s.people) {
      for (const c of p.calls) {
        for (const d of c.disfluencies) expect(c.turns[d.turn]!.speaker).toBe('resident');
        const extra = c.turns.reduce((a, t) => a + splitSpeechWords(t.spoken).length - splitSpeechWords(t.text).length, 0);
        const expectedExtra = c.disfluencies.reduce((a, d) => a + (d.kind === 'correction' ? 2 : 1), 0);
        expect(extra).toBe(expectedExtra);
        for (const t of c.turns.filter((x) => x.speaker === 'agent')) expect(t.spoken).toBe(t.text);
        total += c.disfluencies.length;
      }
    }
    expect(total).toBeGreaterThan(100);
  });

  it('gives the hesitant speaker more disfluencies, the changing speaker more after day 28 and the cold call a mention', () => {
    const s = generateScenario(2026);
    const rate = (id: string, days: (d: number) => boolean) => {
      const calls = s.people.find((p) => p.profile.id === id)!.calls.filter((c) => days(c.day));
      return calls.reduce((a, c) => a + c.disfluencies.length, 0) / calls.length;
    };
    expect(rate('syn-s3', () => true)).toBeGreaterThan(2 * rate('syn-s1', () => true));
    expect(rate('syn-c2', (d) => d >= 28)).toBeGreaterThan(2 * rate('syn-c2', (d) => d < 28));
    const cold = s.people.find((p) => p.profile.id === 'syn-s4')!.calls.find((c) => c.day === 30)!;
    expect(cold.condition).toBe('cold');
    expect(cold.turns.map((t) => t.text).join(' ')).toMatch(/cold/);
  });

  it('makes slower people pause longer after the change', () => {
    const s = generateScenario(2026);
    const c1 = s.people.find((p) => p.profile.id === 'syn-c1')!;
    const gaps = (days: (d: number) => boolean) =>
      c1.calls.filter((c) => days(c.day)).flatMap((c) => c.turns.filter((t) => t.speaker === 'resident').map((t) => t.gapBeforeMs));
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
    expect(mean(gaps((d) => d >= 30)) / mean(gaps((d) => d < 28))).toBeGreaterThan(1.5);
  });

  it('counts disfluencies by kind and has a stable PRNG', () => {
    expect(countByKind([{ kind: 'filler' }, { kind: 'filler' }, { kind: 'correction' }])).toEqual({ filler: 2, repetition: 0, false_start: 0, correction: 1 });
    const a = rng(42);
    const b = rng(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(PEOPLE.every((p) => /^syn-/.test(p.id))).toBe(true);
  });
});

describe('demo set questions', () => {
  const people = generateScenario(2026).people;
  const edith = people.find((p) => p.profile.id === 'syn-c1')!;
  const walter = people.find((p) => p.profile.id === 'syn-c2')!;
  const byId = (id: string) => SCREEN_ITEMS.find((i) => i.id === id)!;
  const allAsked = people.flatMap((person) =>
    person.calls.map((c) => {
      const date = new Date(Date.parse('2026-06-01') + c.day * 86_400_000).toISOString().slice(0, 10);
      return { person, ...withSetQuestions(2026, c, person.profile, pickDailyCheckItems('2026-06-01', date)) };
    }),
  );

  it('has a reply for every set question, on one of its own answers', () => {
    expect(Object.keys(REPLIES).sort()).toEqual(SCREEN_ITEMS.map((i) => i.id).sort());
    for (const item of SCREEN_ITEMS) {
      const reply = REPLIES[item.id]!;
      expect(item.options[reply.option]).toBeDefined();
      if (reply.alt) expect(reply.alt.option).not.toBe(reply.option);
      if (reply.alt) expect(item.options[reply.alt.option]).toBeDefined();
    }
  });

  it('asks the item in its own words and reads out its answers', () => {
    expect(askItem(byId('aac.date'))).toBe('Are there times when you do not know what today’s date is? Yes or no?');
    expect(askItem(byId('uls3.left_out'))).toBe('How often do you feel left out? Would you say Hardly ever or never, some of the time, or often?');
    expect(askItem(byId('phq2.down'))).toBe(
      'Over the last two weeks, how often have you been bothered by feeling down, depressed, or hopeless? Would you say Not at all, several days, more than half the days, or nearly every day?',
    );
  });

  it('puts the questions before the goodbye and points at the reply that answers each', () => {
    const scripted = edith.calls.find((c) => c.day === 32)!;
    const items = pickDailyCheckItems('2026-06-01', '2026-07-03');
    const { call, asked } = withSetQuestions(2026, scripted, edith.profile, items);
    expect(call.turns.slice(0, scripted.turns.length - 1)).toEqual(scripted.turns.slice(0, -1));
    expect(call.turns.at(-1)).toEqual(scripted.turns.at(-1));
    expect(asked.map((a) => a.itemId)).toEqual(items.map((i) => i.id));
    for (const a of asked) {
      expect(call.turns[a.turn]!.speaker).toBe('resident');
      expect(call.turns[a.turn - 1]!.text).toContain(askItem(byId(a.itemId)));
    }
    expect(withSetQuestions(2026, scripted, edith.profile, items)).toEqual({ call, asked });
    expect(withSetQuestions(2026, scripted, edith.profile, [])).toEqual({ call: scripted, asked: [] });
  });

  it('words the same answer differently from call to call, short hedges aside', () => {
    for (const { profile } of people) {
      const replies = allAsked
        .filter(({ person }) => person.profile.id === profile.id)
        .flatMap(({ call, asked }) => asked.filter((a) => a.option !== null && a.kind !== 'hedged').map((a) => call.turns[a.turn]!.text));
      expect(new Set(replies).size, profile.id).toBe(replies.length);
    }
  });

  it('mixes in every kind of reply, declining only sensitive questions and barging in only on yes-or-no ones', () => {
    const asked = allAsked.flatMap((x) => x.asked);
    expect(new Set(asked.map((a) => a.kind))).toEqual(new Set(['plain', 'around', 'hedged', 'aside', 'pardon', 'unsettled', 'declined']));
    for (const a of asked) {
      if (a.kind === 'declined') expect(byId(a.itemId).sensitive).toBe(true);
      expect(a.option === null).toBe(a.kind === 'unsettled' || a.kind === 'declined');
      if (a.alt) expect(a.option).toBe(REPLIES[a.itemId]!.alt!.option);
    }
    const bargedIn = allAsked.flatMap(({ call, asked }) => asked.filter((a) => a.bargedIn).map((a) => ({ a, turn: call.turns[a.turn]! })));
    expect(bargedIn.length).toBeGreaterThan(0);
    for (const { a, turn } of bargedIn) {
      expect(byId(a.itemId).options).toHaveLength(2);
      expect(turn.interrupts).toBe(true);
      expect(turn.gapBeforeMs).toBeLessThan(0);
    }
    expect(asked.some((a) => a.alt)).toBe(true);
  });

  it('answers after the person’s usual pause in that call', () => {
    for (const { call, asked } of allAsked.filter(({ person }) => person.profile.id === 'syn-c1')) {
      const own = call.turns.slice(0, -1 - asked.length * 2).filter((t) => t.speaker === 'resident').map((t) => t.gapBeforeMs).sort((a, b) => a - b);
      const median = own[Math.floor(own.length / 2)]!;
      for (const a of asked.filter((x) => !x.bargedIn)) {
        expect(call.turns[a.turn]!.gapBeforeMs / median).toBeGreaterThan(0.9);
        expect(call.turns[a.turn]!.gapBeforeMs / median).toBeLessThan(1.11);
      }
    }
  });

  it('adds self-repairs to replies once a repair change has set in', () => {
    const perReply = (days: (d: number) => boolean) => {
      const turns = allAsked
        .filter(({ person, call }) => person.profile.id === 'syn-c2' && days(call.day))
        .flatMap(({ call, asked }) => asked.map((a) => call.turns[a.turn]!));
      return turns.reduce((n, t) => n + repairsIn(t.spoken), 0) / turns.length;
    };
    expect(perReply((d) => d >= 30)).toBeGreaterThan(1.5);
    expect(perReply((d) => d < 28)).toBeLessThan(0.3);
    expect(walter.profile.change).toBe('repairs');
  });

  it('says the replies in the person’s own way, with pauses only in what is synthesised', () => {
    for (const { person, call, asked } of allAsked) {
      for (const a of asked) {
        const t = call.turns[a.turn]!;
        expect(t.text).not.toMatch(/\[pause|\b(um|er)\b/);
        expect(t.speakingRate).toBeGreaterThan(0.7 * person.profile.speakingRate);
      }
    }
    const pardons = allAsked.flatMap(({ person, call, asked }) =>
      asked.filter((a) => a.kind === 'pardon').map((a) => ({ id: person.profile.id, text: call.turns[a.turn - 2]!.text })),
    );
    for (const { id, text } of pardons) expect(HABITS[id]!.pardons).toContain(withoutPauses(text));
  });

  it('checks the review’s answers and the clips against where each reply really is', () => {
    const asked = (kind: AskedItem['kind'], option: number | null): AskedItem => ({ itemId: 'aac.date', kind, option, alt: false, bargedIn: false, turn: 1 });
    const truth: Turn[] = [
      { speaker: 'agent', text: 'q', startMs: 0, endMs: 4_000 },
      { speaker: 'resident', text: 'a', startMs: 5_500, endMs: 8_000 },
    ];
    const answer = (option: number) => [{ date: '2026-07-03', itemId: 'aac.date', option }];
    const clip = (startMs: number) => [{ itemId: 'aac.date', answer: 'No', startMs, endMs: startMs + 3_000, quote: 'a' }];
    const outcome = (a: AskedItem, answers: ReturnType<typeof answer> | [], clips: ReturnType<typeof clip> | []) => checkAnswers([a], truth, answers, clips)[0]!;
    expect(outcome(asked('plain', 1), answer(1), clip(4_500)).outcome).toBe('clip on the answer');
    expect(outcome(asked('plain', 1), answer(1), clip(12_000))).toMatchObject({ outcome: 'clip elsewhere', offByMs: 6_500 });
    expect(outcome(asked('plain', 1), answer(1), []).outcome).toBe('no clip');
    expect(outcome(asked('plain', 1), answer(0), clip(4_500)).outcome).toBe('wrong answer');
    expect(outcome(asked('plain', 1), [], []).outcome).toBe('not picked up');
    expect(outcome(asked('unsettled', null), [], []).outcome).toBe('rightly left out');
    expect(outcome(asked('declined', null), answer(1), []).outcome).toBe('recorded though unsettled');
    expect(describeCheck({ asked: { ...asked('hedged', 1), bargedIn: true }, outcome: 'clip elsewhere', offByMs: -7_250 })).toBe(
      'aac.date [hedged, barged in]: clip elsewhere (-7.3 s from it)',
    );
  });
});

describe('demo residents’ way of speaking', () => {
  const people = generateScenario(2026).people;
  const spoken = (id: string) => people.find((p) => p.profile.id === id)!.calls.map((c) => ({ c, said: withElderSpeech(2026, c, PEOPLE.find((p) => p.id === id)!) }));
  const replies = (id: string, days: (d: number) => boolean) => spoken(id).filter(({ c }) => days(c.day)).flatMap(({ said }) => said.turns.filter((t) => t.speaker === 'resident'));
  const words = (ts: { text: string }[]) => ts.reduce((n, t) => n + splitSpeechWords(t.text).length, 0);

  it('contracts as people speak and leaves the fillers out of the transcript', () => {
    expect(contract('I am sure it is fine, I do not know. Yes, it is. It has been warm, and I have been out.')).toBe(
      'I’m sure it’s fine, I don’t know. Yes, it is. It’s been warm, and I’ve been out.',
    );
    expect(heard('Oh, um, I went to the, er, the park. Um, she said hello.')).toBe('Oh, I went to the, the park. She said hello.');
  });

  it('keeps KopiChat’s lines, the timing and the call as they were, and is deterministic', () => {
    for (const { c, said } of spoken('syn-c1')) {
      expect(withElderSpeech(2026, c, PEOPLE.find((p) => p.id === 'syn-c1')!)).toEqual(said);
      expect(said.turns.map((t) => [t.speaker, t.gapBeforeMs])).toEqual(c.turns.map((t) => [t.speaker, t.gapBeforeMs]));
      said.turns.forEach((t, i) => {
        if (t.speaker === 'agent') expect(t).toEqual(c.turns[i]);
        else expect(t.text).not.toMatch(/\[pause|\b(um|uh|er)\b|\w- /);
      });
    }
    expect(generateScenario(2026)).toEqual(generateScenario(2026));
  });

  it('pauses within turns only after punctuation, never long enough to end an answer clip', () => {
    for (const p of PEOPLE) {
      const ts = replies(p.id, () => true);
      for (const t of ts) {
        expect(t.spoken).not.toMatch(/(^|[^,.?!]) \[pause:/);
        expect(t.spoken).not.toMatch(/(^|[,.?!] )([^ ,.?!]+ ){0,1}[^ ,.?!]+, \[pause:/);
      }
      const ps = ts.flatMap((t) => pausesIn(t.spoken));
      expect(ps.length).toBeGreaterThan(0);
      expect(Math.max(...ps)).toBeLessThanOrEqual(MAX_PAUSE_MS);
    }
  });

  it('makes the slower speaker pause more often and for longer and speak more slowly, and keeps stable people as they were', () => {
    const stats = (ids: string | string[], days: (d: number) => boolean) => {
      const ts = [ids].flat().flatMap((id) => replies(id, days));
      const ps = ts.flatMap((t) => pausesIn(t.spoken));
      return { per100: (ps.length / words(ts)) * 100, meanMs: ps.reduce((a, b) => a + b, 0) / ps.length, rate: ts.reduce((a, t) => a + t.speakingRate!, 0) / ts.length };
    };
    const [before, after] = [stats('syn-c1', (d) => d < 28), stats('syn-c1', (d) => d >= 30)];
    expect(after.per100 / before.per100).toBeGreaterThan(1.4);
    expect(after.meanMs / before.meanMs).toBeGreaterThan(1.3);
    expect(after.rate).toBeLessThan(0.95 * before.rate);
    const stable = PEOPLE.filter((p) => p.change === 'none').map((p) => p.id);
    const [usual, recent] = [stats(stable, (d) => d < 28), stats(stable, (d) => d >= 28)];
    expect(recent.per100 / usual.per100).toBeGreaterThan(0.75);
    expect(recent.per100 / usual.per100).toBeLessThan(1.33);
    expect(Math.abs(recent.meanMs / usual.meanMs - 1)).toBeLessThan(0.15);
    expect(Math.abs(recent.rate / usual.rate - 1)).toBeLessThan(0.03);
  });

  it('gives the repair speaker more restarts after the change', () => {
    const perWord = (days: (d: number) => boolean) => {
      const ts = replies('syn-c2', days);
      return ts.reduce((n, t) => n + repairsIn(t.spoken), 0) / words(ts);
    };
    expect(perWord((d) => d >= 30)).toBeGreaterThan(2 * perWord((d) => d < 28));
  });

  it('uses each person’s own phrases, not opening two replies in a row the same way or telling a story twice in a call', () => {
    for (const p of PEOPLE) {
      const habits = HABITS[p.id]!;
      expect(habits.stories.length).toBeGreaterThan(1);
      for (const x of [...habits.openers, ...habits.closers]) expect(x).not.toMatch(/\b(yes|no|now|not)\b/i);
      let opened = 0;
      let stories = 0;
      for (const { c, said } of spoken(p.id)) {
        const ts = said.turns.filter((t) => t.speaker === 'resident');
        const scripted = c.turns.filter((t) => t.speaker === 'resident');
        const longestFirst = [...habits.openers].sort((a, b) => b.length - a.length);
        const openers = ts.map((t, i) => (contract(scripted[i]!.text).slice(0, 4) === t.text.slice(0, 4) ? null : (longestFirst.find((o) => t.text.startsWith(`${o} `)) ?? null)));
        openers.forEach((o, i) => {
          if (o) opened++;
          if (o && i) expect(o, `${said.id} reply ${i}`).not.toBe(openers[i - 1]);
        });
        const told = habits.stories.filter((s) => ts.some((t) => t.text.includes(s.slice(5, 40))));
        stories += told.length;
        for (const s of told) expect(ts.filter((t) => t.text.includes(s.slice(5, 40)))).toHaveLength(1);
      }
      expect(opened, p.id).toBeGreaterThan(20);
      expect(stories, p.id).toBeGreaterThan(3);
    }
  });

  it('does not repeat a closer or a story in the set questions that the conversation already used', () => {
    for (const p of PEOPLE) {
      const { closers, stories } = HABITS[p.id]!;
      for (const { c, said } of spoken(p.id)) {
        const date = new Date(Date.parse('2026-06-01') + c.day * 86_400_000).toISOString().slice(0, 10);
        const { call } = withSetQuestions(2026, said, p, pickDailyCheckItems('2026-06-01', date));
        const text = call.turns.filter((t) => t.speaker === 'resident').map((t) => t.text).join(' ');
        for (const x of [...closers, ...stories]) expect(text.split(x.slice(1)).length - 1, `${call.id}: ${x}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('synthesises pauses as SSML breaks and anything else as plain text', () => {
    expect(synthesisInput('Fish & chips.')).toEqual({ text: 'Fish & chips.' });
    expect(synthesisInput(`Well, ${pauseMark(640)} fish & chips.`)).toEqual({ ssml: '<speak>Well, <break time="640ms"/> fish &amp; chips.</speak>' });
    expect(withoutPauses(`Well, ${pauseMark(640)} fish.`)).toBe('Well, fish.');
  });
});

describe('demo calls', () => {
  const calls = (id: string) => {
    const p = PEOPLE.find((x) => x.id === id)!;
    return CALL_DAYS.map((day) => ({ day, ...demoCall(2026, p, day, '2026-06-01', new Date(Date.parse('2026-06-01') + day * 86_400_000).toISOString().slice(0, 10)) }));
  };

  it('go as a live call does: KopiChat says it is an AI and that the call is recorded, then asks how they feel and what they have eaten', () => {
    for (const { call } of calls('syn-s1')) {
      const agent = call.turns.filter((t) => t.speaker === 'agent').map((t) => t.text);
      expect(agent[0]).toMatch(/^Good morning Margaret, this is KopiChat, an AI assistant .*The call is recorded/);
      expect(agent[0]).toMatch(/feeling/);
      expect(agent[1]).toMatch(/eat|breakfast/);
    }
    expect(generateScenario(2026).people[0]!.calls[0]!.turns[0]!.text).toMatch(/^Good morning Margaret, this is KopiChat calling for our daily chat\./);
  });

  it('give Edith both changes the demo narrates, slower answers and more restarts, and leave the others and the I3 Edith as they are', () => {
    expect(demoProfile(PEOPLE.find((p) => p.id === 'syn-c1')!)).toMatchObject({ change: 'slower_repairs', expectedFeatures: ['responseLatencyMs', 'repairRate'] });
    expect(PEOPLE.find((p) => p.id === 'syn-c1')!.change).toBe('slower');
    for (const p of PEOPLE.filter((x) => x.id !== 'syn-c1')) expect(demoProfile(p)).toEqual(p);
    const edith = calls('syn-c1');
    const replies = (days: (d: number) => boolean) => edith.filter((c) => days(c.day)).flatMap((c) => c.call.turns.filter((t) => t.speaker === 'resident' && !t.interrupts));
    const repairsPerWord = (ts: ReturnType<typeof replies>) => ts.reduce((n, t) => n + repairsIn(t.spoken), 0) / ts.reduce((n, t) => n + splitSpeechWords(t.text).length, 0);
    const meanGap = (ts: ReturnType<typeof replies>) => ts.reduce((n, t) => n + t.gapBeforeMs, 0) / ts.length;
    const [before, after] = [replies((d) => d < 28), replies((d) => d >= 30)];
    expect(repairsPerWord(after)).toBeGreaterThan(2.5 * repairsPerWord(before));
    expect(meanGap(after) / meanGap(before)).toBeGreaterThan(1.5);
  });

  it('give the demo-only Helen all four changes, and say she has hardly eaten in the last two calls', () => {
    const helen = DEMO_PEOPLE.find((p) => p.id === 'syn-h1')!;
    expect(PEOPLE.some((p) => p.id === 'syn-h1')).toBe(false);
    expect(helen).toMatchObject({ change: 'all_four', expectedFeatures: ['responseLatencyMs', 'repairRate', 'lexicalDiversity', 'topicCoherence'] });
    expect(demoProfile(helen)).toEqual(helen);
    const built = CALL_DAYS.map((day) => ({ day, ...demoCall(2026, helen, day, '2026-06-01', '2026-07-01') }));
    const replies = (days: (d: number) => boolean) => built.filter((c) => days(c.day)).flatMap((c) => c.call.turns.filter((t) => t.speaker === 'resident' && !t.interrupts));
    const words = (ts: ReturnType<typeof replies>) => splitSpeechWords(ts.map((t) => t.text).join(' '));
    const repairsPerWord = (ts: ReturnType<typeof replies>) => ts.reduce((n, t) => n + repairsIn(t.spoken), 0) / words(ts).length;
    const meanGap = (ts: ReturnType<typeof replies>) => ts.reduce((n, t) => n + t.gapBeforeMs, 0) / ts.length;
    const [before, after] = [replies((d) => d < 28), replies((d) => d >= 30)];
    expect(repairsPerWord(after)).toBeGreaterThan(2.5 * repairsPerWord(before));
    expect(meanGap(after) / meanGap(before)).toBeGreaterThan(1.5);
    expect(movingLexicalRatio(words(after))!).toBeLessThan(movingLexicalRatio(words(before))! - 0.04);

    for (const { day, call } of built) {
      const turns = call.turns.filter((t) => !t.interrupts);
      const meal = turns.findIndex((t, i) => t.speaker === 'resident' && i > 1);
      const poor = /very little to eat|much of an appetite/.test(turns[meal]!.text);
      expect(poor).toBe(day === 31 || day === 32);
      expect(turns[meal + 1]!.text.startsWith('Oh dear, I am sorry to hear that.')).toBe(poor);
    }
  });
});

describe('live transcript timing', () => {
  const mixedTurns: Turn[] = [
    { speaker: 'agent', text: 'a', startMs: 500, endMs: 4_000 },
    { speaker: 'resident', text: 'b', startMs: 5_500, endMs: 9_000 },
    { speaker: 'agent', text: 'c', startMs: 9_800, endMs: 12_000 },
    { speaker: 'resident', text: 'd', startMs: 13_000, endMs: 13_600 },
  ];

  it('stamps the resident’s turns as KopiChat replies, keeps order, and is deterministic per call', () => {
    const live = asLiveTranscript(mixedTurns, 2026, 'x-d01');
    expect(asLiveTranscript(mixedTurns, 2026, 'x-d01')).toEqual(live);
    expect(asLiveTranscript(mixedTurns, 2026, 'x-d02')).not.toEqual(live);
    expect(asLiveTranscript(mixedTurns, 2026, 'x-d01', 'exact')).toEqual(mixedTurns);
    live.forEach((t, i) => {
      expect(t.text).toBe(mixedTurns[i]!.text);
      expect(t.endMs).toBeGreaterThanOrEqual(t.startMs);
      if (i) expect(t.startMs).toBeGreaterThanOrEqual(live[i - 1]!.startMs);
      if (t.speaker === 'agent') expect(t.startMs - mixedTurns[i]!.startMs).toBeLessThanOrEqual(100);
    });
    expect(live[1]!.startMs).toBeGreaterThan(9_600);
    expect(live[1]!.startMs).toBeLessThanOrEqual(9_800);
    expect(live[3]!.startMs).toBeGreaterThanOrEqual(13_600 + 800);
  });

  it('keeps a stressed transcript in order', () => {
    const stressed = asLiveTranscript(mixedTurns, 2026, 'x-d01', 'stressed');
    stressed.forEach((t, i) => i && expect(t.startMs).toBeGreaterThanOrEqual(stressed[i - 1]!.startMs));
  });
});

describe('call mixing', () => {
  it('trims leading and trailing silence', () => {
    const pcm = new Int16Array(RATE * 2);
    pcm.set(tone(1000), RATE / 2);
    const trimmed = trimSilence(pcm, RATE);
    expect(trimmed.length).toBeGreaterThanOrEqual(RATE - 160);
    expect(trimmed.length).toBeLessThanOrEqual(RATE + 160);
    expect(trimSilence(new Int16Array(800), RATE)).toHaveLength(800);
  });

  it('places clips at exact offsets on the right channels and measures the scripted gaps', () => {
    const clips: Clip[] = [
      { speaker: 'agent', pcm: tone(1000), gapBeforeMs: 500, text: 'How are you?' },
      { speaker: 'resident', pcm: tone(1500), gapBeforeMs: 1800, text: 'Fine.' },
      { speaker: 'agent', pcm: tone(800), gapBeforeMs: 700, text: 'Lovely. And lunch?' },
      { speaker: 'resident', pcm: tone(1200), gapBeforeMs: 2400, text: 'Soup.' },
    ];
    const mixed = mixCall(clips, { sampleRate: RATE, noiseSeed: 3 });
    expect(mixed.transcript.map((t) => [t.speaker, t.startMs, t.endMs])).toEqual([
      ['agent', 500, 1500],
      ['resident', 3300, 4800],
      ['agent', 5500, 6300],
      ['resident', 8700, 9900],
    ]);
    expect(mixed.durationMs).toBe(10_900);
    const audio = decodePcmWav(mixed.wav);
    expect(audio.sampleRate).toBe(RATE);
    expect(audio.channels).toHaveLength(2);
    expect(audio.channels[1]![Math.round(3.5 * RATE)]).toBe(0);
    expect(Math.abs(audio.channels[0]![Math.round(1 * RATE)]!)).toBeLessThan(100);
    const timing = analyzeStereoVoiceTiming(audio);
    expect(timing.gaps.map((g) => g.gapMs)).toEqual([1800, 2400]);
    expect(timing.responseLatencyMs).toBe(2100);
  });

  it('lets a reply barge in over the end of a question and cuts the question off', () => {
    const clips: Clip[] = [
      { speaker: 'agent', pcm: tone(3000), gapBeforeMs: 500, text: 'Do you go out? Yes or no?' },
      { speaker: 'resident', pcm: tone(1000), gapBeforeMs: -800, text: 'Yes.', interrupts: true },
      { speaker: 'agent', pcm: tone(1000), gapBeforeMs: 700, text: 'Lovely.' },
    ];
    const mixed = mixCall(clips, { sampleRate: RATE, noiseSeed: 3 });
    expect(mixed.transcript.map((t) => [t.speaker, t.startMs, t.endMs])).toEqual([
      ['agent', 500, 3100],
      ['resident', 2700, 3700],
      ['agent', 4400, 5400],
    ]);
    const audio = decodePcmWav(mixed.wav);
    expect(audio.channels[1]![Math.round(3.2 * RATE)]).toBe(0);
    expect(analyzeStereoVoiceTiming(audio).gaps).toHaveLength(0);
  });

  it('can mix without noise and writes a valid stereo WAV', () => {
    const wav = stereoWav(Int16Array.from([1, 2]), Int16Array.from([3]), RATE);
    const audio = decodePcmWav(wav);
    expect([...audio.channels[0]!]).toEqual([1, 2]);
    expect([...audio.channels[1]!]).toEqual([3, 0]);
    const mixed = mixCall([{ speaker: 'resident', pcm: Int16Array.from([5]), gapBeforeMs: 0, text: 'x' }], { sampleRate: RATE, noiseDbfs: -120, tailMs: 0 });
    expect([...decodePcmWav(mixed.wav).channels[0]!]).toEqual([5]);
  });
});

function result(overrides: Partial<CallResult> & Pick<CallResult, 'personId' | 'day'>): CallResult {
  return {
    callId: `${overrides.personId}-${overrides.day}`,
    strength: 0,
    scripted: { gapsMs: [1000, 1500, 2000], medianGapMs: 1500, disfluencies: { filler: 2, repetition: 1, false_start: 0, correction: 1 }, spokenWords: 100 },
    measured: { responseLatencyMs: 1520, gapCount: 3, repairRate: 4, heard: { filler: 2, repetition: 0, false_start: 1, correction: 1 }, heardWords: 100, audioQuality: 0.9 },
    review: { topicCoherence: 0.9, temporaryCondition: false, noisy: false },
    sample: { usable: true, exclusionReasons: [], features: { lexicalDiversity: 0.8, repairRate: 4, responseLatencyMs: 1520, topicCoherence: 0.9 } },
    assessment: { status: 'assessed', urgency: null, magnitude: 0, trend: 'stable', contributors: [] },
    detection: null,
    otherRules: [],
    ...overrides,
  };
}

const PEOPLE_INFO: PersonInfo[] = [
  { id: 'a', name: 'A', change: 'none', expected: 'none', expectedFeatures: [], note: 'stable' },
  { id: 'b', name: 'B', change: 'none', expected: 'none', expectedFeatures: [], note: 'stable' },
  { id: 'c', name: 'C', change: 'slower', expected: 'action', expectedFeatures: ['responseLatencyMs'], note: 'slower' },
  { id: 'd', name: 'D', change: 'mild', expected: 'watch', expectedFeatures: ['repairRate'], note: 'mild' },
];

describe('evaluation metrics', () => {
  const flagged = (urgency: 'watch' | 'action', feature: 'responseLatencyMs' | 'topicCoherence') => ({
    detection: { urgency, summary: 's', magnitude: 2 },
    assessment: { status: 'assessed' as const, urgency, magnitude: 2, trend: 'worsening' as const, contributors: [{ feature, adverseZ: 3 }] },
  });
  const results: CallResult[] = [
    result({ personId: 'a', day: 0, assessment: { status: 'no_baseline', urgency: null, magnitude: 0, trend: 'stable', contributors: [] } }),
    result({ personId: 'a', day: 30 }),
    result({ personId: 'a', day: 31 }),
    result({ personId: 'b', day: 30, ...flagged('watch', 'topicCoherence') }),
    result({ personId: 'b', day: 31, sample: { usable: false, exclusionReasons: ['temporary_condition'], features: { lexicalDiversity: 0.5, repairRate: 9, responseLatencyMs: 3000, topicCoherence: 0.5 } }, assessment: { status: 'excluded', urgency: null, magnitude: 0, trend: 'stable', contributors: [], ifIncluded: { urgency: 'watch', magnitude: 1.2 } } }),
    result({ personId: 'c', day: 31, ...flagged('watch', 'responseLatencyMs') }),
    result({ personId: 'c', day: 30, ...flagged('action', 'responseLatencyMs'), measured: { ...result({ personId: 'c', day: 30 }).measured, responseLatencyMs: 1400, gapCount: 2 } }),
    result({ personId: 'd', day: 30, measured: { ...result({ personId: 'd', day: 30 }).measured, heard: null, responseLatencyMs: null, repairRate: null } }),
  ];
  const s = summarise(PEOPLE_INFO, results, 28);

  it('scores detection per person and per assessed call', () => {
    expect(s.detection).toMatchObject({ changed: 2, changedDetected: 1, sensitivity: 0.5, changedUrgencyMatches: 1, stable: 2, stableFlagged: 1, stableAssessedCalls: 3, stableFlaggedCalls: 1 });
    expect(s.detection.falsePositiveRatePerCall).toBeCloseTo(1 / 3);
    expect(s.detection.meanFirstDetectionDelayDays).toBe(2);
    const c = s.people.find((p) => p.id === 'c')!;
    expect(c).toMatchObject({ firstDetectionDay: 30, maxUrgency: 'action', correct: true, urgencyMatches: true, rightFeature: true, contributors: ['responseLatencyMs'], peakMagnitude: 2, peakZ: 3 });
    expect(s.people.find((p) => p.id === 'd')).toMatchObject({ correct: false, rightFeature: false, maxUrgency: 'none', peakMagnitude: 0, peakZ: 0 });
    expect(s.people.find((p) => p.id === 'b')).toMatchObject({ correct: false, rightFeature: null, excluded: [{ day: 31, reasons: ['temporary_condition'], ifIncluded: 'watch' }] });
    expect(s.people.find((p) => p.id === 'a')!.baselineMeans.responseLatencyMs).toBe(1520);
  });

  it('measures timing error and disfluency recall/precision', () => {
    expect(s.timing.calls).toBe(7);
    expect(s.timing.maeMs).toBeCloseTo((6 * 20 + 100) / 7);
    expect(s.timing.maxErrorMs).toBe(100);
    expect(s.timing.gapCountMismatches).toBe(1);
    expect(s.disfluency).toMatchObject({ calls: 7, inserted: 28, heard: 28, recall: 1, precision: 1 });
    expect(s.disfluency.byKind.repetition).toMatchObject({ inserted: 7, heard: 0, recall: 0 });
    expect(s.disfluency.byKind.false_start.precision).toBe(0);
    expect(s.disfluency.byKind.filler.recall).toBe(1);
    expect(s.disfluency.rateCorrelation).toBeNull();
  });

  it('computes Pearson correlation', () => {
    expect(pearson([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(pearson([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    expect(pearson([1, 2], [1, 2])).toBeNull();
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeNull();
  });

  it('renders a report marked as synthetic', () => {
    const md = renderReport(s, { seed: 1, generatedAt: '2026-10-04T00:00:00.000Z', model: 'm', calls: 8, people: 4, durationSec: 12, geminiRequests: 16, ttsRequests: 3, spentUsd: 0.42 });
    expect(md).toMatch(/SYNTHETIC/);
    expect(md).toMatch(/\| Changed people detected \(sensitivity\) \| 1\/2 \(50%\) \|/);
    expect(md).toMatch(/flagged ✗ \(1×\)/);
    expect(md).toMatch(/missed ✗/);
    expect(md).toMatch(/day 31 \(temporary_condition; if used: watch\)/);
    expect(md).toMatch(/\*\*Missed:\*\* d/);
    expect(md).toMatch(/\*\*False positive:\*\* b flagged on 1 call/);
  });

  it('reports urgency mismatches and wrong features, or that nothing is notable', () => {
    const mild: PersonInfo = { id: 'm', name: 'M', change: 'mild', expected: 'watch', expectedFeatures: ['repairRate'], note: 'mild' };
    const flaggedAction = result({
      personId: 'm',
      day: 30,
      detection: { urgency: 'action', summary: 's', magnitude: 2 },
      assessment: { status: 'assessed', urgency: 'action', magnitude: 2, trend: 'stable', contributors: [{ feature: 'responseLatencyMs', adverseZ: 3.4 }] },
    });
    const run = { seed: 1, generatedAt: '2026-10-04T00:00:00.000Z', model: 'm', calls: 1, people: 1, durationSec: 1, geminiRequests: 0, ttsRequests: 0, spentUsd: 0 };
    const md = renderReport(summarise([mild], [flaggedAction], 28), run);
    expect(md).toMatch(/\*\*Urgency differs:\*\* m expected Monitor \(watch\), got Review soon \(action\)/);
    expect(md).toMatch(/\*\*Wrong feature:\*\* m was flagged for responseLatencyMs, expected repairRate/);
    expect(renderReport(summarise([PEOPLE_INFO[0]!], [result({ personId: 'a', day: 30 })], 28), run)).toMatch(/None: every person/);
  });
});
