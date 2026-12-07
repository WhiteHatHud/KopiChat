import { ANSWER_LABELS, getCheckItem, WELLBEING_TAG_IDS } from '@kopichat/core';
import { describe, expect, it, vi } from 'vitest';
import {
  BODY_PAIN_AREAS,
  buildReviewJsonSchema,
  buildReviewPrompt,
  callReviewSchema,
  CallReviewError,
  GeminiCallReviewer,
  PAIN_SEVERITIES,
  renderTranscriptForReview,
} from '../src/model.js';
import { review, TRANSCRIPT } from './fixtures.js';

function reviewer(impl: () => Promise<{ text?: string }>) {
  const generateContent = vi.fn((_req: unknown) => impl());
  return { generateContent, r: new GeminiCallReviewer({ models: { generateContent } } as never, 'gemini-3.8-flash') };
}

const input = { preferredName: 'Maggie', transcript: TRANSCRIPT, staffLocale: 'en' as const };

describe('prompt', () => {
  it('labels turns with their index and KopiChat speaker', () => {
    const text = renderTranscriptForReview('Maggie', TRANSCRIPT);
    expect(text).toContain('Resident: Maggie');
    expect(text).toContain('[0] KopiChat: Good morning Maggie');
    expect(text).toContain('[3] Resident: Not really');
  });

  it('instructs Singapore English / Singlish hedging, I5 body pain, and AAC care staff summaries', () => {
    const prompt = buildReviewPrompt('en');
    expect(prompt).toContain('KopiChat');
    expect(prompt).toContain('Singapore');
    expect(prompt).toContain('aiyah, nothing serious lah');
    expect(prompt).toContain('chest a bit tight only, later see how');
    expect(prompt).toContain("haven't makan");
    expect(prompt).toContain('knee very pain lah');
    expect(prompt).toContain('pain:');
    expect(prompt).toContain('staffSummary: for Active Ageing Centre (AAC) care staff, in clear English');
    expect(prompt).toContain('familySummary: for family / next-of-kin, in plain, warm English');
    expect(prompt).toMatch(/hedged/);
    expect(prompt).toMatch(/denials/);
  });

  it('requires every field of the review (including pain) in the JSON schema', () => {
    const schema = buildReviewJsonSchema();
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(callReviewSchema.shape).filter((k) => k !== 'followUp').sort());
    expect(Object.keys(buildReviewJsonSchema([], true).properties).sort()).toEqual(Object.keys(callReviewSchema.shape).sort());
    expect(Object.keys(schema.properties).filter((k) => !schema.required.includes(k))).toEqual(['contactRequest']);
    expect(schema.properties.pain.properties.severity.enum).toEqual([...PAIN_SEVERITIES]);
    expect(schema.properties.pain.properties.area.enum).toEqual([...BODY_PAIN_AREAS]);
  });

  it('asks about the follow-up question only on a call that was told to put one', () => {
    const question = 'Did you sleep well last night?';
    expect(buildReviewPrompt('en')).not.toContain('followUp:');
    const prompt = buildReviewPrompt('en', [], { question });
    expect(prompt).toContain(`followUp: KopiChat was asked to put this one question to the resident, word for word: "${question}"`);
    expect(prompt).toMatch(/Do not infer an answer from anything said before the question/);
    const schema = buildReviewJsonSchema([], true);
    expect(schema.required).toContain('followUp');
    expect(schema.properties.followUp!.required).toEqual(['asked', 'askedTurn', 'answerTurn', 'summary']);
  });

  it('lets the model answer only the questions this call asked, with that question\u2019s own options', () => {
    const items = [getCheckItem('uls3.left_out')];
    const answers = buildReviewJsonSchema(items).properties.answers.items;
    expect(answers.properties.itemId.enum).toEqual(['uls3.left_out']);
    expect(answers.properties.answer.enum).toEqual(ANSWER_LABELS);
    expect(buildReviewJsonSchema().properties.answers.items.properties.itemId.enum).toEqual([]);

    const prompt = buildReviewPrompt('en', items);
    expect(prompt).toContain('- uls3.left_out: "How often do you feel left out?" Its answers: Hardly ever or never / Some of the time / Often.');
    expect(prompt).toMatch(/a guessed answer is worse than none/);
    expect(buildReviewPrompt('en')).toMatch(/an empty list, because this call had no set questions/);
  });

  it('lets the model choose tags only from the vocabulary, each citing a turn', () => {
    const item = buildReviewJsonSchema().properties.tags.items;
    expect(item.properties.id.enum).toEqual(WELLBEING_TAG_IDS);
    expect(item.properties.basis.enum).toEqual(['said', 'inferred']);
    expect([...item.required].sort()).toEqual(['basis', 'confidence', 'id', 'turn']);
    const prompt = buildReviewPrompt('en');
    for (const id of WELLBEING_TAG_IDS) expect(prompt).toContain(`- ${id}: `);
    expect(prompt).toContain('- food.ate_little: Ate little (ate much less than usual or no appetite)');
    expect(prompt).toMatch(/chosen ONLY from the list/);
    expect(prompt).toMatch(/headline: one short sentence for family/);
    expect(prompt).toMatch(/no quotes/);
  });
});

