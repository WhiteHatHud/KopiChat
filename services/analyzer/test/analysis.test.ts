import { decodePcmWav, type CallSpeechSample, type Turn } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import {
  derivePainObservation,
  evaluateCall,
  groundAcuteSymptoms,
  groundCallbackRequest,
  groundCheckAnswers,
  type AnalysisInput,
} from '../src/analysis.js';
import { call, NOW, recording, resident, review, TRANSCRIPT } from './fixtures.js';

function input(overrides: Partial<AnalysisInput> = {}): AnalysisInput {
  return { resident: resident(), call: call(), transcript: TRANSCRIPT, history: [], review: review(), model: 'gemini-test', now: NOW, ...overrides };
}

const rules = (i: AnalysisInput) => evaluateCall(i).detections.map((d) => d.rule);

describe('screening answer grounding', () => {
  const t: Turn[] = [
    { speaker: 'agent', text: 'How often do you feel left out?', startMs: 0, endMs: 1000 },
    { speaker: 'resident', text: 'Oh, some of the time I suppose.', startMs: 1200, endMs: 2500 },
  ];
  const ground = (answers: { itemId: string; answer: string; turn: number }[]) =>
    groundCheckAnswers(review({ answers }), t, '2026-10-02');

  it('records the option the resident chose, dated to the call', () => {
    expect(ground([{ itemId: 'uls3.left_out', answer: 'Some of the time', turn: 1 }])).toEqual([
      { date: '2026-10-02', itemId: 'uls3.left_out', option: 1 },
    ]);
  });

  it('accepts an option whose case differs from the published label', () => {
    expect(ground([{ itemId: 'uls3.left_out', answer: 'some of the time', turn: 1 }])[0]!.option).toBe(1);
  });

  it('drops an answer credited to KopiChat rather than the resident', () => {
    expect(ground([{ itemId: 'uls3.left_out', answer: 'Often', turn: 0 }])).toEqual([]);
  });

  it('drops an item that is not in the vocabulary', () => {
    expect(ground([{ itemId: 'uls3.invented', answer: 'Often', turn: 1 }])).toEqual([]);
  });

  it('drops an option the question never offered', () => {
    expect(ground([{ itemId: 'uls3.left_out', answer: 'Nearly every day', turn: 1 }])).toEqual([]);
  });

  it('keeps one answer per question when the model repeats itself', () => {
    const twice = ground([
      { itemId: 'uls3.left_out', answer: 'Often', turn: 1 },
      { itemId: 'uls3.left_out', answer: 'Hardly ever or never', turn: 1 },
    ]);
    expect(twice).toHaveLength(1);
    expect(twice[0]!.option).toBe(0);
  });

  it('stores the answers on the call, and leaves the field off when there are none', () => {
    const asked = evaluateCall(
      input({
        transcript: t,
        review: review({ answers: [{ itemId: 'uls3.left_out', answer: 'Often', turn: 1 }] }),
      }),
    );
    expect(asked.update.analysis.answers).toEqual([
      { date: '2026-10-02', itemId: 'uls3.left_out', option: 2 },
    ]);
    expect(evaluateCall(input()).update.analysis.answers).toBeUndefined();
  });
});

describe('callback request grounding', () => {
  const t: Turn[] = [
    { speaker: 'agent', text: 'Would you like me to tell your family or a friend that you would like a phone call?', startMs: 0, endMs: 3000 },
    { speaker: 'resident', text: 'Yes please, my daughter Alice, her number is 9123 4567.', startMs: 3200, endMs: 8000 },
    { speaker: 'agent', text: 'Let me read that back: nine, one, two, three, four, five, six, seven. Is that right?', startMs: 8200, endMs: 14000 },
    { speaker: 'resident', text: 'That is right, thank you.', startMs: 14200, endMs: 15500 },
  ];
  const ground = (contactRequest: { who: string; confirmed: boolean; turn: number } | undefined) =>
    groundCallbackRequest(review({ contactRequest }), t);

  it('reads the +65 number out of the resident turn the request came from', () => {
    expect(ground({ who: 'my daughter Alice', confirmed: true, turn: 1 })).toEqual({
      who: 'my daughter Alice',
      number: '+6591234567',
      confirmed: true,
      turn: 1,
    });
  });

  it('keeps the request without a number when nothing was confirmed', () => {
    expect(ground({ who: 'my daughter', confirmed: false, turn: 1 })).toEqual({ who: 'my daughter', confirmed: false, turn: 1 });
  });

  it('will not take a number from a turn that has none, however sure the model is', () => {
    expect(ground({ who: 'my daughter', confirmed: true, turn: 3 })).toEqual({ who: 'my daughter', confirmed: false, turn: 3 });
  });

  it('drops a request credited to KopiChat rather than the resident', () => {
    expect(ground({ who: 'my daughter', confirmed: true, turn: 2 })).toBeNull();
  });

  it('drops a request with nobody named in it', () => {
    expect(ground({ who: '  ', confirmed: true, turn: 1 })).toBeNull();
    expect(ground(undefined)).toBeNull();
  });

  it('stores the request on the call, and leaves the field off when there was none', () => {
    const asked = evaluateCall(input({ transcript: t, review: review({ contactRequest: { who: 'my daughter Alice', confirmed: true, turn: 1 } }) }));
    expect(asked.update.analysis.contactRequest).toEqual({ who: 'my daughter Alice', number: '+6591234567', confirmed: true, turn: 1 });
    expect(evaluateCall(input()).update.analysis.contactRequest).toBeUndefined();
  });
});

