import { currentBudgetMonth, loadBudgetSettings, recordDirectSpend, type FollowUp } from '@kopichat/core';
import type { StoredCase } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import {
  composeFollowUpPrompt,
  GeminiQuestionWriter,
  QuestionWriterError,
  type QuestionDraft,
  type QuestionRequest,
  type QuestionWriter,
} from '../src/questionWriter.js';
import { call, makeResident, NOW, setup, storedCase } from './helpers.js';

const QUESTION = 'Did you sleep well last night?';

/** A writer that gives back what it is told to, and keeps what it was asked. */
class FakeWriter implements QuestionWriter {
  readonly model = 'fake';
  readonly requests: QuestionRequest[] = [];
  readonly results: (QuestionDraft | Error)[] = [];

  next(...r: (QuestionDraft | Error)[]): this {
    this.results.push(...r);
    return this;
  }

  async write(input: QuestionRequest): Promise<QuestionDraft> {
    this.requests.push(input);
    const r = this.results.shift() ?? { question: QUESTION, summary: 'Checks how they slept.' };
    if (r instanceof Error) throw r;
    return r;
  }
}

async function seeded(opts: { writer?: FakeWriter | null; spend?: boolean } = {}, c: Partial<StoredCase> = {}) {
  const writer = opts.writer === null ? undefined : (opts.writer ?? new FakeWriter());
  const ctx = setup({ ...(writer ? { followUps: { writer } } : {}), ...(opts.spend ? { spend: loadBudgetSettings({}) } : {}) });
  await ctx.store.createResident(makeResident('res-1'));
  await ctx.store.putCase(storedCase(c));
  return { ...ctx, writer };
}

const url = (suffix = '') => `/api/cases/case-1/follow-ups${suffix}`;
const detail = async (ctx: Awaited<ReturnType<typeof seeded>>, token: 'staff' | 'outsider' = 'staff') =>
  (await ctx.app.inject({ method: 'GET', url: '/api/cases/case-1', ...ctx.as(token) })).json();

async function propose(ctx: Awaited<ReturnType<typeof seeded>>, topics = ['sleep']) {
  const res = await ctx.app.inject({ method: 'POST', url: url(), ...ctx.as('staff'), payload: { topics } });
  expect(res.statusCode).toBe(201);
  return res.json().followUp as { id: string; question: string; status: string };
}

const approve = (ctx: Awaited<ReturnType<typeof seeded>>, id: string, question = QUESTION, token: 'staff' | 'outsider' | 'otherStaff' = 'staff') =>
  ctx.app.inject({ method: 'POST', url: url(`/${id}/approve`), ...ctx.as(token), payload: { question } });