describe('callReviewSchema', () => {
  it('parses I5 pain fields and gracefully drops malformed pain payloads', () => {
    const parsed = callReviewSchema.parse({
      ...review(),
      pain: {
        severity: 'moderate',
        area: 'knee',
        limitsDailyActivity: true,
        reportedPainDays: 3,
        quote: 'My knee very pain lah, cannot walk to market.',
        evidenceTurns: [1],
      },
    });
    expect(parsed.pain).toEqual({
      severity: 'moderate',
      area: 'knee',
      limitsDailyActivity: true,
      reportedPainDays: 3,
      quote: 'My knee very pain lah, cannot walk to market.',
      evidenceTurns: [1],
    });

    const none = callReviewSchema.parse({ ...review(), pain: { severity: 'none', area: null, reportedPainDays: 0, quote: null } });
    expect(none.pain).toEqual({ severity: 'none' });

    for (const bad of [null, 'mild', { severity: 'extreme' }, { severity: 'mild', area: 'eyelash' }]) {
      expect(callReviewSchema.parse({ ...review(), pain: bad }).pain).toBeUndefined();
    }
  });

  it('drops malformed tags without failing the review', () => {
    const r = callReviewSchema.parse({
      ...review(),
      tags: [
        { id: 'body.tired', turn: 1, basis: 'said', confidence: 0.9 },
        { id: 'body.tired', turn: -1, basis: 'said', confidence: 0.9 },
        { id: 'body.tired', turn: 1, basis: 'guessed', confidence: 0.9 },
        { id: 'body.tired', turn: 1, basis: 'said', confidence: 3 },
        'body.tired',
      ],
      headline: '  Maggie sounded well.  ',
    });
    expect(r.tags).toEqual([{ id: 'body.tired', turn: 1, basis: 'said', confidence: 0.9 }]);
    expect(r.headline).toBe('Maggie sounded well.');
  });

  it('keeps a well-formed follow-up and drops a malformed one without failing the review', () => {
    const good = { asked: true, askedTurn: 2, answerTurn: 3, summary: '  Slept badly.  ' };
    expect(callReviewSchema.parse({ ...review(), followUp: good }).followUp).toEqual({ ...good, summary: 'Slept badly.' });
    expect(callReviewSchema.parse({ ...review(), followUp: { ...good, answerTurn: null, summary: '' } }).followUp).toEqual({
      ...good,
      answerTurn: null,
      summary: '',
    });
    for (const bad of [null, 'yes', { asked: 'yes' }, { asked: true, askedTurn: -1, answerTurn: 3, summary: 'x' }, { asked: true }]) {
      expect(callReviewSchema.parse({ ...review(), followUp: bad }).followUp).toBeUndefined();
    }
    expect(callReviewSchema.parse(review()).followUp).toBeUndefined();
  });

  it('reads an unusable answer turn as no answer rather than rejecting the follow-up', () => {
    const r = callReviewSchema.parse({ ...review(), followUp: { asked: true, askedTurn: 2, answerTurn: 'later', summary: 'x' } });
    expect(r.followUp).toMatchObject({ asked: true, answerTurn: null });
  });

  it('reads a review without tags or headline as having none, and caps the number of tags', () => {
    const { tags: _t, headline: _h, ...old } = review();
    expect(callReviewSchema.parse(old)).toMatchObject({ tags: [], headline: '' });
    expect(callReviewSchema.parse({ ...old, tags: 'none', headline: 42 })).toMatchObject({ tags: [], headline: '' });
    const many = Array.from({ length: 50 }, () => ({ id: 'body.tired', turn: 1, basis: 'said', confidence: 0.9 }));
    expect(callReviewSchema.parse({ ...old, tags: many, headline: '' }).tags).toHaveLength(30);
  });
});

describe('GeminiCallReviewer', () => {
  it('requests structured JSON and validates it', async () => {
    const { r, generateContent } = reviewer(async () => ({ text: JSON.stringify(review()) }));
    await expect(r.review(input)).resolves.toEqual(review());
    const req = generateContent.mock.calls[0]![0] as { model: string; config: Record<string, unknown> };
    expect(req.model).toBe('gemini-3.8-flash');
    expect(req.config).toMatchObject({ responseMimeType: 'application/json', responseJsonSchema: buildReviewJsonSchema() });
    expect(r.model).toBe('gemini-3.8-flash');
  });

  it('sends the follow-up question and its schema only when the call was told to put one', async () => {
    const question = 'Did you sleep well last night?';
    const { r, generateContent } = reviewer(async () => ({
      text: JSON.stringify({ ...review(), followUp: { asked: true, askedTurn: 2, answerTurn: 3, summary: 'Slept badly.' } }),
    }));
    const out = await r.review({ ...input, followUp: { question } });
    expect(out.followUp).toEqual({ asked: true, askedTurn: 2, answerTurn: 3, summary: 'Slept badly.' });
    const req = generateContent.mock.calls[0]![0] as { config: { systemInstruction: string; responseJsonSchema: { required: string[] } } };
    expect(req.config.systemInstruction).toContain(question);
    expect(req.config.responseJsonSchema.required).toContain('followUp');
  });

  it('treats rate limits, server errors and network errors as retryable', async () => {
    for (const err of [Object.assign(new Error('quota'), { status: 429 }), Object.assign(new Error('down'), { status: 503 }), new Error('ECONNRESET')]) {
      const { r } = reviewer(async () => Promise.reject(err));
      await expect(r.review(input)).rejects.toMatchObject({ name: 'CallReviewError', retryable: true });
    }
  });

  it('treats a bad request as permanent', async () => {
    const { r } = reviewer(async () => Promise.reject(Object.assign(new Error('bad'), { status: 400 })));
    const err = await r.review(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CallReviewError);
    expect((err as CallReviewError).retryable).toBe(false);
  });

  it('retries invalid or incomplete output', async () => {
    for (const text of [undefined, 'not json', JSON.stringify({ ...review(), topicCoherence: 2 }), JSON.stringify({ acuteSymptoms: [] })]) {
      const { r } = reviewer(async () => ({ ...(text === undefined ? {} : { text }) }));
      await expect(r.review(input)).rejects.toMatchObject({ retryable: true });
    }
  });
});