describe('acute symptom grounding', () => {
  const t: Turn[] = [
    { speaker: 'agent', text: 'How are you?', startMs: 0, endMs: 1000 },
    { speaker: 'resident', text: "Aiyah, nothing serious lah, my chest feels a bit tight only, later see how.", startMs: 1500, endMs: 5000 },
  ];

  it('keeps a verbatim quote from the cited resident turn', () => {
    const [g] = groundAcuteSymptoms(
      review({ acuteSymptoms: [{ turn: 1, quote: 'my chest feels a bit tight only', symptom: 'chest tightness', confidence: 0.7 }] }),
      t,
      'c1',
    );
    expect(g!.evidence).toEqual({ callId: 'c1', quote: 'my chest feels a bit tight only', startMs: 1500, endMs: 5000 });
  });

  it('replaces a paraphrased quote with the resident turn itself', () => {
    const [g] = groundAcuteSymptoms(review({ acuteSymptoms: [{ turn: 1, quote: 'chest pain', symptom: 'chest', confidence: 0.6 }] }), t, 'c1');
    expect(g!.evidence.quote).toBe(t[1]!.text);
  });

  it('finds the resident turn when the model cites the wrong turn, and drops unsupported claims', () => {
    const r = review({
      acuteSymptoms: [
        { turn: 0, quote: 'my chest feels a bit tight', symptom: 'chest', confidence: 0.6 },
        { turn: 7, quote: 'I fell down', symptom: 'fall', confidence: 0.9 },
        { turn: 0, quote: '', symptom: 'none', confidence: 0.9 },
      ],
    });
    const g = groundAcuteSymptoms(r, t, 'c1');
    expect(g).toHaveLength(1);
    expect(g[0]!.evidence.startMs).toBe(1500);
  });
});

