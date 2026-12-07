/**
 * The day's set questions for a SYNTHETIC demo call, so the case page has answers to compare.
 * KopiChat asks them in the item's own words, then reads out the options.
 */
import { CYCLE_DAYS, type AnswerClip, type ItemAnswer, type ScreenItem, type Turn } from '@kopichat/core';
import { Voice, type Said } from './elder-speech.js';
import { effectsFor, fill, hashSeed, rng, type PersonProfile, type Rng, type ScriptedCall, type ScriptedTurn } from './scenario.js';

interface Reply {
  /** Index of the answer the person usually gives. */
  option: number;
  /** Ways of saying it without the answer's own words. */
  say: string[];
  /** An answer the person sometimes gives instead, already worded with it. */
  alt?: { option: number; say: string[] };
}

export const REPLIES: Record<string, Reply> = {
  'uls3.companionship': {
    option: 0,
    say: ['I’ve plenty of company. {friend} pops round most days for a chat.', 'I’m rarely short of company, my {rel} rings every Sunday without fail.', 'There’s always someone about, {friend}, or my {rel} on the phone.'],
    alt: { option: 1, say: ['Some of the time, I suppose, in the evenings when it’s quiet.', 'Now and then. Some of the time, when the evenings drag a bit.'] },
  },
  'aac.out_weekly': { option: 0, say: ['I’m out most days, I walk down to {place} in the {time}.', 'I couldn’t stay in all week. I go to {place} with {friend}.', 'I pop out to {place} nearly every day, for a bit of fresh air.'] },
  'uls3.left_out': {
    option: 0,
    say: ['People are very good at including me. {friend} asks me along to everything.', 'Everyone here’s very kind, there’s not much chance of that.', 'I’m usually in the thick of things at the Active Ageing Centre.'],
    alt: { option: 1, say: ['Some of the time, if I’m honest, when the others go off without me.', 'Now and then. Some of the time, when nobody thinks to ask me along.'] },
  },
  'aac.chewing': { option: 1, say: ['My teeth are still pretty good, I can eat anything I fancy.', 'I had {dinner} last night and managed it perfectly well.', 'I can still manage crisp apples and firm vegetables.'] },
  'uls3.isolated': {
    option: 0,
    say: ['I keep busy with {hobby}, and I see {friend} most weeks.', 'I don’t feel cut off at all, my {rel} rings me.', 'There’s always someone to talk to, I’m not on my own much.'],
    alt: { option: 1, say: ['Some of the time, when the rain keeps me in.', 'Some of the time, I’d say, on the days nobody rings.'] },
  },
  'aac.choking': { option: 1, say: ['Kopi and soup go down perfectly well.', 'I drink slowly, I always have, and it’s been fine.', 'Everything goes down fine, even a hot cup of teh.'] },
  'phq2.interest': {
    option: 0,
    say: ['I still enjoy {hobby} ever so much.', 'I look forward to my days, there’s always something to do.', 'I’ve been enjoying {hobby}, I lose all track of the time.'],
    alt: { option: 1, say: ['Several days, I suppose. I didn’t feel like doing much at the start of the week.'] },
  },
  'aac.out_less': { option: 1, say: ['It’s about the same as last year, I still go to {place} every week.', 'I go out just as much as I ever did.', 'If anything I go out a bit more, now the mornings are breezy.'] },
  'phq2.down': {
    option: 0,
    say: ['I’ve been in quite good spirits.', 'I feel fine in myself, thank you.', 'I’ve been quite cheerful, the sun’s been out.'],
    alt: { option: 1, say: ['Several days, I’d say. I was a bit low after my {rel} said they couldn’t come.'] },
  },
  'aac.dry_mouth': {
    option: 1,
    say: ['My mouth’s fine, I keep a flask of water by the table.', 'It’s never bothered me.', 'My mouth feels perfectly normal.'],
    alt: { option: 0, say: ['Yes, a little, first thing in the morning especially.', 'Yes, it does a bit. I keep sipping water all day.'] },
  },
  'frail.resistance': { option: 1, say: ['I manage the stairs at the overhead bridge without stopping.', 'I walk up the steps at {place} without a rest.', 'I go up the stairs at {place} without stopping, slowly but surely.'] },
  'aac.repeating': { option: 1, say: ['Nobody’s said that to me. I keep a little notebook as well.', 'My memory’s still quite good, I think.', 'Nobody’s mentioned anything like that.'] },
  'frail.ambulation': { option: 1, say: ['I walk to {place} and back on my own.', 'I can still walk a fair way, I go to {place} most days.', 'I walk all the way to {place} and back, it takes about half an hour.'] },
  'aac.date': { option: 1, say: ['I always know the date, I cross the days off on the wall calendar in the kitchen.', 'The newspaper comes every morning, so I always know what day it is.', 'I always know what day it is, I keep a calendar by the phone.'] },
  'frail.fatigue': { option: 1, say: ['Only after a long walk.', 'I sleep well, so I’m not often tired.', 'Just now and then, after a busy day.'] },
  'aac.phone': { option: 0, say: ['I look the numbers up in my little book and ring them myself.', 'I rang the polyclinic myself on {day}.', 'I ring people myself, I know most of the numbers by heart.'] },
  'aac.weight_loss': { option: 1, say: ['My weight’s stayed about the same.', 'I eat well, my clothes still fit the same.', 'I was weighed at the polyclinic and it was the same as before.'] },
  'aac.shopping': { option: 0, say: ['I do my own marketing at the supermarket near {place}.', 'I go to the wet market myself every few days.', 'I get my own groceries, I like choosing the vegetables myself.'] },
  'steadi.fall_year': { option: 1, say: ['I’m careful on the steps, I haven’t had a tumble.', 'Not once this year, touch wood.', 'I’ve kept on my feet all year.'] },
  'aac.transport': { option: 0, say: ['I take the bus on my own to go to {place}.', 'I take the MRT by myself when I need to.', 'I hop on the bus by myself whenever I need to.'] },
  'steadi.fall_fear': {
    option: 1,
    say: ['I feel steady enough on my feet.', 'I take my time, so it doesn’t worry me.', 'It doesn’t really cross my mind.'],
    alt: { option: 0, say: ['Yes, a little, especially on rainy days. I hold the rail on the stairs.', 'Yes, I do worry about it, especially when the floor is wet.'] },
  },
  'aac.banking': { option: 0, say: ['I go to the bank myself and manage my own money.', 'I’ve always done my own banking at the ATM.', 'I sort out my own money, I go to the bank on {day}s.'] },
  'steadi.unsteady': { option: 1, say: ['I feel quite steady when I walk.', 'I’m fine on my feet.', 'I’m steady enough, I walk to {place} without any trouble.'] },
  'aac.visit_friends': { option: 0, say: ['I go round to see {friend} for kopi most weeks.', 'I visit {friend} at home on {day}s.', 'I pop round to see {friend} for tea now and then.'] },
  'steadi.chair': { option: 1, say: ['I can stand up without using my hands.', 'I get up out of my chair quite easily.', 'I just get up, I don’t need my hands.'] },
  'aac.advise': { option: 0, say: ['My {rel} often asks me what I think.', '{friend} comes to me for advice about cooking.', 'People often ask what I think, my {rel} especially.'] },
};

