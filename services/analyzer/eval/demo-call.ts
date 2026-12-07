/**
 * A SYNTHETIC demo resident's call, as `seed:demo` stores it and `demo:samples` renders it. KopiChat
 * goes through the call as on a live one, the person talks the way older people do
 * (`elder-speech.ts`), and that day's set questions are asked before the goodbye
 * (`set-questions.ts`).
 *
 * Edith is the one the demo scripts follow from start to finish, and they say she is slower to
 * answer and restarts her sentences more often, so her demo self has both changes. Her I3
 * evaluation self (`syn-c1`) keeps the one change the evaluation scored.
 *
 * Helen (`syn-h1`) is only in the demo, not in the I3 evaluation: every speech measure changes for
 * her, and in her last two calls she says she has hardly eaten, so she also has an I2 case.
 */
import { pickDailyCheckItems } from '@kopichat/core';
import { withElderSpeech } from './elder-speech.js';
import { ACKS, buildCall, CALL_DAYS, type PersonProfile, type ScenarioPerson, type ScriptedCall } from './scenario.js';
import { withSetQuestions, type AskedItem } from './set-questions.js';

export const DEMO_CHANGES: Partial<Record<string, Pick<PersonProfile, 'change' | 'expectedFeatures' | 'note'>>> = {
  'syn-c1': {
    change: 'slower_repairs',
    expectedFeatures: ['responseLatencyMs', 'repairRate'],
    note: 'responses become 70–100% slower and sentences are restarted 3× more often',
  },
};

export const DEMO_PEOPLE: PersonProfile[] = [
  {
    id: 'syn-h1',
    name: 'Helen',
    voice: 'en-GB-Chirp3-HD-Despina',
    speakingRate: 0.9,
    gapMs: 1500,
    repairPer100: 1.5,
    change: 'all_four',
    expected: 'action',
    expectedFeatures: ['responseLatencyMs', 'repairRate', 'lexicalDiversity', 'topicCoherence'],
    note: 'slower, more restarts, narrower vocabulary and answers that drift; hardly eats in the last two calls',
    vocab: {
      relatives: [
        { rel: 'daughter', name: 'Susan' },
        { rel: 'granddaughter', name: 'Amy' },
      ],
      friends: ['Auntie Bee', 'Mdm Chan'],
      hobbies: ['gardening', 'embroidery'],
      places: ['the nursery', 'the community garden'],
      breakfast: ['kaya toast and an egg', 'porridge and a banana'],
      lunch: ['vegetable soup', 'a cheese sandwich'],
      dinner: ['steamed fish and rice', 'a chicken stew'],
      shows: ['a gardening programme', 'the news'],
    },
  },
];

/** Days on which the person says they have hardly eaten, and what they say. */
const POOR_MEALS: Partial<Record<string, Record<number, string>>> = {
  'syn-h1': {
    31: 'I have not had much of an appetite. Just a cup of kopi and half a slice of toast this morning.',
    32: 'I have had very little to eat for two days. A few biscuits, that is all, I could not face cooking.',
  },
};
const SORRY = 'Oh dear, I am sorry to hear that.';

export const demoProfile = (p: PersonProfile): PersonProfile => ({ ...p, ...DEMO_CHANGES[p.id] });

/** The demo-only people, with calls on the scenario's days (`demoCall` builds what they say). */
export const demoPeople = (seed: number): ScenarioPerson[] =>
  DEMO_PEOPLE.map((profile) => ({ profile, calls: CALL_DAYS.map((day) => buildCall(seed, profile, day)) }));

/** The reply to KopiChat's question about meals says they have hardly eaten, and KopiChat is sorry to hear it. */
function withPoorMeal(call: ScriptedCall, said: string): ScriptedCall {
  // With the live flow, meals are always the second thing KopiChat asks about.
  const reply = call.turns.findIndex((t, i) => t.speaker === 'resident' && i > 1);
  const turns = call.turns.map((t, i) => {
    if (i === reply) return { ...t, text: said, spoken: said };
    if (i !== reply + 1) return t;
    const ack = ACKS.find((a) => t.text.startsWith(a));
    const text = ack ? `${SORRY}${t.text.slice(ack.length)}` : t.text;
    return { ...t, text, spoken: text };
  });
  return { ...call, turns };
}

/** `serviceStartedOn` and `callDate` (YYYY-MM-DD) pick the day's set questions, as `processCallReview` does. */
export function demoCall(seed: number, p: PersonProfile, day: number, serviceStartedOn: string, callDate: string): { call: ScriptedCall; asked: AskedItem[] } {
  const profile = demoProfile(p);
  const built = buildCall(seed, profile, day, { liveFlow: true });
  const poorMeal = POOR_MEALS[p.id]?.[day];
  const scripted = poorMeal ? withPoorMeal(built, poorMeal) : built;
  return withSetQuestions(seed, withElderSpeech(seed, scripted, profile), profile, pickDailyCheckItems(serviceStartedOn, callDate));
}