describe('evaluateCall', () => {
  it('stores summaries, memory and intake from the model', () => {
    const { update } = evaluateCall(input());
    expect(update.summary).toEqual(review().staffSummary);
    expect(update.familySummary).toEqual(review().familySummary);
    expect(update.analysis).toEqual({
      at: NOW.toISOString(),
      model: 'gemini-test',
      turns: 4,
      intake: { date: '2026-10-02', status: 'normal', fluids: 'normal' },
      memory: review().memory,
    });
    expect(update.speech).toMatchObject({ callId: '2026-10-02-1', usable: false, exclusionReasons: ['too_little_speech'] });
    expect(update.speech!.features.topicCoherence).toBe(0.9);
  });

  it('stores wellbeing tags checked against the transcript, with domain states and the headline', () => {
    const r = review({
      tags: [
        { id: 'food.ate_little', turn: 3, basis: 'said', confidence: 0.95 },
        { id: 'food.pizza_night', turn: 3, basis: 'said', confidence: 0.99 },
        { id: 'social.family_contact', turn: 2, basis: 'said', confidence: 0.9 },
        { id: 'mood.lonely', turn: 1, basis: 'inferred', confidence: 0.6 },
        { id: 'mood.looking_forward', turn: 1, basis: 'inferred', confidence: 0.92 },
      ],
    });
    const { update } = evaluateCall(input({ review: r }));
    expect(update.wellbeing!.tags).toEqual([
      { id: 'food.ate_little', turn: 3, basis: 'said', confidence: 0.95 },
      { id: 'mood.looking_forward', turn: 1, basis: 'inferred', confidence: 0.92 },
    ]);
    expect(update.wellbeing!.domains).toMatchObject({ food: 'concern', mood: 'good', social: 'unmentioned', body: 'unmentioned' });
    expect(update.wellbeing!.headline).toBe(review().headline);
    expect(evaluateCall(input({ review: review({ headline: 'She said "I am fine".' }) })).update.wellbeing).not.toHaveProperty('headline');
  });

  it('keeps I1 and I2 results when the tags change', () => {
    const poor = { intake: { status: 'poor' as const, fluids: 'unknown' as const, reportedPoorDays: 3, evidenceTurns: [3] } };
    const tagged = evaluateCall(input({ review: review(poor) })).detections;
    const untagged = evaluateCall(input({ review: review({ ...poor, tags: [], headline: '' }) })).detections;
    expect(untagged).toEqual(tagged);
    expect(tagged.map((d) => d.rule)).toEqual(['I2']);
  });

  it('runs the deterministic checks when the model is unavailable', () => {
    const t: Turn[] = [...TRANSCRIPT, { speaker: 'resident', text: "I can't breathe properly.", startMs: 18000, endMs: 20000 }];
    const r = evaluateCall(input({ transcript: t, review: null, modelError: 'Gemini request failed: 503' }));
    expect(r.update.summary).toBeUndefined();
    expect(r.update.wellbeing).toBeUndefined();
    expect(r.update.analysis).toMatchObject({ intake: { status: 'unknown' }, memory: { topics: [], plans: [], likes: [] }, error: 'Gemini request failed: 503' });
    expect(r.update.analysis.model).toBeUndefined();
    expect(r.detections.map((d) => d.rule)).toEqual(['I1']);
    expect(r.detections[0]!.evidence[0]!.quote).toBe("I can't breathe properly.");
  });

  it('derives the call date in Asia/Singapore when the call has none', () => {
    // 16:00 UTC is 00:00 the next day in Asia/Singapore (UTC+8).
    const c = call({ startedAt: '2026-10-01T16:00:00.000Z' });
    delete c.localDate;
    expect(evaluateCall(input({ call: c })).update.analysis.intake.date).toBe('2026-10-02');
  });

  describe('I1 after the call', () => {
    const hedged = review({ acuteSymptoms: [{ turn: 1, quote: 'a little tired', symptom: 'Unusual fatigue', confidence: 0.55 }] });

    it('raises understated complaints the model found', () => {
      const [d] = evaluateCall(input({ review: hedged })).detections;
      expect(d).toMatchObject({ rule: 'I1', urgency: 'emergency', confidence: 0.55, summary: 'Possible emergency found when reviewing the call (Unusual fatigue)' });
      expect(d!.evidence).toEqual([{ callId: '2026-10-02-1', quote: 'a little tired', startMs: 4500, endMs: 9000 }]);
    });

    it('catches Singlish hedged chest tightness even without the model', () => {
      const t: Turn[] = [
        { speaker: 'agent', text: 'How are you feeling today?', startMs: 0, endMs: 1000 },
        { speaker: 'resident', text: 'Aiyah, nothing serious lah, chest a bit tight only, later see how.', startMs: 1500, endMs: 5000 },
      ];
      const [d] = evaluateCall(input({ transcript: t, review: null })).detections;
      expect(d).toMatchObject({ rule: 'I1', urgency: 'emergency' });
      expect(d!.evidence[0]!.quote).toContain('chest a bit tight only');
    });

    it('merges rule and model findings for the same words', () => {
      const t: Turn[] = [{ speaker: 'resident', text: 'I have chest pain.', startMs: 0, endMs: 1000 }];
      const r = review({ acuteSymptoms: [{ turn: 0, quote: 'I have chest pain.', symptom: 'Chest pain', confidence: 0.95 }] });
      const [d] = evaluateCall(input({ transcript: t, review: r })).detections;
      expect(d!.evidence).toHaveLength(1);
      expect(d!.confidence).toBe(0.95);
    });

    it('uses a generic summary when no symptom is known', () => {
      const t: Turn[] = [{ speaker: 'resident', text: "I can't breathe.", startMs: 0, endMs: 1000 }];
      expect(evaluateCall(input({ transcript: t, review: null })).detections[0]!.summary).toBe('Possible emergency found when reviewing the call');
    });

    it('is skipped when the emergency was already raised during the call', () => {
      const c = call({ emergency: { at: NOW.toISOString(), caseId: 'case-9', quote: 'I am tired' } });
      expect(rules(input({ call: c, review: hedged }))).toEqual([]);
    });
  });

  describe('I2 nutrition & hydration', () => {
    const poor = review({ intake: { status: 'poor', fluids: 'unknown', reportedPoorDays: 0, evidenceTurns: [3] } });

    it('watches a single day of poor intake, quoting the cited turn', () => {
      const [d] = evaluateCall(input({ review: poor })).detections;
      expect(d).toMatchObject({ rule: 'I2', urgency: 'watch', poorIntakeDays: 1, summary: 'Has not been eating enough' });
      expect(d!.evidence.map((e) => e.quote)).toEqual([TRANSCRIPT[3]!.text]);
    });

    it('is urgent when the resident reports several days (including Singlish makan)', () => {
      const singlish: Turn[] = [
        { speaker: 'agent', text: 'Have you eaten today?', startMs: 0, endMs: 1500 },
        { speaker: 'resident', text: "Aiyah, haven't makan properly for three days lah, just kopi only.", startMs: 2000, endMs: 6000 },
      ];
      const [d] = evaluateCall(
        input({
          transcript: singlish,
          review: review({ intake: { status: 'poor', fluids: 'unknown', reportedPoorDays: 3, evidenceTurns: [] } }),
        }),
      ).detections;
      expect(d).toMatchObject({ rule: 'I2', urgency: 'urgent', poorIntakeDays: 3, summary: 'Has not been eating enough for 3 days' });
      expect(d!.evidence.map((e) => e.quote)).toEqual([singlish[1]!.text]);
    });

    it('counts consecutive poor days from earlier calls', () => {
      const yesterday = call({
        id: '2026-10-01-1',
        startedAt: '2026-10-01T02:00:00.000Z',
        analysisPending: false,
        analysis: { at: '', turns: 4, intake: { date: '2026-10-01', status: 'poor' }, memory: { topics: [], plans: [], likes: [] } },
      });
      const old = call({
        id: '2026-09-20-1',
        startedAt: '2026-09-20T02:00:00.000Z',
        analysis: { at: '', turns: 4, intake: { date: '2026-09-20', status: 'poor' }, memory: { topics: [], plans: [], likes: [] } },
      });
      const unanalysed = call({ id: '2026-09-30-1', startedAt: '2026-09-30T02:00:00.000Z' });
      const [d] = evaluateCall(input({ review: poor, history: [yesterday, old, unanalysed] })).detections;
      expect(d).toMatchObject({ rule: 'I2', urgency: 'urgent', poorIntakeDays: 2 });
    });

    it('does not alert when today was normal or unknown', () => {
      const yesterday = call({
        id: '2026-10-01-1',
        startedAt: '2026-10-01T02:00:00.000Z',
        analysis: { at: '', turns: 4, intake: { date: '2026-10-01', status: 'poor' }, memory: { topics: [], plans: [], likes: [] } },
      });
      expect(rules(input({ history: [yesterday] }))).toEqual([]);
      expect(rules(input({ review: review({ intake: { status: 'unknown', fluids: 'unknown', reportedPoorDays: 0, evidenceTurns: [] } }) }))).toEqual([]);
    });
  });

  describe('I4 silence as a signal', () => {
    const silent = (endedBy: 'silent_after_greeting' | 'stopped_responding', overrides = {}) =>
      input({
        call: call({ conversation: { endedBy, at: NOW.toISOString() }, ...overrides }),
        transcript: [],
        review: null,
      });

    it('raises a case when the resident answered and never spoke', () => {
      const [d] = evaluateCall(silent('silent_after_greeting')).detections;
      expect(d).toMatchObject({ rule: 'I4', urgency: 'urgent', confidence: 1, noResponse: 'silent_after_greeting' });
      expect(d!.evidence).toEqual([]);
    });

    it('stays quiet about one call that trailed off', () => {
      expect(rules(silent('stopped_responding'))).toEqual([]);
    });

    it('raises a case once trailing off happens again within the week', () => {
      const earlier = call({ id: '2026-10-01-1', startedAt: '2026-10-01T02:00:00.000Z', conversation: { endedBy: 'stopped_responding', at: '' } });
      const [d] = evaluateCall({ ...silent('stopped_responding'), history: [earlier] }).detections;
      expect(d).toMatchObject({ rule: 'I4', urgency: 'watch', noResponse: 'stopped_responding' });
      expect(d!.summary).toContain('2 recent calls');
    });

    it('does not count an old call or a different ending towards the run', () => {
      const lastMonth = call({ id: '2026-09-01-1', startedAt: '2026-09-01T02:00:00.000Z', conversation: { endedBy: 'stopped_responding', at: '' } });
      const normal = call({ id: '2026-10-01-1', startedAt: '2026-10-01T02:00:00.000Z' });
      expect(rules({ ...silent('stopped_responding'), history: [lastMonth, normal] })).toEqual([]);
    });

    it('says nothing about a call that ended normally', () => {
      expect(rules(input({ review: null }))).toEqual([]);
    });
  });

  describe('I5 body pain & aches', () => {
    it('extracts mild body pain, persists CallAnalysis.pain, and suggests gentle exercises (watch)', () => {
      const t: Turn[] = [
        { speaker: 'agent', text: 'How are you feeling today?', startMs: 0, endMs: 1500 },
        { speaker: 'resident', text: 'Aiyah, nothing serious lah, my knee a bit stiff this morning only.', startMs: 2000, endMs: 5500 },
      ];
      const r = evaluateCall(
        input({
          transcript: t,
          review: review({ pain: { severity: 'mild', area: 'knee', quote: 'my knee a bit stiff this morning only', evidenceTurns: [1] } }),
        }),
      );
      expect(r.update.analysis.pain).toEqual({ date: '2026-10-02', severity: 'mild', area: 'knee' });
      const d = r.detections.find((x) => x.rule === 'I5')!;
      expect(d).toMatchObject({
        rule: 'I5',
        urgency: 'watch',
        painDays: 1,
        painArea: 'knee',
        painGuidance: 'gentle_exercises',
      });
      expect(d.summary).toContain('gentle stretching');
      expect(d.evidence[0]!.quote).toContain('my knee a bit stiff');
    });

    it('escalates persistent multi-day mild pain across calls to connect_doctor (action)', () => {
      const yesterday = call({
        id: '2026-10-01-1',
        startedAt: '2026-10-01T02:00:00.000Z',
        analysisPending: false,
        analysis: {
          at: '',
          turns: 2,
          intake: { date: '2026-10-01', status: 'normal' },
          pain: { date: '2026-10-01', severity: 'mild', area: 'back' },
          memory: { topics: [], plans: [], likes: [] },
        },
      });
      const t: Turn[] = [
        { speaker: 'agent', text: 'How is your back today?', startMs: 0, endMs: 1500 },
        { speaker: 'resident', text: 'Still got a bit of back ache today lah.', startMs: 2000, endMs: 5000 },
      ];
      const r = evaluateCall(
        input({
          transcript: t,
          history: [yesterday],
          review: review({ pain: { severity: 'mild', area: 'back', evidenceTurns: [1] } }),
        }),
      );
      const d = r.detections.find((x) => x.rule === 'I5')!;
      expect(d).toMatchObject({
        rule: 'I5',
        urgency: 'action',
        painDays: 2,
        painArea: 'back',
        painGuidance: 'connect_doctor',
      });
      expect(d.summary).toContain('GP, polyclinic, or community nurse');
    });

    it('escalates severe Singlish pain ("knee very pain lah, cannot walk") to urgent + connect_doctor', () => {
      const t: Turn[] = [
        { speaker: 'agent', text: 'How are you today?', startMs: 0, endMs: 1500 },
        { speaker: 'resident', text: 'My knee very pain lah, cannot walk down to the kopitiam.', startMs: 2000, endMs: 6000 },
      ];
      const r = evaluateCall(
        input({
          transcript: t,
          review: review({
            pain: {
              severity: 'severe',
              area: 'knee',
              limitsDailyActivity: true,
              reportedPainDays: 2,
              quote: 'My knee very pain lah, cannot walk down to the kopitiam.',
            },
          }),
        }),
      );
      expect(r.update.analysis.pain).toEqual({
        date: '2026-10-02',
        severity: 'severe',
        area: 'knee',
        limitsDailyActivity: true,
        reportedPainDays: 2,
      });
      const d = r.detections.find((x) => x.rule === 'I5')!;
      expect(d).toMatchObject({
        rule: 'I5',
        urgency: 'urgent',
        painDays: 2,
        painArea: 'knee',
        painGuidance: 'connect_doctor',
      });
    });

    it('captures body pain deterministically via scanBodyPainUtterance even when the model is unavailable', () => {
      const t: Turn[] = [
        { speaker: 'agent', text: 'How are you feeling today?', startMs: 0, endMs: 1500 },
        { speaker: 'resident', text: 'Aiyah, my knee very pain lah, cannot walk properly.', startMs: 2000, endMs: 6000 },
      ];
      const r = evaluateCall(input({ transcript: t, review: null, modelError: 'Gemini request failed: 503' }));
      expect(r.update.analysis.pain).toEqual({
        date: '2026-10-02',
        severity: 'severe',
        area: 'knee',
        limitsDailyActivity: true,
      });
      const d = r.detections.find((x) => x.rule === 'I5')!;
      expect(d).toMatchObject({
        rule: 'I5',
        urgency: 'urgent',
        painArea: 'knee',
        painGuidance: 'connect_doctor',
      });
      expect(d.evidence[0]!.quote).toBe(t[1]!.text);
    });

    it('upgrades understated model severity when deterministic scan hears severe Singlish pain', () => {
      const t: Turn[] = [{ speaker: 'resident', text: 'My knee very pain lah, gao lat, cannot sleep.', startMs: 1000, endMs: 4000 }];
      const { pain } = derivePainObservation(review({ pain: { severity: 'mild', area: 'knee' } }), t, '2026-10-02');
      expect(pain).toEqual({ date: '2026-10-02', severity: 'severe', area: 'knee', limitsDailyActivity: true });
    });

    it('does not emit I5 or persist pain when no body pain was reported', () => {
      const r = evaluateCall(input());
      expect(r.update.analysis.pain).toBeUndefined();
      expect(r.detections.filter((d) => d.rule === 'I5')).toEqual([]);
    });
  });

  describe('I3 speech baseline', () => {
    const features = (o: Partial<CallSpeechSample['features']> = {}) => ({
      lexicalDiversity: 0.8,
      repairRate: 1,
      responseLatencyMs: 800,
      topicCoherence: 0.9,
      ...o,
    });
    const sample = (id: string, at: string, f = features()): CallSpeechSample => ({ callId: id, at, features: f, usable: true, exclusionReasons: [] });
    const past = (id: string, at: string, f?: CallSpeechSample['features']) =>
      call({ id, startedAt: at, analysisPending: false, speech: sample(id, at, f) });
    const baseline = Array.from({ length: 8 }, (_, i) =>
      past(`b${i}`, `2026-08-${String(2 + i * 3).padStart(2, '0')}T02:00:00.000Z`, features({ lexicalDiversity: 0.78 + (i % 3) * 0.02, responseLatencyMs: 700 + (i % 4) * 100 })),
    );
    const slow = features({ responseLatencyMs: 6000, repairRate: 12, topicCoherence: 0.3, lexicalDiversity: 0.5 });
    const recent = [past('r1', '2026-09-29T02:00:00.000Z', slow), past('r2', '2026-09-30T02:00:00.000Z', slow)];
    const words = 'um I went to the the market and er I bought some uh fish and rice and then I mean I came home and um sat down for a while'.split(' ');
    const long: Turn[] = [
      { speaker: 'agent', text: 'What did you do yesterday?', startMs: 0, endMs: 2000 },
      { speaker: 'resident', text: [...words, ...words, ...words].join(' '), startMs: 8000, endMs: 30000 },
    ];
    const slowReview = review({ topicCoherence: 0.3 });

    it('flags a clear change from the resident\'s own baseline', () => {
      const r = evaluateCall(input({ transcript: long, review: slowReview, history: [...baseline, ...recent] }));
      const d = r.detections.find((x) => x.rule === 'I3')!;
      expect(d).toMatchObject({ urgency: 'action', evidence: [{ callId: '2026-10-02-1', startMs: 8000 }] });
      expect(d.changeMagnitude).toBeGreaterThan(2);
      expect(d.confidence).toBeLessThanOrEqual(0.9);
      expect(d.summary).toContain('Response time is longer than usual');
      expect(d.summary).not.toMatch(/trend/i);
      expect(r.update.speech!.usable).toBe(true);
    });

    it('records which call the change came from and which features moved, for the comparison', () => {
      const r = evaluateCall(input({ transcript: long, review: slowReview, history: [...baseline, ...recent] }));
      const d = r.detections.find((x) => x.rule === 'I3')!;
      expect(d.speechChange).toMatchObject({ callId: '2026-10-02-1' });
      expect(d.speechChange!.recentCallIds!.at(-1)).toBe('2026-10-02-1');
      expect(d.speechChange!.recentCallIds!.length).toBeGreaterThanOrEqual(3);
      expect(d.speechChange!.contributors.map((c) => c.feature)).toContain('responseLatencyMs');
    });

    it('words the trend so a flat one does not read as "no change"', () => {
      const growing = [3000, 4500, 6000].map((ms, i) =>
        past(`g${i}`, `2026-09-2${7 + i}T02:00:00.000Z`, features({ responseLatencyMs: ms, repairRate: 1 + i * 4 })),
      );
      const worse = evaluateCall(input({ transcript: long, review: slowReview, history: [...baseline, ...growing] })).detections.find((x) => x.rule === 'I3')!;
      expect(worse.trend).toBe('worsening');
      expect(worse.summary).toMatch(/; getting worse over recent calls$/);

      const today = evaluateCall(input({ transcript: long, review: slowReview, history: baseline })).update.speech!.features;
      const same = ['f1', 'f2', 'f3'].map((id, i) => past(id, `2026-09-2${7 + i}T02:00:00.000Z`, today));
      const flat = evaluateCall(input({ transcript: long, review: slowReview, history: [...baseline, ...same] })).detections.find((x) => x.rule === 'I3')!;
      expect(flat.trend).toBe('stable');
      expect(flat.summary).toBe(flat.summary.split('; ').filter((s) => /than usual$/.test(s)).join('; '));
    });

    it('quotes the longest things the resident said', () => {
      const r = evaluateCall(
        input({
          transcript: [{ speaker: 'resident', text: 'Yes.', startMs: 0, endMs: 400 }, ...long],
          review: slowReview,
          history: [...baseline, ...recent],
        }),
      );
      const d = r.detections.find((x) => x.rule === 'I3')!;
      expect(d.evidence.map((e) => e.startMs)).toEqual([8000, 0]);
    });

    it('quotes the moments in the recording that show the change', () => {
      const r = evaluateCall(
        input({
          transcript: long,
          review: slowReview,
          history: [...baseline, ...recent],
          timing: {
            responseLatencyMs: 6000,
            repairRate: 12,
            examples: [
              { kind: 'slow_response', quote: 'um I went to the market', startMs: 8000 },
              { kind: 'repetition', quote: 'the the market' },
              { kind: 'false_start', quote: 'vi- visiting', startMs: 21000 },
              { kind: 'correction', quote: 'Tuesday, no, Wednesday', startMs: 25000 },
            ],
          },
          audioQuality: 0.9,
        }),
      );
      const d = r.detections.find((x) => x.rule === 'I3')!;
      expect(d.evidence).toEqual([
        { callId: '2026-10-02-1', quote: 'um I went to the market', startMs: 8000 },
        { callId: '2026-10-02-1', quote: 'the the market' },
        { callId: '2026-10-02-1', quote: 'vi- visiting', startMs: 21000 },
      ]);
      expect(r.update.speech!.measuredFrom).toBe('audio');
    });

    it('falls back to long answers when the recording shows nothing that changed', () => {
      const flat = recent.map((c) => ({ ...c, speech: { ...c.speech!, features: features({ lexicalDiversity: 0.4, topicCoherence: 0.2 }) } }));
      const r = evaluateCall(
        input({
          transcript: long,
          review: slowReview,
          history: [...baseline, ...flat],
          timing: { responseLatencyMs: 800, repairRate: 1, examples: [{ kind: 'slow_response', quote: 'fine', startMs: 2500 }] },
        }),
      );
      const d = r.detections.find((x) => x.rule === 'I3')!;
      expect(d.summary).not.toContain('Response time');
      expect(d.evidence.map((e) => e.startMs)).toEqual([8000]);
    });

    it('needs a baseline, enough speech and good conditions', () => {
      expect(rules(input({ transcript: long, review: slowReview, history: recent }))).toEqual([]);
      expect(rules(input({ review: slowReview, history: [...baseline, ...recent] }))).toEqual([]);
      expect(rules(input({ transcript: long, review: review({ topicCoherence: 0.3, temporaryCondition: true }), history: [...baseline, ...recent] }))).toEqual([]);
      expect(rules(input({ transcript: long, review: review({ topicCoherence: 0.3, noisy: true }), history: [...baseline, ...recent] }))).toEqual([]);
    });

    it('does not flag speech that matches the baseline', () => {
      const usual = [past('r1', '2026-09-29T02:00:00.000Z'), past('r2', '2026-09-30T02:00:00.000Z')];
      const fine: Turn[] = [
        { speaker: 'agent', text: 'What did you do yesterday?', startMs: 0, endMs: 2000 },
        {
          speaker: 'resident',
          text: 'Yesterday I walked to the little bakery near the MRT station, bought fresh bread, chatted with the owner about her orchids, then visited my friend Auntie Mei who lives nearby. We drank kopi, watched birds outside, laughed about old photographs, planned an outing next month, and later I cooked steamed fish with rice for dinner before reading quietly.',
          startMs: 2800,
          endMs: 30000,
        },
      ];
      expect(rules(input({ transcript: fine, history: [...baseline, ...usual] }))).toEqual([]);
    });

    it('describes a change without a single dominant feature', () => {
      const mild = features({ responseLatencyMs: 1100, repairRate: 1.6, topicCoherence: 0.82, lexicalDiversity: 0.74 });
      const r = evaluateCall(
        input({
          transcript: long,
          review: slowReview,
          history: [...baseline, past('r1', '2026-09-29T02:00:00.000Z', mild), past('r2', '2026-09-30T02:00:00.000Z', mild)],
        }),
      );
      expect(r.detections.find((x) => x.rule === 'I3')?.summary).toBeTruthy();
    });
  });

  it('never raises alerts for imported history, while keeping intake and pain', () => {
    const t: Turn[] = [{ speaker: 'resident', text: "I can't breathe and my knee very pain lah.", startMs: 0, endMs: 1000 }];
    const r = evaluateCall(
      input({
        call: call({ source: 'imported' }),
        transcript: t,
        review: review({
          intake: { status: 'poor', fluids: 'unknown', reportedPoorDays: 3, evidenceTurns: [] },
          pain: { severity: 'moderate', area: 'knee' },
        }),
      }),
    );
    expect(r.detections).toEqual([]);
    expect(r.update.analysis.intake.status).toBe('poor');
    expect(r.update.analysis.pain).toMatchObject({ severity: 'severe', area: 'knee' });
  });
});