/** How a reply opens when it names the answer outright. */
const LEADS: Record<string, string> = {
  Yes: 'Yes,',
  No: 'No,',
  'Hardly ever or never': 'Hardly ever.',
  'Some of the time': 'Some of the time.',
  'Not at all': 'Not at all.',
  'Several days': 'Several days.',
  'None or some of the time': 'Only some of the time.',
};

/** Unsure, but still one of the answers. */
const HEDGES: Record<string, string[]> = {
  Yes: ['I suppose so, yes.', 'Mostly, yes, I’d say so.'],
  No: ['Hmm, I don’t think so, no.', 'Not really, no.'],
  'Hardly ever or never': ['Hardly ever, I’d say.', 'Oh, hardly ever, really.'],
  'Some of the time': ['Some of the time, I suppose.'],
  'Not at all': ['No, not really at all.', 'Not at all, I don’t think.'],
  'Several days': ['A few days, maybe. Several days.'],
  'None or some of the time': ['Only some of the time, I think.'],
};

/** Replies that settle nothing, so no answer should be recorded. */
const UNSETTLED = ['Oh, it depends on the day, really.', 'Well, that’s a hard one to say.', 'Hmm, I’ve never really thought about it.', 'Ooh, I couldn’t tell you, one way or the other.'];
const DECLINES = ['I’d rather not go into that, if you don’t mind.', 'Oh, let’s not talk about that today.'];
const ACKS = ['Thank you.', 'Lovely, thank you.', 'I see.', 'Thank you for telling me.'];