describe('asking for a follow-up question', () => {
  it('drafts a question for the topics staff chose and shows it for approval, naming who asked', async () => {
    const ctx = await seeded();
    const res = await ctx.app.inject({ method: 'POST', url: url(), ...ctx.as('staff'), payload: { topics: ['sleep', 'body_pain'] } });
    expect(res.statusCode).toBe(201);
    expect(res.json().followUp).toMatchObject({
      question: QUESTION,
      summary: 'Checks how they slept.',
      status: 'proposed',
      statusLabel: 'Waiting for your approval',
      topics: [
        { id: 'sleep', label: 'Sleep' },
        { id: 'body_pain', label: 'Body aches and mobility' },
      ],
      createdBy: 'staff@example.org',
      result: null,
    });
    expect(ctx.writer!.requests).toEqual([{ topics: ['sleep', 'body_pain'], staffLocale: 'en', avoid: [] }]);

    const d = await detail(ctx);
    expect(d.followUps).toHaveLength(1);
    expect(d.followUpState).toBe('open');
    expect(d.followUpOptions.map((o: { id: string }) => o.id)).toContain('hearing_line');
    expect(d.followUpOptions.map((o: { id: string }) => o.id)).toContain('body_pain');
  });

  it('says a new question can be asked for when none is open, and cannot when the server has no Gemini', async () => {
    expect((await detail(await seeded())).followUpState).toBe('available');
    const off = await seeded({ writer: null });
    expect((await detail(off)).followUpState).toBe('disabled');
    const res = await off.app.inject({ method: 'POST', url: url(), ...off.as('staff'), payload: { topics: ['sleep'] } });
    expect(res.statusCode).toBe(503);
    expect(res.json().reason).toBe('question_unavailable');
  });

  it.each([
    ['nothing chosen', { topics: [] }],
    ['more than three', { topics: ['sleep', 'meals', 'going_out', 'recent_events'] }],
    ['a topic that is not on the list', { topics: ['sleep', 'tell her to take her pills'] }],
    ['anything else in the request', { topics: ['sleep'], question: 'Ask something else' }],
    ['no topics at all', {}],
  ])('refuses %s, and writes nothing', async (_label, payload) => {
    const ctx = await seeded();
    const res = await ctx.app.inject({ method: 'POST', url: url(), ...ctx.as('staff'), payload });
    expect(res.statusCode).toBe(400);
    expect(ctx.writer!.requests).toEqual([]);
    expect((await ctx.store.getCase('case-1'))!.followUps).toBeUndefined();
  });

  it('is not available on an emergency or a closed case, or while another question is open', async () => {
    const emergency = await seeded({}, { rule: 'I1' });
    const e = await emergency.app.inject({ method: 'POST', url: url(), ...emergency.as('staff'), payload: { topics: ['sleep'] } });
    expect(e.statusCode).toBe(409);
    expect(e.json().reason).toBe('follow_up_emergency');
    expect((await detail(emergency)).followUpState).toBe('emergency');

    const closed = await seeded({}, { status: 'closed' });
    const c = await closed.app.inject({ method: 'POST', url: url(), ...closed.as('staff'), payload: { topics: ['sleep'] } });
    expect(c.json().reason).toBe('case_closed');

    const open = await seeded();
    await propose(open);
    const again = await open.app.inject({ method: 'POST', url: url(), ...open.as('staff'), payload: { topics: ['meals'] } });
    expect(again.statusCode).toBe(409);
    expect(again.json().reason).toBe('follow_up_open');
    expect(open.writer!.requests).toHaveLength(1);
  });

  it('is for the case’s own organization: another one is told there is no such case', async () => {
    const ctx = await seeded();
    const res = await ctx.app.inject({ method: 'POST', url: url(), ...ctx.as('outsider'), payload: { topics: ['sleep'] } });
    expect(res.statusCode).toBe(404);
    expect(ctx.writer!.requests).toEqual([]);
    expect((await ctx.app.inject({ method: 'POST', url: url(), payload: { topics: ['sleep'] } })).statusCode).toBe(401);
  });

  it('drafts again when the wording is one a friendly check-in must not use, and never shows that wording', async () => {
    const writer = new FakeWriter().next(
      { question: 'Has your speech changed lately?', summary: 'x' },
      { question: 'Do you have any symptoms today?', summary: 'x' },
      { question: QUESTION, summary: 'Checks how they slept.' },
    );
    const ctx = await seeded({ writer });
    const f = await propose(ctx);
    expect(f.question).toBe(QUESTION);
    expect(writer.requests.map((r) => r.avoid)).toEqual([
      [],
      ['Has your speech changed lately?'],
      ['Has your speech changed lately?', 'Do you have any symptoms today?'],
    ]);
  });

  it('gives up after three unusable drafts and keeps nothing', async () => {
    const bad = { question: 'Tell me about your voice.', summary: 'x' };
    const ctx = await seeded({ writer: new FakeWriter().next(bad, bad, bad) });
    const res = await ctx.app.inject({ method: 'POST', url: url(), ...ctx.as('staff'), payload: { topics: ['sleep'] } });
    expect(res.statusCode).toBe(502);
    expect(res.json().reason).toBe('question_rejected');
    expect((await ctx.store.getCase('case-1'))!.followUps).toBeUndefined();
  });

  it('says so without the provider’s own words when Gemini fails for good, and still charges what a reply cost', async () => {
    const writer = new FakeWriter().next(new QuestionWriterError('Gemini request failed: 400 secret detail', false, { in: 1000, out: 500 }));
    const ctx = await seeded({ writer, spend: true });
    const res = await ctx.app.inject({ method: 'POST', url: url(), ...ctx.as('staff'), payload: { topics: ['sleep'] } });
    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Could not draft a question just now. Try again in a moment.', reason: 'question_unavailable' });
    expect(writer.requests).toHaveLength(1);
    expect((await ctx.store.getSpendLedger(currentBudgetMonth(NOW)))!.spentMicros).toBeGreaterThan(0);
  });

  it('tries again when Gemini fails in a way that may pass, and gives up after three tries', async () => {
    const blip = () => new QuestionWriterError('Gemini request failed: 503', true);
    const recovers = await seeded({ writer: new FakeWriter().next(blip()) });
    expect((await recovers.app.inject({ method: 'POST', url: url(), ...recovers.as('staff'), payload: { topics: ['sleep'] } })).statusCode).toBe(201);
    expect(recovers.writer!.requests).toHaveLength(2);

    const down = await seeded({ writer: new FakeWriter().next(blip(), blip(), blip()) });
    const res = await down.app.inject({ method: 'POST', url: url(), ...down.as('staff'), payload: { topics: ['sleep'] } });
    expect(res.statusCode).toBe(502);
    expect(res.json().reason).toBe('question_unavailable');
    expect(down.writer!.requests).toHaveLength(3);
  });

  it('does not draft once the month’s AI budget is used up', async () => {
    const ctx = await seeded({ spend: true });
    await ctx.store.mutateSpendLedger(currentBudgetMonth(NOW), (l) => recordDirectSpend(l, 10_000_000 * 1_000_000, NOW));
    const res = await ctx.app.inject({ method: 'POST', url: url(), ...ctx.as('staff'), payload: { topics: ['sleep'] } });
    expect(res.statusCode).toBe(503);
    expect(res.json().reason).toBe('budget_exhausted');
    expect(ctx.writer!.requests).toHaveLength(0);
  });

  it('charges each draft to the month’s AI spend', async () => {
    const ctx = await seeded({ writer: new FakeWriter().next({ question: QUESTION, summary: 'ok', usage: { in: 2000, out: 1000 } }), spend: true });
    await propose(ctx);
    expect((await ctx.store.getSpendLedger(currentBudgetMonth(NOW)))!.spentMicros).toBeGreaterThan(0);
  });
});