describe('exhausted prompt sequence', () => {
  it.each(['silent_after_greeting', 'stopped_responding'] as const)('flags %s as I1 without inventing evidence', (endedBy) => {
    const result = evaluateCall(
      input({ call: call({ conversation: { endedBy, at: NOW.toISOString(), noResponseEscalated: true } }), transcript: [], review: null }),
    );
    expect(result.detections).toHaveLength(1);
    expect(result.detections[0]).toMatchObject({ rule: 'I1', urgency: 'emergency', noResponse: endedBy, evidence: [] });
    expect(result.detections[0]!.summary).toContain('cause is unknown');
  });

  it('does not re-flag an emergency already handled during the call', () => {
    const result = evaluateCall(
      input({
        call: call({
          conversation: { endedBy: 'silent_after_greeting', at: NOW.toISOString(), noResponseEscalated: true },
          emergency: { at: NOW.toISOString(), caseId: 'existing', quote: 'Help me' },
        }),
        transcript: [],
        review: null,
      }),
    );
    expect(result.detections).toEqual([]);
  });

  it('does not duplicate an I1 no-response flag after staff have already handled it', () => {
    const result = evaluateCall(
      input({
        call: call({ conversation: { endedBy: 'silent_after_greeting', at: NOW.toISOString(), noResponseEscalated: true, noResponseCaseId: 'already-flagged' } }),
        transcript: [],
        review: null,
      }),
    );
    expect(result.detections).toEqual([]);
  });
});