export type ReplyKind = 'plain' | 'around' | 'hedged' | 'aside' | 'pardon' | 'unsettled' | 'declined';

/** One asked question, and where its real answer is in the call. */
export interface AskedItem {
  itemId: string;
  kind: ReplyKind;
  /** The answer they gave, or null when their reply settles nothing. */
  option: number | null;
  /** They gave their less usual answer. */
  alt: boolean;
  /** They started answering over the end of the question. */
  bargedIn: boolean;
  /** Index of the reply that answers it among the call's turns. */
  turn: number;
}

/** KopiChat's question, worded verbatim with its options. */
export function askItem(item: ScreenItem): string {
  const question = item.recall ? `${item.recall} ${item.text}` : item.text;
  const labels = item.options.map((o) => o.label);
  if (labels.join('/') === 'Yes/No') return `${question} Yes or no?`;
  const list = labels.map((l, i) => (i === 0 ? l : l.toLowerCase()));
  return `${question} Would you say ${list.slice(0, -1).join(', ')}, or ${list.at(-1)}?`;
}

/** Self-repairs in a reply, as the person's change would bring them: none in their usual calls. */
function withRepairs(r: Rng, text: string, count: number): string {
  const words = text.split(' ');
  const slots = words.map((_, i) => i).filter((i) => i > 0 && /^[A-Za-z]+[,.]?$/.test(words[i]!));
  for (let k = 0; k < count && slots.length; k++) {
    const i = slots.splice(Math.floor(r() * slots.length), 1)[0]!;
    const core = words[i]!.replace(/[,.]$/, '');
    words[i] = core.length >= 6 ? `${core.slice(0, 3).toLowerCase()}- ${words[i]}` : `${core} ${words[i]}`;
  }
  return words.join(' ');
}

const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

