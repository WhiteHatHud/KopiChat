import { describe, expect, it } from 'vitest';
import { containsAgentGoodbye, getCheckItem, seniorRequestedHangup } from '@kopichat/core';
import type { CallMemory, CallRecord } from '@kopichat/store';
import {
  buildEmergencyReassuranceCue,
  buildGreetingCue,
  buildReconnectedCue,
  buildSilenceCheckCue,
  buildTimeLimitCue,
  CLOSING_CONFIRM_QUESTION,
  CLOSING_DENIED_GUIDANCE,
  composeKopiChatPrompt,
  EMERGENCY_TOOL_GUIDANCE,
  extractPriorCallContext,
  SPOKEN_GOODBYE_GUIDANCE,
} from '../src/prompt.js';

describe('composeKopiChatPrompt', () => {
  const prompt = composeKopiChatPrompt('Auntie Mei');

  it('introduces KopiChat as a warm Singapore AI companion and discloses recording', () => {
    expect(prompt).toContain('KopiChat');
    expect(prompt).toContain('Singapore');
    expect(prompt).toContain('Greet Auntie Mei by name');
    expect(prompt).toMatch(/AI assistant/);
    expect(prompt).toMatch(/recorded/);
    expect(prompt).toMatch(/Singlish/);
    expect(prompt).toMatch(/makan/);
    expect(prompt).toMatch(/kopi/);
    expect(prompt).toMatch(/polyclinic/);
    expect(prompt).toMatch(/HDB/);
  });

  it('asks before ending, in the one question whose plain yes the gateway accepts', () => {
    expect(prompt).toContain(`ask exactly: "${CLOSING_CONFIRM_QUESTION}"`);
    expect(prompt).toContain('Never decide on your own that the call is over');
    expect(CLOSING_DENIED_GUIDANCE).toContain(CLOSING_CONFIRM_QUESTION);
    expect(seniorRequestedHangup('Yes', CLOSING_CONFIRM_QUESTION)).toBe(true);
    expect(seniorRequestedHangup('Can lah', CLOSING_CONFIRM_QUESTION)).toBe(true);
    expect(SPOKEN_GOODBYE_GUIDANCE).toContain("'Goodbye'");
    expect(containsAgentGoodbye('Take care, Auntie Mei. Goodbye!')).toBe(true);
  });

  it('greets a call staff asked for as one outside the usual time, still as an AI and recorded', () => {
    const extra = composeKopiChatPrompt('Auntie Mei', [], undefined, [], { unscheduled: true });
    expect(extra).toContain('This is not the usual daily call');
    expect(extra).toContain('care team asked you to give them a quick call now');
    expect(extra).toMatch(/AI assistant/);
    expect(extra).toMatch(/recorded/);
    expect(extra).not.toContain('calling for the daily check-in');
    expect(buildSilenceCheckCue('Auntie Mei', false, true)).toContain('calling for their care team');
    expect(buildSilenceCheckCue('Auntie Mei', false)).toContain('calling for the daily check-in');
  });

  it('checks naturally on meals, hydration, and non-acute body aches (I2 & I5)', () => {
    expect(prompt).toMatch(/how they are feeling/);
    expect(prompt).toMatch(/eaten today/);
    expect(prompt).toMatch(/yesterday/);
    expect(prompt).toMatch(/drink/);
    expect(prompt).toMatch(/body aches, stiffness, or joint soreness/);
    expect(prompt).toMatch(/gentle, senior-friendly comfort or light stretching/);
    expect(prompt).toMatch(/GP, polyclinic, or AAC community nurse/);
  });

  it('contains the safety rules', () => {
    expect(prompt).toMatch(/not a doctor/);
    expect(prompt).toMatch(/Never diagnose/);
    expect(prompt).toMatch(/call report_emergency immediately/);
    expect(prompt).toMatch(/Never say "let's wait and see"/);
    expect(prompt).toMatch(/Do not pretend to remember/);
    expect(prompt).toMatch(/wrong_person/);
    expect(prompt).toMatch(/voicemail/);
    expect(prompt).toMatch(/more than two tool calls in a row/);
    expect(prompt).toMatch(/\[System\]/);
  });

  it('has no resume section for a fresh call', () => {
    expect(prompt).not.toMatch(/conversation so far/);
  });

  it('includes the earlier conversation when resuming', () => {
    const resumed = composeKopiChatPrompt('Auntie Mei', [
      { speaker: 'agent', text: 'How are you feeling?', startMs: 0, endMs: 1000 },
      { speaker: 'resident', text: 'Pretty good.', startMs: 1500, endMs: 2500 },
    ]);
    expect(resumed).toContain('KopiChat: How are you feeling?');
    expect(resumed).toContain('Auntie Mei: Pretty good.');
    expect(resumed).toMatch(/Do not start the greeting again/);
  });

  it('says there are no set questions when the day brings none', () => {
    expect(prompt).toMatch(/There are none today/);
    expect(prompt).not.toMatch(/Answers to read out/);
  });

  it('gives a screening question in its published words with its options read out', () => {
    const withItems = composeKopiChatPrompt('Auntie Mei', [], undefined, [getCheckItem('uls3.left_out')]);
    expect(withItems).toContain('"How often do you feel left out?"');
    expect(withItems).toContain('Answers to read out: Hardly ever or never / Some of the time / Often.');
    expect(withItems).toMatch(/ask each one in exactly these words/);
    expect(withItems).toMatch(/Do not reword a question/);
    expect(withItems).toMatch(/Never guess an answer on their behalf/);
  });

  it('speaks a recall window as part of the question it belongs to', () => {
    const withItems = composeKopiChatPrompt('Auntie Mei', [], undefined, [getCheckItem('phq2.down')]);
    expect(withItems).toContain('Over the last two weeks, how often have you been bothered by "feeling down, depressed, or hopeless?"');
  });

  describe('when the senior wants more than a check-in', () => {
    it('offers to tell someone rather than staying on the line', () => {
      expect(prompt).toMatch(/lonely, that they miss someone, or that they would like to keep talking/);
      expect(prompt).toContain('"Would you like me to tell your family or a friend that you would like a phone call?"');
      expect(prompt).toMatch(/you have to go soon/);
    });

    it('reads a spoken number back one digit at a time, which is the only way to catch a wrong one', () => {
      expect(prompt).toMatch(/read every digit back to them one at a time/);
      expect(prompt).toMatch(/Do not shorten it, do not group the digits/);
    });

    it('takes no for an answer and promises nothing on the other person\u2019s behalf', () => {
      expect(prompt).toMatch(/do not ask again in this call/);
      expect(prompt).toMatch(/Never promise that the person will call/);
    });
  });

  it('holds a sensitive question back until the senior has settled', () => {
    const sensitive = composeKopiChatPrompt('Auntie Mei', [], undefined, [getCheckItem('uls3.isolated')]);
    expect(sensitive).toMatch(/Ask this one late in the call, gently/);
    const plain = composeKopiChatPrompt('Auntie Mei', [], undefined, [getCheckItem('aac.out_weekly')]);
    expect(plain).not.toMatch(/late in the call/);
  });
});