describe('answer clips', () => {
  const answered = (turn: number) => review({ answers: [{ itemId: 'uls3.left_out', answer: 'Often', turn }] });

  it('locates a set-question answer in the recording and stores it on the call', () => {
    const r = evaluateCall(input({ audio: decodePcmWav(recording()), review: answered(3) }));
    expect(r.update.analysis.clips).toEqual([
      { itemId: 'uls3.left_out', answer: 'Often', startMs: 11000, endMs: 17000, quote: TRANSCRIPT[3]!.text, responseMs: 1000 },
    ]);
    expect(r.update.analysis.answers).toEqual([{ date: '2026-10-02', itemId: 'uls3.left_out', option: 2 }]);
  });

  it('gives the clip the repairs heard in its answer when the recording was listened to', () => {
    const repairs = [
      { kind: 'false_start' as const, quote: 'grand- grandson', startMs: 7200 },
      { kind: 'repetition' as const, quote: 'a a biscuit', startMs: 15100 },
    ];
    const timing = { responseLatencyMs: 1000, repairRate: 4, examples: [], repairs };
    const r = evaluateCall(input({ audio: decodePcmWav(recording()), review: answered(3), timing }));
    expect(r.update.analysis.clips![0]!.repairs).toEqual([{ kind: 'repetition', quote: 'a a biscuit' }]);
  });

  it('makes no clips for a reconnected call, whose turn times do not follow its first recording', () => {
    for (const reconnected of [call({ streams: 2 }), call({ extraAudioUris: ['gs://kopichat-audio/res-1/2026-10-02-1-2.wav'] })]) {
      const r = evaluateCall(input({ call: reconnected, audio: decodePcmWav(recording()), review: answered(3) }));
      expect(r.update.analysis.clips).toBeUndefined();
      expect(r.update.analysis.answers).toHaveLength(1);
    }
  });

  it('leaves the clips off without a recording, and keeps the answers', () => {
    const r = evaluateCall(input({ review: answered(3) }));
    expect(r.update.analysis.clips).toBeUndefined();
    expect(r.update.analysis.answers).toHaveLength(1);
  });

  it('makes no clips for imported history', () => {
    const r = evaluateCall(input({ audio: decodePcmWav(recording()), review: answered(3), call: call({ source: 'imported' }) }));
    expect(r.update.analysis.clips).toBeUndefined();
  });
});