function followOn(template: string): string {
  return /^(I\b|I’|I'|\{)/.test(template) ? template : template.charAt(0).toLowerCase() + template.slice(1);
}

function drawKind(r: Rng, item: ScreenItem): ReplyKind {
  const x = r();
  if (x < 0.35) return 'plain';
  if (x < 0.6) return 'around';
  if (x < 0.7) return 'hedged';
  if (x < 0.8) return 'aside';
  if (x < 0.88) return 'pardon';
  if (x < 0.95) return 'unsettled';
  return item.sensitive ? 'declined' : 'plain';
}

/**
 * Inserts the call's set questions before KopiChat says goodbye. Each reply comes after the person's
 * own typical pause in that call, so a slower or more hesitant call stays one, and is said in the
 * person's own way (`Voice`).
 */
export function withSetQuestions(seed: number, call: ScriptedCall, p: PersonProfile, items: readonly ScreenItem[]): { call: ScriptedCall; asked: AskedItem[] } {
  if (!items.length) return { call, asked: [] };
  const r = rng(hashSeed(seed, call.id, 'set-questions'));
  const voice = new Voice(seed, call, p, 'set-questions');
  const gaps = call.turns.filter((t) => t.speaker === 'resident').map((t) => t.gapBeforeMs).sort((a, b) => a - b);
  const typicalGap = gaps[Math.floor(gaps.length / 2)] ?? p.gapMs;
  const pause = () => Math.round(typicalGap * Math.exp(0.1 * (r() * 2 - 1)));
  const repairs = Math.round(effectsFor(p.change, call.strength).repairFactor - 1);
  const closing = call.turns.length - 1;
  const turns: ScriptedTurn[] = call.turns.slice(0, closing);
  const asked: AskedItem[] = [];
  const agent = (text: string) => turns.push({ speaker: 'agent', text, spoken: text, gapBeforeMs: 600 + Math.floor(r() * 400) });
  const resident = (said: Said, gapBeforeMs = pause(), interrupts = false) => turns.push({ speaker: 'resident', ...said, gapBeforeMs, ...(interrupts ? { interrupts } : {}) });

  items.forEach((item, i) => {
    const reply = REPLIES[item.id];
    if (!reply) throw new Error(`No demo reply for set question ${item.id}`);
    agent(`${i === 0 ? 'Before I go, I have a couple of questions I ask everyone.' : pick(r, ACKS)} ${askItem(item)}`);
    const kind = drawKind(r, item);
    const settles = kind !== 'unsettled' && kind !== 'declined';
    const alt = settles && Boolean(reply.alt) && r() < 0.15;
    const option = !settles ? null : alt ? reply.alt!.option : reply.option;
    const label = option === null ? '' : item.options[option]!.label;
    const round = Math.floor(call.day / CYCLE_DAYS) + hashSeed(p.id, item.id);
    const said = reply.say[round % reply.say.length]!;
    const told = option === null ? '' : alt ? fill(r, reply.alt!.say[round % reply.alt!.say.length]!, p) : fill(r, `${LEADS[label]} ${followOn(said)}`, p);
    const story = kind === 'aside' ? voice.story() : null;
    const text = {
      plain: told,
      around: alt ? told : fill(r, said, p),
      hedged: pick(r, HEDGES[label] ?? [told]),
      aside: story ? `${story.story} ${voice.after(story.back, told)}` : told,
      pardon: told,
      unsettled: pick(r, UNSETTLED),
      declined: pick(r, DECLINES),
    }[kind];
    if (kind === 'pardon') {
      resident(voice.say(voice.pardon(), undefined, { open: false, closer: 0, tag: false }));
      agent(`Of course. ${askItem(item)}`);
    }
    const bargedIn = (kind === 'plain' || kind === 'hedged') && item.options.length === 2 && r() < 0.2;
    const answer = voice.say(text, withRepairs(r, text, repairs), { closer: settles ? 0.1 : 0 });
    resident(answer, bargedIn ? -Math.round(300 + r() * 700) : pause(), bargedIn);
    asked.push({ itemId: item.id, kind, option, alt, bargedIn, turn: turns.length - 1 });
  });
  return { call: { ...call, turns: [...turns, call.turns[closing]!] }, asked };
}

export type AnswerOutcome = 'clip on the answer' | 'clip elsewhere' | 'no clip' | 'not picked up' | 'wrong answer' | 'rightly left out' | 'recorded though unsettled';

export interface AnswerCheck {
  asked: AskedItem;
  outcome: AnswerOutcome;
  /** How far the clip starts from the real answer, when it is elsewhere. */
  offByMs?: number;
}

export function checkAnswers(asked: readonly AskedItem[], truth: Turn[], answers: readonly ItemAnswer[], clips: readonly AnswerClip[]): AnswerCheck[] {
  return asked.map((a): AnswerCheck => {
    const got = answers.find((x) => x.itemId === a.itemId);
    if (a.option === null) return { asked: a, outcome: got ? 'recorded though unsettled' : 'rightly left out' };
    if (!got) return { asked: a, outcome: 'not picked up' };
    if (got.option !== a.option) return { asked: a, outcome: 'wrong answer' };
    const clip = clips.find((c) => c.itemId === a.itemId);
    if (!clip) return { asked: a, outcome: 'no clip' };
    return onTheAnswer(clip, truth, a.turn) ? { asked: a, outcome: 'clip on the answer' } : { asked: a, outcome: 'clip elsewhere', offByMs: clip.startMs - truth[a.turn]!.startMs };
  });
}

function onTheAnswer(clip: AnswerClip, truth: Turn[], turn: number): boolean {
  const start = truth[turn]!.startMs;
  if (start < clip.startMs || start >= clip.endMs) return false;
  return !truth.some((t, i) => i !== turn && t.speaker === 'resident' && t.startMs >= clip.startMs && t.startMs < start);
}

export function describeCheck({ asked: a, outcome, offByMs }: AnswerCheck): string {
  const tags = [a.kind, ...(a.alt ? ['other answer'] : []), ...(a.bargedIn ? ['barged in'] : [])].join(', ');
  return `${a.itemId} [${tags}]: ${outcome}${offByMs === undefined ? '' : ` (${(offByMs / 1000).toFixed(1)} s from it)`}`;
}