describe('extractPriorCallContext', () => {
  const analysed = (
    id: string,
    date: string,
    memory: CallMemory,
    intake: 'normal' | 'poor' = 'normal',
    pain?: CallRecord['analysis'] extends infer A ? (A extends { pain?: infer P } ? P : never) : never,
  ): CallRecord => ({
    id,
    residentId: 'res-1',
    source: 'live',
    status: 'completed',
    channel: 'pstn',
    startedAt: `${date}T01:00:00.000Z`,
    localDate: date,
    analysisPending: false,
    createdAt: `${date}T01:00:00.000Z`,
    analysis: { at: `${date}T01:10:00.000Z`, turns: 1, intake: { date, status: intake }, ...(pain ? { pain } : {}), memory },
  });

  it('keeps the newest facts, drops duplicates, and follows up poor meals and body aches', () => {
    const calls = [
      analysed('new', '2026-10-02', { topics: ['Rachel\nvisiting'], plans: ['kopi at void deck'], likes: ['teh-o'] }, 'poor', {
        date: '2026-10-02',
        severity: 'mild',
        area: 'knee',
      }),
      analysed('old', '2026-10-01', { topics: ['kopi at void deck'], plans: ['a '.repeat(80)], likes: ['teh-o'] }),
      { ...analysed('skip', '2026-09-30', { topics: ['ignored'], plans: [], likes: [] }), analysis: undefined },
    ];
    const prior = extractPriorCallContext(calls);
    expect(prior.mealFollowUp).toBe(true);
    expect(prior.painFollowUp).toEqual({ area: 'knee', severity: 'mild' });
    expect(prior.facts[0]).toBe('(2026-10-02) plan: kopi at void deck');
    expect(prior.facts).toContain('(2026-10-02) talked about: Rachel visiting');
    expect(prior.facts.filter((f) => f.includes('teh-o'))).toHaveLength(1);
    expect(prior.facts.some((f) => f.includes('ignored'))).toBe(false);
    expect(prior.facts.every((f) => f.length < 160)).toBe(true);

    const prompt = composeKopiChatPrompt('Auntie Mei', [], prior);
    expect(prompt).toContain('Notes from earlier calls');
    expect(prompt).toContain('had not been eating well');
    expect(prompt).toContain('knee soreness');
    expect(composeKopiChatPrompt('Auntie Mei', [], { facts: [], mealFollowUp: false })).not.toContain('Notes from earlier calls');
  });

  it('caps the list at ten facts', () => {
    const memory = { topics: Array.from({ length: 12 }, (_, i) => `topic ${i}`), plans: [], likes: [] };
    expect(extractPriorCallContext([analysed('c', '2026-10-02', memory)]).facts).toHaveLength(10);
  });
});