describe('drafting again, approving and discarding', () => {
  it('drafts another wording of the same topics, asking the model to avoid the old one', async () => {
    const writer = new FakeWriter().next({ question: QUESTION, summary: 'a' }, { question: 'How have you been sleeping lately?', summary: 'b' });
    const ctx = await seeded({ writer });
    const f = await propose(ctx, ['sleep']);
    const res = await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/regenerate`), ...ctx.as('staff') });
    expect(res.statusCode).toBe(200);
    expect(res.json().followUp).toMatchObject({ id: f.id, question: 'How have you been sleeping lately?', summary: 'b', status: 'proposed' });
    expect(writer.requests[1]).toMatchObject({ topics: ['sleep'], avoid: [QUESTION] });
    expect((await ctx.store.getCase('case-1'))!.followUps).toHaveLength(1);
  });

  it('cannot draft again once it is approved', async () => {
    const ctx = await seeded();
    const f = await propose(ctx);
    await approve(ctx, f.id);
    const res = await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/regenerate`), ...ctx.as('staff') });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe('follow_up_not_proposed');
  });

  it('approves the exact wording that was read, and records who and when', async () => {
    const ctx = await seeded();
    const f = await propose(ctx);
    const res = await approve(ctx, f.id, QUESTION, 'otherStaff');
    expect(res.statusCode).toBe(200);
    expect(res.json().followUp).toMatchObject({ status: 'approved', approvedBy: 'Faizal', statusLabel: 'Will be asked on the next call', attemptsLeft: 2 });

    const saved = (await ctx.store.getCase('case-1'))!.followUps![0]!;
    expect(saved).toMatchObject({ status: 'approved', approvedAt: NOW.toISOString(), approvedBy: { uid: 'staff-2', name: 'Faizal' }, question: QUESTION, attempts: 0 });
    expect(await ctx.store.listCaseEvents('case-1')).toEqual([expect.objectContaining({ type: 'follow_up_approved', actorUid: 'staff-2', reason: QUESTION })]);
    const audit = await ctx.store.listAudit('org-1', { limit: 5 });
    expect(audit.map((a) => [a.action, a.detail?.step])).toEqual([
      ['case.follow_up', 'approved'],
      ['case.follow_up', 'drafted'],
    ]);
    expect(JSON.stringify(audit)).not.toContain(QUESTION);
  });

  it('will not approve wording the person has not read: it was drafted again meanwhile', async () => {
    const writer = new FakeWriter().next({ question: QUESTION, summary: 'a' }, { question: 'How have you been sleeping lately?', summary: 'b' });
    const ctx = await seeded({ writer });
    const f = await propose(ctx);
    await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/regenerate`), ...ctx.as('otherStaff') });
    const res = await approve(ctx, f.id, QUESTION);
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe('follow_up_changed');
    expect((await ctx.store.getCase('case-1'))!.followUps![0]!.status).toBe('proposed');
  });

  it('will not approve twice, on a closed case, in another organization, or something that does not exist', async () => {
    const ctx = await seeded();
    const f = await propose(ctx);
    expect((await approve(ctx, f.id, QUESTION, 'outsider')).statusCode).toBe(404);
    expect((await approve(ctx, 'nope')).statusCode).toBe(404);
    expect((await approve(ctx, f.id)).statusCode).toBe(200);
    expect((await approve(ctx, f.id)).json().reason).toBe('follow_up_not_proposed');

    const closed = await seeded();
    const g = await propose(closed);
    await closed.store.mutateCase('case-1', (c) => ({ case: { ...c, status: 'closed' }, events: [] }));
    expect((await approve(closed, g.id)).json().reason).toBe('case_closed');
  });

  it('needs the wording in the request, and nothing else', async () => {
    const ctx = await seeded();
    const f = await propose(ctx);
    expect((await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/approve`), ...ctx.as('staff'), payload: {} })).statusCode).toBe(400);
    expect((await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/approve`), ...ctx.as('staff'), payload: { question: QUESTION, status: 'asked' } })).statusCode).toBe(400);
  });

  it('discards a question waiting for approval without any trace in the case history, and an approved one with', async () => {
    const waiting = await seeded();
    const f = await propose(waiting);
    const res = await waiting.app.inject({ method: 'POST', url: url(`/${f.id}/discard`), ...waiting.as('staff') });
    expect(res.json().followUp).toMatchObject({ status: 'discarded', statusLabel: 'Discarded' });
    expect(await waiting.store.listCaseEvents('case-1')).toEqual([]);
    expect((await detail(waiting)).followUpState).toBe('available');

    const approved = await seeded();
    const g = await propose(approved);
    await approve(approved, g.id);
    await approved.app.inject({ method: 'POST', url: url(`/${g.id}/discard`), ...approved.as('staff') });
    expect((await approved.store.listCaseEvents('case-1')).map((e) => e.type)).toEqual(['follow_up_approved', 'follow_up_discarded']);
  });

  it('cannot discard a question KopiChat is already asking, or one that is settled', async () => {
    const ctx = await seeded();
    const f = await propose(ctx);
    await approve(ctx, f.id);
    await ctx.store.mutateCase('case-1', (c) => ({
      case: { ...c, followUps: c.followUps!.map((x) => ({ ...x, status: 'asked' as const, attempts: 1, askedCallId: 'call-1' })) },
      events: [],
    }));
    const res = await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/discard`), ...ctx.as('staff') });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe('follow_up_asked');

    await ctx.store.mutateCase('case-1', (c) => ({ case: { ...c, followUps: c.followUps!.map((x) => ({ ...x, status: 'answered' as const })) }, events: [] }));
    expect((await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/discard`), ...ctx.as('staff') })).json().reason).toBe('follow_up_settled');
  });
});

describe('what staff read on the case', () => {
  const followUp = (over: Partial<FollowUp>): FollowUp => ({
    id: 'f1',
    topics: ['sleep'],
    question: QUESTION,
    summary: 'Checks how they slept.',
    status: 'answered',
    createdAt: '2026-10-01T00:00:00.000Z',
    createdBy: { uid: 'staff-1', name: 'Wei Ling' },
    approvedAt: '2026-10-01T00:05:00.000Z',
    approvedBy: { uid: 'staff-1', name: 'Wei Ling' },
    attempts: 1,
    askedCallId: 'call-1',
    ...over,
  });

  it('shows the answer with the senior’s own words and where it is in the recording, played through the recording endpoint', async () => {
    const ctx = await seeded();
    await ctx.store.addCalls([call()]);
    await ctx.store.mutateCase('case-1', (c) => ({
      case: {
        ...c,
        followUps: [
          followUp({
            result: { at: NOW.toISOString(), outcome: 'answered', callId: 'call-1', answer: 'Slept badly.', quote: 'Not really, I kept waking up.', startMs: 6500, endMs: 9000 },
          }),
        ],
      },
      events: [],
    }));
    const [f] = (await detail(ctx)).followUps;
    expect(f).toMatchObject({
      status: 'answered',
      statusLabel: 'Answered',
      result: {
        outcome: 'answered',
        text: 'Slept badly.',
        quote: 'Not really, I kept waking up.',
        callId: 'call-1',
        startMs: 6500,
        endMs: 9000,
        callAt: '2026-10-01T01:00:00.000Z',
        recordingAvailable: true,
        media: { expired: false },
      },
    });
    expect(JSON.stringify(f)).not.toContain('gs://');
  });

  it('withholds the senior’s words and the recording once the call has passed its retention period', async () => {
    const ctx = await seeded();
    await ctx.store.addCalls([call({ startedAt: '2026-08-01T01:00:00.000Z' })]);
    await ctx.store.mutateCase('case-1', (c) => ({
      case: {
        ...c,
        followUps: [
          followUp({
            result: { at: NOW.toISOString(), outcome: 'answered', callId: 'call-1', answer: 'Slept badly.', quote: 'Not really, I kept waking up.', startMs: 6500, endMs: 9000 },
          }),
        ],
      },
      events: [],
    }));
    expect((await ctx.app.inject({ method: 'PATCH', url: '/api/organization', ...ctx.as('admin'), payload: { callMediaRetentionDays: 30 } })).statusCode).toBe(200);
    const d = await detail(ctx);
    expect(d.followUps[0].result).toMatchObject({ outcome: 'answered', text: 'Slept badly.', quote: '', startMs: null, endMs: null, recordingAvailable: false, media: { expired: true } });
    expect(JSON.stringify(d.followUps)).not.toContain('kept waking up');
  });

  it('finds the call behind an answer and says when it was', async () => {
    const ctx = await seeded();
    await ctx.store.addCalls([
      call({ id: 'old-call', startedAt: '2026-09-01T01:00:00.000Z', audioUri: 'gs://kopichat-audio/res-1/old-call.wav' }),
      ...Array.from({ length: 3 }, (_, i) => call({ id: `new-${i}`, startedAt: `2026-09-2${i}T01:00:00.000Z` })),
    ]);
    await ctx.store.mutateCase('case-1', (c) => ({
      case: { ...c, followUps: [followUp({ result: { at: NOW.toISOString(), outcome: 'answered', callId: 'old-call', answer: 'Fine.', quote: 'Fine, thanks.', startMs: 1000, endMs: 2000 } })] },
      events: [],
    }));
    expect((await detail(ctx)).followUps[0].result).toMatchObject({ callId: 'old-call', callAt: '2026-09-01T01:00:00.000Z', recordingAvailable: true });
  });

  it('says Not confirmed and why when nothing was answered, with no recording to play', async () => {
    const ctx = await seeded();
    await ctx.store.addCalls([call()]);
    await ctx.store.mutateCase('case-1', (c) => ({
      case: { ...c, followUps: [followUp({ status: 'unconfirmed', result: { at: NOW.toISOString(), outcome: 'no_answer', callId: 'call-1' } })] },
      events: [],
    }));
    const [f] = (await detail(ctx)).followUps;
    expect(f).toMatchObject({
      statusLabel: 'Not confirmed',
      result: { outcome: 'no_answer', text: 'KopiChat asked, but the senior did not answer it.', recordingAvailable: false, quote: null },
    });
  });

  it('lists the newest first and says how many calls an approved question may still go through', async () => {
    const ctx = await seeded();
    await ctx.store.mutateCase('case-1', (c) => ({
      case: { ...c, followUps: [followUp({ id: 'old', status: 'discarded' }), followUp({ id: 'new', status: 'approved', attempts: 1 })] },
      events: [],
    }));
    const d = await detail(ctx);
    expect(d.followUps.map((f: { id: string }) => f.id)).toEqual(['new', 'old']);
    expect(d.followUps[0].attemptsLeft).toBe(1);
  });

  it('is shown to staff only: nothing about it reaches the family dashboard', async () => {
    const ctx = await seeded();
    await ctx.store.mutateCase('case-1', (c) => ({ case: { ...c, followUps: [followUp({ status: 'approved' })] }, events: [] }));
    const family = await ctx.app.inject({ method: 'GET', url: '/api/family/residents/res-1/dashboard', ...ctx.as('familyPhone') });
    expect(family.statusCode).toBe(200);
    const text = JSON.stringify(family.json());
    expect(text).not.toContain('followUp');
    expect(text).not.toContain(QUESTION);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/cases/case-1', ...ctx.as('familyPhone') })).statusCode).not.toBe(200);
    expect((await detail(ctx, 'outsider')).error).toBeDefined();
  });
});

describe('the question writer', () => {
  it('writes the instruction from the program’s own words only, naming each topic and nothing the senior said', () => {
    const prompt = composeFollowUpPrompt({ topics: ['sleep', 'hearing_line'], staffLocale: 'en', avoid: ['Did you sleep well last night?'] });
    expect(prompt).toContain('how they have been sleeping lately');
    expect(prompt).toContain('whether they can hear KopiChat clearly on the phone line');
    expect(prompt).toContain('in English for Active Ageing Centre care staff');
    expect(prompt).toContain('- Did you sleep well last night?');
    expect(prompt).toMatch(/Never diagnose/);
    expect(prompt).toMatch(/Never mention speech, voice, memory/);
    expect(composeFollowUpPrompt({ topics: ['meals'], staffLocale: 'en' })).not.toContain('earlier drafts');
  });

  function gemini(impl: () => Promise<{ text?: string; usageMetadata?: Record<string, number> }>) {
    const generateContent = async (_req: unknown) => impl();
    return new GeminiQuestionWriter({ models: { generateContent } } as never, 'gemini-test');
  }
  const request: QuestionRequest = { topics: ['sleep'], staffLocale: 'en' };

  it('returns the question and summary with what the request cost, thinking tokens included', async () => {
    const w = gemini(async () => ({
      text: JSON.stringify({ question: QUESTION, summary: 'Checks sleep.' }),
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 40, thoughtsTokenCount: 60 },
    }));
    await expect(w.write(request)).resolves.toEqual({ question: QUESTION, summary: 'Checks sleep.', usage: { in: 300, out: 100 } });
  });

  it.each([
    ['not JSON', { text: 'nope' }],
    ['nothing', {}],
    ['the wrong shape', { text: JSON.stringify({ question: 7 }) }],
  ])('fails with a retryable error when it gets %s, carrying the cost', async (_label, reply) => {
    const w = gemini(async () => ({ ...reply, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }));
    await expect(w.write(request)).rejects.toMatchObject({ name: 'QuestionWriterError', retryable: true, usage: { in: 10, out: 5 } });
  });

  it('tells a bad request from an outage', async () => {
    const down = gemini(() => Promise.reject(Object.assign(new Error('down'), { status: 503 })));
    await expect(down.write(request)).rejects.toMatchObject({ retryable: true });
    const bad = gemini(() => Promise.reject(Object.assign(new Error('bad'), { status: 400 })));
    await expect(bad.write(request)).rejects.toMatchObject({ retryable: false });
  });
});

describe('when the case or the question is no longer what staff approved', () => {
  const followUp = (over: Partial<FollowUp>): FollowUp => ({
    id: 'f1',
    topics: ['sleep'],
    question: QUESTION,
    summary: 'Checks how they slept.',
    status: 'approved',
    createdAt: '2026-10-01T00:00:00.000Z',
    createdBy: { uid: 'staff-1', name: 'Wei Ling' },
    approvedAt: '2026-10-01T00:05:00.000Z',
    approvedBy: { uid: 'staff-1', name: 'Wei Ling' },
    attempts: 0,
    ...over,
  });

  const close = (ctx: Awaited<ReturnType<typeof seeded>>) =>
    ctx.app.inject({ method: 'PATCH', url: '/api/cases/case-1', ...ctx.as('staff'), payload: { status: 'closed', outcome: { anomalyConfirmed: false } } });

  it('discards a question that is waiting for approval or for a call when the case is closed, and says so on the case', async () => {
    const ctx = await seeded();
    const f = await propose(ctx);
    expect((await close(ctx)).statusCode).toBe(200);
    expect((await ctx.store.getCase('case-1'))!.followUps![0]).toMatchObject({ id: f.id, status: 'discarded' });

    const approved = await seeded();
    const g = await propose(approved);
    expect((await approve(approved, g.id)).statusCode).toBe(200);
    expect((await close(approved)).statusCode).toBe(200);
    expect((await approved.store.getCase('case-1'))!.followUps![0]!.status).toBe('discarded');
    const events = await approved.store.listCaseEvents('case-1');
    expect(events.map((e) => e.type)).toContain('follow_up_discarded');
    expect(events.find((e) => e.type === 'follow_up_discarded')!.reason).toMatch(/case was closed/);
  });

  it('leaves a question that was already asked or settled when the case is closed', async () => {
    const ctx = await seeded({}, { followUps: [followUp({ status: 'asked', attempts: 1, askedCallId: 'call-1', askedAt: NOW.toISOString() }), followUp({ id: 'f2', status: 'answered' })] });
    expect((await close(ctx)).statusCode).toBe(200);
    expect((await ctx.store.getCase('case-1'))!.followUps!.map((f) => f.status)).toEqual(['asked', 'answered']);
  });

  it('does not call the model to draft again for a closed or emergency case', async () => {
    const ctx = await seeded();
    const f = await propose(ctx);
    await ctx.store.mutateCase('case-1', (c) => ({ case: { ...c, status: 'closed' }, events: [] }));
    const res = await ctx.app.inject({ method: 'POST', url: url(`/${f.id}/regenerate`), ...ctx.as('staff') });
    expect(res.statusCode).toBe(409);
    expect(res.json().reason).toBe('case_closed');
    expect(ctx.writer!.requests).toHaveLength(1);
  });

  it('lets staff discard a question that has been asked for so long that the analysis must have missed it', async () => {
    const day = 24 * 60 * 60 * 1000;
    const asked = (at: number) => followUp({ status: 'asked', attempts: 1, askedCallId: 'call-1', askedAt: new Date(NOW.getTime() - at).toISOString() });

    const recent = await seeded({}, { followUps: [asked(day / 2)] });
    expect((await detail(recent)).followUps[0].discardable).toBe(false);
    expect((await recent.app.inject({ method: 'POST', url: url('/f1/discard'), ...recent.as('staff') })).statusCode).toBe(409);

    const stale = await seeded({}, { followUps: [asked(day + 1000)] });
    expect((await detail(stale)).followUps[0].discardable).toBe(true);
    expect((await stale.app.inject({ method: 'POST', url: url('/f1/discard'), ...stale.as('staff') })).statusCode).toBe(200);
    expect((await stale.store.getCase('case-1'))!.followUps![0]!.status).toBe('discarded');
    expect((await stale.store.listCaseEvents('case-1')).map((e) => e.type)).toContain('follow_up_discarded');
  });

  it('still shows the case when a topic has since been taken off the list', async () => {
    const ctx = await seeded({}, { followUps: [followUp({ status: 'approved', topics: ['retired_topic' as never] })] });
    expect((await detail(ctx)).followUps[0].topics).toEqual([{ id: 'retired_topic', label: 'retired_topic' }]);
  });
});