describe('cues', () => {
  it('are system messages addressed with the name', () => {
    for (const cue of [buildGreetingCue('Auntie Mei'), buildReconnectedCue('Auntie Mei'), buildTimeLimitCue('Auntie Mei'), buildEmergencyReassuranceCue('Auntie Mei')]) {
      expect(cue.startsWith('[System]')).toBe(true);
      expect(cue).toContain('Auntie Mei');
    }
    expect(buildTimeLimitCue('Auntie Mei')).toContain('end_call');
  });

  it('ask when it started, which is what decides a stroke treatment', () => {
    expect(buildEmergencyReassuranceCue('Auntie Mei')).toMatch(/ask once, gently, when it started/);
    expect(EMERGENCY_TOOL_GUIDANCE).toMatch(/ask once, gently, when it started/);
  });

  it('advise calling 995 (SCDF) during an emergency', () => {
    expect(buildEmergencyReassuranceCue('Auntie Mei')).toMatch(/nine nine five \(995\) for an SCDF ambulance/);
    expect(EMERGENCY_TOOL_GUIDANCE).toMatch(/nine nine five \(995\) for an SCDF ambulance/);
    expect(EMERGENCY_TOOL_GUIDANCE).toMatch(/family and care staff/);
  });
});

describe('approved staff follow-up question', () => {
  const QUESTION = 'Did you sleep well last night?';

  it('is put once, word for word, without saying who asked or why', () => {
    const prompt = composeKopiChatPrompt('Auntie Mei', [], undefined, [], { followUp: QUESTION });
    expect(prompt).toContain(`in exactly these words, and then listen: "${QUESTION}"`);
    expect(prompt).toMatch(/Do not reword it, do not say who asked it or why/);
    expect(prompt).toMatch(/do not ask it again/);
    expect(prompt).toMatch(/already asked it/);
  });

  it('is not in the prompt of a call that was not handed one', () => {
    expect(composeKopiChatPrompt('Auntie Mei')).not.toContain('care team asked you to put today');
    expect(composeKopiChatPrompt('Auntie Mei', [], undefined, [], { unscheduled: true })).not.toContain('care team asked you to put today');
  });

  it('comes with the set questions rather than instead of them', () => {
    const prompt = composeKopiChatPrompt('Auntie Mei', [], undefined, [getCheckItem('uls3.left_out')], { followUp: QUESTION });
    expect(prompt).toContain("Today's set questions.");
    expect(prompt).toContain(QUESTION);
  });
});
