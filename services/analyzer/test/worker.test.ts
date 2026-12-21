import { ANALYZE_CALL_PATH, SEND_NOTIFICATION_PATH } from '@kopichat/cloud';
import { createSilenceEscalation, type FollowUp, type Turn } from '@kopichat/core';
import { buildSignalClaimId, NotFoundError, persistImpactSignals, silenceClaimFor, type StoredCase } from '@kopichat/store';
import { describe, expect, it, vi } from 'vitest';
import { CallReviewError } from '../src/model.js';
import { parseReviewTaskPayload, processCallReview, sweepPendingReviews } from '../src/worker.js';
import { call, rejected, resident, review, setup, TRANSCRIPT, unavailable } from './fixtures.js';

const ref = { residentId: 'res-1', callId: '2026-10-02-1' };
const breathless: Turn[] = [...TRANSCRIPT, { speaker: 'resident', text: "Actually I can't breathe very well.", startMs: 18000, endMs: 21000 }];
const poor = review({ intake: { status: 'poor', fluids: 'unknown', reportedPoorDays: 0, evidenceTurns: [3] } });
const starving = review({ intake: { status: 'poor', fluids: 'unknown', reportedPoorDays: 3, evidenceTurns: [3] } });

describe('parseReviewTaskPayload', () => {
  it('accepts only well-formed ids', () => {
    expect(parseReviewTaskPayload(ref)).toEqual(ref);
    for (const body of [null, {}, { residentId: 'res-1' }, { residentId: 'res/1', callId: 'c' }, { residentId: 'r', callId: '' }, { residentId: 1, callId: 'c' }]) {
      expect(parseReviewTaskPayload(body)).toBeNull();
    }
  });
});

describe('processCallReview', () => {
  it('analyses a finished call and clears the pending flag', async () => {
    const { deps, store, reviewer } = await setup();
    await expect(processCallReview(deps, ref)).resolves.toEqual({ outcome: 'analyzed', rules: [], model: true, incomplete: [] });
    const c = (await store.getCall('res-1', ref.callId))!;
    expect(c).toMatchObject({ analysisPending: false, summary: review().staffSummary, familySummary: review().familySummary });
    expect(c.wellbeing).toMatchObject({ domains: { body: 'concern', food: 'concern', mood: 'good', sleep: 'unmentioned' }, headline: review().headline });
    expect(c.wellbeing!.tags.map((t) => t.id)).toEqual(['body.tired', 'mood.looking_forward', 'food.ate_little']);
    expect(c.analysis).toMatchObject({ model: 'gemini-test', turns: 4, memory: review().memory });
    expect(c.speech).toBeDefined();
    expect(c.analysisLease).toBeUndefined();
    expect(reviewer.inputs[0]).toMatchObject({ preferredName: 'Maggie', staffLocale: 'en' });
  });

  it('looks for set-question answers only in the daily call, not in one staff asked for', async () => {
    const daily = await setup();
    await processCallReview(daily.deps, ref);
    expect(daily.reviewer.inputs[0]!.items!.length).toBeGreaterThan(0);
    const extra = await setup({ calls: [call({ trigger: 'staff', requestedBy: 'staff-1' })] });
    await processCallReview(extra.deps, ref);
    expect(extra.reviewer.inputs[0]!.items).toEqual([]);
  });

  it('opens an I2 case, queues notifications and asks the notifier to send them', async () => {
    const { deps, store, notifications, reviewer } = await setup();
    reviewer.next(starving);
    await expect(processCallReview(deps, ref)).resolves.toMatchObject({ outcome: 'analyzed', rules: ['I2'] });
    const [c] = await store.listCasesByResident('res-1');
    expect(c).toMatchObject({ rule: 'I2', autoUrgency: 'urgent' });
    const outbox = await store.listOutboxByCase(c!.id);
    expect(outbox.length).toBeGreaterThan(0);
    expect(notifications.tasks.map((t) => t.path)).toEqual(outbox.map(() => SEND_NOTIFICATION_PATH));
  });

  it('opens an I5 body pain case, persists pain on CallAnalysis, and dispatches alerts for severe pain', async () => {
    const kneePainTranscript: Turn[] = [
      { speaker: 'agent', text: 'Good morning Maggie, this is KopiChat. How are you feeling today?', startMs: 0, endMs: 4000 },
      { speaker: 'resident', text: 'Aiyah, my knee very pain lah, cannot walk properly since yesterday.', startMs: 4500, endMs: 9000 },
    ];
    const { deps, store, notifications, reviewer } = await setup({ calls: [call({ transcript: kneePainTranscript })] });
    reviewer.next(
      review({
        pain: {
          severity: 'severe',
          area: 'knee',
          limitsDailyActivity: true,
          reportedPainDays: 2,
          quote: 'my knee very pain lah, cannot walk properly since yesterday',
          evidenceTurns: [1],
        },
      }),
    );
    await expect(processCallReview(deps, ref)).resolves.toMatchObject({ outcome: 'analyzed', rules: ['I5'] });
    const savedCall = (await store.getCall('res-1', ref.callId))!;
    expect(savedCall.analysis!.pain).toEqual({
      date: '2026-10-02',
      severity: 'severe',
      area: 'knee',
      limitsDailyActivity: true,
      reportedPainDays: 2,
    });
    const [c] = await store.listCasesByResident('res-1');
    expect(c).toMatchObject({ rule: 'I5', autoUrgency: 'urgent' });
    expect(c!.detections[0]).toMatchObject({
      rule: 'I5',
      painArea: 'knee',
      painDays: 2,
      painGuidance: 'connect_doctor',
    });
    const outbox = await store.listOutboxByCase(c!.id);
    expect(outbox.length).toBeGreaterThan(0);
    expect(notifications.tasks.map((t) => t.path)).toEqual(outbox.map(() => SEND_NOTIFICATION_PATH));
  });

  it('leaves notifications to the notifier sweep when no queue is configured', async () => {
    const { deps, store, reviewer } = await setup({ notifications: false });
    reviewer.next(starving);
    await processCallReview(deps, ref);
    const [c] = await store.listCasesByResident('res-1');
    const outbox = await store.listOutboxByCase(c!.id);
    expect(outbox.length).toBeGreaterThan(0);
    expect(outbox.every((e) => e.status === 'pending')).toBe(true);
  });

  describe('a resident asking for someone to ring them', () => {
    const ASKED: Turn[] = [
      ...TRANSCRIPT,
      { speaker: 'agent', text: 'Would you like me to tell your family or a friend that you would like a phone call?', startMs: 17500, endMs: 21000 },
      { speaker: 'resident', text: 'Yes, my neighbour Auntie Mei, on 9111 2222.', startMs: 21200, endMs: 25000 },
    ];
    const requested = (who: string, confirmed = true) => review({ contactRequest: { who, confirmed, turn: 5 } });
    const asking = (over = {}) => ({ calls: [call({ transcript: ASKED, ...over })] });

    it('texts the family contact we hold as soon as the call is analysed', async () => {
      const { deps, store, notifications, reviewer } = await setup(asking());
      reviewer.next(requested('my daughter Alice'));
      await processCallReview(deps, ref);
      const [queued] = await store.listPendingOutbox(10);
      expect(queued).toMatchObject({ kind: 'contact_request', recipient: 'family', address: '+6591000002', status: 'pending' });
      expect(notifications.tasks.map((t) => t.path)).toEqual([SEND_NOTIFICATION_PATH]);
    });

    it('holds a number the resident read out, and asks the notifier to send nothing', async () => {
      const { deps, store, notifications, reviewer } = await setup(asking());
      reviewer.next(requested('my neighbour Auntie Mei'));
      await processCallReview(deps, ref);
      const [waiting] = await store.listOutboxAwaitingApproval('org-1', 10);
      expect(waiting).toMatchObject({ recipient: 'contact', address: '+6591112222', requestedFor: 'my neighbour Auntie Mei' });
      expect(await store.listPendingOutbox(10)).toEqual([]);
      expect(notifications.tasks).toEqual([]);
    });

    it('keeps the request on the call even when there is no one to text', async () => {
      const { deps, store, reviewer } = await setup({ ...asking(), resident: resident({ family: undefined, familyLookup: [] }) });
      reviewer.next(requested('my daughter Alice', false));
      await processCallReview(deps, ref);
      expect((await store.getCall('res-1', ref.callId))!.analysis!.contactRequest).toMatchObject({ who: 'my daughter Alice' });
      expect(await store.listPendingOutbox(10)).toEqual([]);
      expect(await store.listOutboxAwaitingApproval('org-1', 10)).toEqual([]);
    });

    it('does not text anyone about a call that was imported from the past', async () => {
      const { deps, store, reviewer } = await setup(asking({ source: 'imported' }));
      reviewer.next(requested('my daughter Alice'));
      await processCallReview(deps, ref);
      expect(await store.listPendingOutbox(10)).toEqual([]);
    });

    it('texts once when the analysis runs twice', async () => {
      const { deps, store, reviewer } = await setup(asking());
      reviewer.next(requested('my daughter Alice'), requested('my daughter Alice'));
      await processCallReview(deps, ref);
      await store.updateCall('res-1', ref.callId, (c) => ({ ...c, analysisPending: true }));
      await processCallReview(deps, ref);
      expect(await store.listPendingOutbox(10)).toHaveLength(1);
    });
  });

  describe('telling family that more company would be welcome', () => {
    const CONSENTED = resident({ consent: { shareMood: true, recordedAt: '2026-08-01T00:00:00.000Z', recordedBy: 'staff-1' } });
    const lonely = review({
      answers: ['uls3.companionship', 'uls3.left_out', 'uls3.isolated'].map((itemId) => ({ itemId, answer: 'Often', turn: 1 })),
    });

    it('texts and emails the family once the resident has agreed their mood may be shared', async () => {
      const { deps, store, notifications, reviewer } = await setup({ resident: CONSENTED });
      reviewer.next(lonely);
      await processCallReview(deps, ref);
      const queued = await store.listPendingOutbox(10);
      expect(queued.map((e) => e.channel).sort()).toEqual(['email', 'sms']);
      expect(queued.every((e) => e.kind === 'loneliness' && e.recipient === 'family')).toBe(true);
      expect(notifications.tasks).toHaveLength(2);
    });

    it('tells the family nothing when the resident has not agreed to it', async () => {
      const { deps, store, reviewer } = await setup();
      reviewer.next(lonely);
      await processCallReview(deps, ref);
      expect(await store.listPendingOutbox(10)).toEqual([]);
    });

    it('tells the family nothing while the screen is incomplete', async () => {
      const { deps, store, reviewer } = await setup({ resident: CONSENTED });
      reviewer.next(review({ answers: [{ itemId: 'uls3.left_out', answer: 'Often', turn: 1 }] }));
      await processCallReview(deps, ref);
      expect(await store.listPendingOutbox(10)).toEqual([]);
    });

    it('does not tell them twice in one rotation', async () => {
      const { deps, store, reviewer } = await setup({ resident: CONSENTED });
      reviewer.next(lonely, lonely);
      await processCallReview(deps, ref);
      await store.updateCall('res-1', ref.callId, (c) => ({ ...c, analysisPending: true }));
      await processCallReview(deps, ref);
      expect(await store.listPendingOutbox(10)).toHaveLength(2);
    });
  });

  it('does not repeat a detection for the same call', async () => {
    const { deps, store, reviewer } = await setup();
    reviewer.next(poor, poor);
    await processCallReview(deps, ref);
    await store.updateCall('res-1', ref.callId, (c) => ({ ...c, analysisPending: true }));
    await expect(processCallReview(deps, ref)).resolves.toMatchObject({ rules: [] });
    const [c] = await store.listCasesByResident('res-1');
    expect(c!.detections).toHaveLength(1);
  });

  it('is a no-op for analysed, unknown or busy calls', async () => {
    const { deps, store } = await setup();
    expect(await processCallReview(deps, { residentId: 'res-1', callId: 'nope' })).toEqual({ outcome: 'not_found' });
    await store.updateCall('res-1', ref.callId, (c) => ({ ...c, analysisLease: '2099-01-01T00:00:00.000Z' }));
    expect(await processCallReview(deps, ref)).toEqual({ outcome: 'busy' });
    await store.updateCall('res-1', ref.callId, (c) => ({ ...c, analysisPending: false }));
    expect(await processCallReview(deps, ref)).toEqual({ outcome: 'done' });
  });

  it('reports done when another worker finished between the read and the claim', async () => {
    const { deps, store } = await setup();
    const update = store.updateCall.bind(store);
    vi.spyOn(store, 'updateCall').mockImplementationOnce(async (r, c, fn) => {
      await update(r, c, (x) => ({ ...x, analysisPending: false }));
      return update(r, c, fn);
    });
    expect(await processCallReview(deps, ref)).toEqual({ outcome: 'done' });
  });

  it('waits for a possible stream reconnect before analysing', async () => {
    const { deps, advance, reviewer } = await setup({ calls: [call({ conversation: { endedBy: 'agent', at: '2026-10-02T02:59:30.000Z' } })] });
    expect(await processCallReview(deps, ref)).toEqual({ outcome: 'retry', reason: 'settling' });
    expect(reviewer.inputs).toHaveLength(0);
    advance(31);
    expect((await processCallReview(deps, ref)).outcome).toBe('analyzed');
  });

  it('retries temporary model failures, then falls back to deterministic checks', async () => {
    const { deps, store, reviewer } = await setup({ calls: [call({ transcript: breathless })] });
    reviewer.next(unavailable(), unavailable(), unavailable());
    expect(await processCallReview(deps, ref, 0)).toMatchObject({ outcome: 'retry', reason: 'Gemini request failed: 503' });
    expect((await store.getCall('res-1', ref.callId))!.analysisLease).toBeUndefined();
    expect(await processCallReview(deps, ref, 1)).toMatchObject({ outcome: 'retry' });
    await expect(processCallReview(deps, ref, 2)).resolves.toEqual({
      outcome: 'analyzed',
      rules: ['I1'],
      model: false,
      incomplete: [{ part: 'review', failure: 'model_unavailable' }],
      errors: ['Gemini request failed: 503'],
    });
    const c = (await store.getCall('res-1', ref.callId))!;
    expect(c.summary).toBeUndefined();
    expect(c.analysis).toMatchObject({
      error: 'Gemini request failed: 503',
      intake: { status: 'unknown' },
      incomplete: [{ part: 'review', failure: 'model_unavailable' }],
    });
    expect(c.analysisPending).toBe(false);
  });

  it('does not retry permanent model errors', async () => {
    const { deps, reviewer } = await setup({ calls: [call({ transcript: breathless })] });
    reviewer.next(rejected());
    await expect(processCallReview(deps, ref)).resolves.toMatchObject({
      outcome: 'analyzed',
      rules: ['I1'],
      model: false,
      incomplete: [{ part: 'review', failure: 'model_rejected' }],
    });
  });

  it('treats unexpected reviewer errors as temporary', async () => {
    const { deps, reviewer } = await setup();
    reviewer.next(new Error('socket hang up'));
    expect(await processCallReview(deps, ref)).toMatchObject({ outcome: 'retry', reason: 'socket hang up' });
    vi.spyOn(reviewer, 'review').mockRejectedValueOnce('down');
    expect(await processCallReview(deps, ref)).toMatchObject({ outcome: 'retry', reason: 'down' });
  });

  it('skips the model when the resident said nothing', async () => {
    const { deps, store, reviewer } = await setup({ calls: [call({ transcript: [TRANSCRIPT[0]!] })] });
    await expect(processCallReview(deps, ref)).resolves.toEqual({ outcome: 'analyzed', rules: [], model: false, incomplete: [] });
    expect(reviewer.inputs).toHaveLength(0);
    const analysis = (await store.getCall('res-1', ref.callId))!.analysis!;
    expect(analysis).toMatchObject({ turns: 1, intake: { status: 'unknown' } });
    expect(analysis.incomplete).toBeUndefined();
    const empty = await setup({ calls: [call({ transcript: undefined as never })] });
    expect((await processCallReview(empty.deps, ref)).outcome).toBe('analyzed');
  });

  it('keeps the call pending when a reconnected stream added turns meanwhile', async () => {
    const { deps, store, reviewer } = await setup();
    vi.spyOn(reviewer, 'review').mockImplementationOnce(async () => {
      await store.updateCall('res-1', ref.callId, (c) => ({ ...c, transcript: breathless }));
      return review();
    });
    await processCallReview(deps, ref);
    const c = (await store.getCall('res-1', ref.callId))!;
    expect(c.analysis!.turns).toBe(4);
    expect(c.analysisPending).toBe(true);
    expect(c.analysisLease).toBeUndefined();
  });

  it('finishes calls of deleted residents without analysing them', async () => {
    const { deps, store, reviewer } = await setup({ resident: null });
    expect(await processCallReview(deps, ref)).toEqual({ outcome: 'done' });
    expect((await store.getCall('res-1', ref.callId))!.analysisPending).toBe(false);
    expect(reviewer.inputs).toHaveLength(0);
  });

  it('releases the call when storing the result fails', async () => {
    const { deps, store } = await setup();
    vi.spyOn(store, 'listCalls').mockRejectedValueOnce(new Error('firestore down'));
    await expect(processCallReview(deps, ref)).rejects.toThrow('firestore down');
    const c = (await store.getCall('res-1', ref.callId))!;
    expect(c).toMatchObject({ analysisPending: true });
    expect(c.analysisLease).toBeUndefined();
  });

  describe('speech from the recording', () => {
    const recorded = () => call({ audioUri: 'gs://rec/res-1/2026-10-02-1.wav' });

    it('measures response time and repairs from the audio', async () => {
      const { deps, store, recordings, listener } = await setup({ calls: [recorded()], voice: true });
      expect((await processCallReview(deps, ref)).outcome).toBe('analyzed');
      expect(recordings.reads).toEqual(['gs://rec/res-1/2026-10-02-1.wav']);
      expect(listener.heard).toHaveLength(1);
      const c = (await store.getCall('res-1', ref.callId))!;
      expect(c.speech).toMatchObject({ measuredFrom: 'audio', features: { responseLatencyMs: 1000 } });
      expect(c.speech!.examples!.map((e) => e.kind)).toEqual(['slow_response', 'slow_response', 'false_start', 'repetition']);
      expect(c.analysis!.voiceError).toBeUndefined();
    });

    it('excludes the call from I3 when the model hears a poor line', async () => {
      const { deps, store, listener } = await setup({ calls: [recorded()], voice: true });
      listener.fallback = { ...listener.fallback, audioQuality: 0.2 };
      await processCallReview(deps, ref);
      expect((await store.getCall('res-1', ref.callId))!.speech!.exclusionReasons).toContain('poor_audio');
    });

    it('retries when the recording cannot be fetched, then measures only the words', async () => {
      const { deps, store, recordings } = await setup({ calls: [recorded()], voice: true });
      recordings.results.push(new Error('storage 503'), new Error('storage 503'), new Error('storage 503'));
      expect(await processCallReview(deps, ref, 0)).toEqual({ outcome: 'retry', reason: 'storage 503' });
      expect((await store.getCall('res-1', ref.callId))!.analysisLease).toBeUndefined();
      expect((await processCallReview(deps, ref, 1)).outcome).toBe('retry');
      expect((await processCallReview(deps, ref, 2)).outcome).toBe('analyzed');
      const c = (await store.getCall('res-1', ref.callId))!;
      expect(c.speech).toMatchObject({ measuredFrom: 'text_only', features: { responseLatencyMs: null, repairRate: null } });
      expect(c.analysis!.voiceError).toBe('storage 503');
      expect(c.analysis!.incomplete).toEqual([{ part: 'voice', failure: 'recording_missing' }]);
    });

    it('retries a listening outage but not an unreadable file or a rejected request', async () => {
      const outage = await setup({ calls: [recorded()], voice: true });
      outage.listener.results.push(unavailable());
      expect(await processCallReview(outage.deps, ref, 0)).toMatchObject({ outcome: 'retry' });
      expect((await processCallReview(outage.deps, ref, 1)).outcome).toBe('analyzed');
      expect((await outage.store.getCall('res-1', ref.callId))!.speech!.measuredFrom).toBe('audio');

      const broken = await setup({ calls: [recorded()], voice: true });
      broken.recordings.fallback = Buffer.from('not audio');
      expect((await processCallReview(broken.deps, ref, 0)).outcome).toBe('analyzed');
      const unreadable = (await broken.store.getCall('res-1', ref.callId))!.analysis!;
      expect(unreadable.voiceError).toContain('Not a WAV');
      expect(unreadable.incomplete).toEqual([{ part: 'voice', failure: 'recording_unreadable' }]);

      const both = await setup({ calls: [recorded()], voice: true });
      both.reviewer.next(rejected());
      both.recordings.results.push(new Error('storage 503'));
      expect(await processCallReview(both.deps, ref, 0)).toEqual({ outcome: 'retry', reason: 'storage 503' });

      const refused = await setup({ calls: [recorded()], voice: true });
      refused.listener.results.push(rejected());
      expect((await processCallReview(refused.deps, ref, 0)).outcome).toBe('analyzed');
      expect((await refused.store.getCall('res-1', ref.callId))!.speech!.measuredFrom).toBe('text_only');
    });

    it('uses the transcript for imported history and skips calls without audio or answers', async () => {
      const imported = await setup({ calls: [call({ source: 'imported', audioUri: 'gs://rec/x.wav' })], voice: true });
      await processCallReview(imported.deps, ref);
      expect(imported.recordings.reads).toHaveLength(0);
      expect((await imported.store.getCall('res-1', ref.callId))!.speech!.measuredFrom).toBe('transcript');

      const noAudio = await setup({ voice: true });
      await processCallReview(noAudio.deps, ref);
      expect((await noAudio.store.getCall('res-1', ref.callId))!.speech!.measuredFrom).toBe('text_only');

      const silent = await setup({ calls: [call({ audioUri: 'gs://rec/x.wav', transcript: [TRANSCRIPT[0]!] })], voice: true });
      await processCallReview(silent.deps, ref);
      expect(silent.recordings.reads).toHaveLength(0);
    });
  });

  describe('a call the model could not review', () => {
    it('records the failure as a category, not only as the raw message', async () => {
      const { deps, store, reviewer } = await setup();
      reviewer.next(new CallReviewError('Gemini output does not match the schema: intake', true, 'invalid_output'));
      await processCallReview(deps, ref, 3);
      const a = (await store.getCall('res-1', ref.callId))!.analysis!;
      expect(a.incomplete).toEqual([{ part: 'review', failure: 'model_invalid_output' }]);
      expect(a.error).toContain('does not match the schema');
    });

    it('files errors that are not from Gemini as unknown, after the retries run out', async () => {
      const { deps, store, reviewer } = await setup();
      reviewer.next(new Error('socket hang up'));
      await processCallReview(deps, ref, 3);
      expect((await store.getCall('res-1', ref.callId))!.analysis!.incomplete).toEqual([{ part: 'review', failure: 'unknown' }]);
    });

    it('fills in what was missing when staff ask for it to be analysed again', async () => {
      const { deps, store, reviewer } = await setup();
      reviewer.next(rejected());
      await processCallReview(deps, ref);
      expect((await store.getCall('res-1', ref.callId))!.summary).toBeUndefined();

      await store.updateCall('res-1', ref.callId, (c) => ({
        ...c,
        analysisPending: true,
        reanalysis: { requestedAt: '2026-10-02T03:00:00.000Z', requestedBy: 'staff-1' },
      }));
      expect((await processCallReview(deps, ref)).outcome).toBe('analyzed');
      const c = (await store.getCall('res-1', ref.callId))!;
      expect(c.summary).toEqual(review().staffSummary);
      expect(c.analysis!.incomplete).toBeUndefined();
      expect(c.analysis!.error).toBeUndefined();
      expect(c.analysisPending).toBe(false);
    });

    it('does not raise again what staff already closed for this call', async () => {
      const { deps, store, reviewer, advance } = await setup({ calls: [call({ transcript: breathless })] });
      reviewer.next(rejected());
      expect(await processCallReview(deps, ref)).toMatchObject({ rules: ['I1'] });
      const [first] = await store.listCasesByResident('res-1');
      await store.mutateCase(first!.id, (c) => ({ case: { ...c, status: 'closed' }, events: [] }));

      advance(600);
      await store.updateCall('res-1', ref.callId, (c) => ({
        ...c,
        analysisPending: true,
        reanalysis: { requestedAt: deps.now().toISOString(), requestedBy: 'staff-1' },
      }));
      advance(60);
      await expect(processCallReview(deps, ref)).resolves.toMatchObject({ outcome: 'analyzed', rules: [], model: true });
      expect(await store.listCasesByResident('res-1')).toHaveLength(1);
      expect((await store.getCall('res-1', ref.callId))!.summary).toEqual(review().staffSummary);
    });
  });

  it('reports not_found when the call disappears during analysis', async () => {
    const { deps, store } = await setup();
    vi.spyOn(store, 'listCalls').mockRejectedValueOnce(new NotFoundError('call'));
    expect(await processCallReview(deps, ref)).toEqual({ outcome: 'not_found' });
  });
});

describe('sweepPendingReviews', () => {
  const old = (id: string, extra = {}) => call({ id, conversation: { endedBy: 'agent', at: '2026-10-02T02:00:00.000Z' }, ...extra });

  it('queues pending calls whose task was lost', async () => {
    const { deps, queue, store } = await setup({
      calls: [
        old('a'),
        old('b', { analysisPending: false }),
        old('c', { analysisLease: '2099-01-01T00:00:00.000Z' }),
        call({ id: 'd', conversation: { endedBy: 'agent', at: '2026-10-02T02:58:00.000Z' } }),
        call({ id: 'e', source: 'imported', conversation: undefined as never, createdAt: '2026-10-01T00:00:00.000Z' }),
      ],
    });
    await store.createResident(resident({ id: 'res-2', active: false }));
    await store.addCalls([call({ id: 'x', residentId: 'res-2' })]);
    expect(await sweepPendingReviews(deps)).toEqual({ queued: 2, errors: [] });
    expect(queue.tasks.map((t) => [t.name, t.path, t.body]).sort()).toEqual([
      ['analyze-res-1-a-sweep-2026100203', ANALYZE_CALL_PATH, { residentId: 'res-1', callId: 'a' }],
      ['analyze-res-1-e-sweep-2026100203', ANALYZE_CALL_PATH, { residentId: 'res-1', callId: 'e' }],
    ]);
  });

  it('stops after the batch is full and uses the end time when there is no conversation record', async () => {
    const ended = call({ id: 'a', conversation: undefined as never, endedAt: '2026-10-02T01:00:00.000Z' });
    delete ended.conversation;
    const { deps, store, queue } = await setup({ calls: [ended] });
    await store.createResident(resident({ id: 'res-2', phone: '+6581000099', familyLookup: ['+6581000099'] }));
    await store.addCalls([old('b', { residentId: 'res-2' })]);
    expect((await sweepPendingReviews(deps, { limit: 1 })).queued).toBe(1);
    expect(queue.tasks).toHaveLength(1);
  });

  it('names a staff-requested pass after the request, so an earlier sweep task cannot swallow it', async () => {
    const { deps, queue } = await setup({
      calls: [
        old('a', {
          analysis: { at: '2026-10-02T02:01:00.000Z', turns: 4, intake: { date: '2026-10-02', status: 'unknown' }, memory: { topics: [], plans: [], likes: [] } },
          reanalysis: { requestedAt: '2026-10-02T02:30:15.123Z', requestedBy: 'staff-1' },
        }),
      ],
    });
    await sweepPendingReviews(deps);
    expect(queue.tasks.map((t) => t.name)).toEqual(['analyze-res-1-a-reanalysis-20261002023015123-2026100203']);
  });

  it('caps the batch and reports enqueue failures', async () => {
    const { deps, queue } = await setup({ calls: [old('a'), old('b'), old('c')] });
    expect((await sweepPendingReviews(deps, { limit: 2 })).queued).toBe(2);
    queue.fail = true;
    const r = await sweepPendingReviews(deps, { minAgeSec: 0 });
    expect(r.queued).toBe(0);
    expect(r.errors).toHaveLength(3);
    expect(r.errors[0]).toContain('tasks unavailable');
  });
});

describe('staff follow-up question settlement', () => {
  const QUESTION = 'Did you sleep well last night?';
  const ASKED_IN_CALL: Turn[] = [
    ...TRANSCRIPT,
    { speaker: 'agent', text: 'Did you sleep well last night?', startMs: 18000, endMs: 20000 },
    { speaker: 'resident', text: 'Not really, I kept waking up.', startMs: 20500, endMs: 23000 },
  ];
  const answered = review({ followUp: { asked: true, askedTurn: 4, answerTurn: 5, summary: 'Slept badly; kept waking up.' } });
  const notAsked = review({ followUp: { asked: false, askedTurn: 0, answerTurn: null, summary: '' } });

  const asked = (overrides: Partial<FollowUp> = {}): FollowUp => ({
    id: 'f1',
    topics: ['sleep'],
    question: QUESTION,
    summary: 'Checks how they slept.',
    status: 'asked',
    createdAt: '2026-10-01T00:00:00.000Z',
    createdBy: { uid: 'staff-1', name: 'Mei Ling Tan' },
    approvedAt: '2026-10-01T00:05:00.000Z',
    approvedBy: { uid: 'staff-1', name: 'Mei Ling Tan' },
    attempts: 1,
    askedCallId: ref.callId,
    askedAt: '2026-10-02T02:00:00.000Z',
    ...overrides,
  });

  const theCase = (followUp: FollowUp): StoredCase => ({
    id: 'case-f',
    orgId: 'org-1',
    residentId: 'res-1',
    rule: 'I2',
    autoUrgency: 'watch',
    status: 'open',
    detections: [],
    firstDetectedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    notifications: [],
    followUps: [followUp],
  });

  async function withFollowUp(follow = asked(), calls = [call({ transcript: ASKED_IN_CALL })]) {
    const ctx = await setup({ calls });
    await ctx.store.putCase(theCase(follow));
    return ctx;
  }
  const saved = async (store: Awaited<ReturnType<typeof setup>>['store']) => (await store.getCase('case-f'))!.followUps![0]!;

  it('gives the model the question, and puts the answer on the case with the resident’s own words', async () => {
    const { deps, store, reviewer } = await withFollowUp();
    reviewer.next(answered);
    await processCallReview(deps, ref);
    expect(reviewer.inputs[0]!.followUp).toEqual({ question: QUESTION });
    expect(await saved(store)).toMatchObject({
      status: 'answered',
      result: { outcome: 'answered', callId: ref.callId, answer: 'Slept badly; kept waking up.', quote: 'Not really, I kept waking up.', startMs: 20500, endMs: 23000 },
    });
    expect(await store.listCaseEvents('case-f')).toEqual([expect.objectContaining({ type: 'follow_up_answered', actorUid: 'system' })]);
    expect((await store.getCase('case-f'))!.autoUrgency).toBe('watch');
  });

  it('marks it unconfirmed when KopiChat asked and the resident did not answer', async () => {
    const { deps, store, reviewer } = await withFollowUp();
    reviewer.next(review({ followUp: { asked: true, askedTurn: 4, answerTurn: null, summary: '' } }));
    await processCallReview(deps, ref);
    expect(await saved(store)).toMatchObject({ status: 'unconfirmed', result: { outcome: 'no_answer' } });
  });

  it('leaves it for the next call when this one never reached it, and stops after the last try', async () => {
    const first = await withFollowUp();
    first.reviewer.next(notAsked);
    await processCallReview(first.deps, ref);
    expect(await saved(first.store)).toMatchObject({ status: 'approved', attempts: 1 });

    const last = await withFollowUp(asked({ attempts: 2 }));
    last.reviewer.next(notAsked);
    await processCallReview(last.deps, ref);
    expect(await saved(last.store)).toMatchObject({ status: 'unconfirmed', result: { outcome: 'not_reached' } });
  });

  it('says it could not be reviewed, rather than guess, when the model could not read a call that is over', async () => {
    const { deps, store, reviewer } = await withFollowUp();
    reviewer.next(rejected());
    await processCallReview(deps, ref, 2);
    expect(await saved(store)).toMatchObject({ status: 'unconfirmed', result: { outcome: 'not_reviewed', callId: ref.callId } });
    expect((await store.getCall('res-1', ref.callId))!.analysis!.incomplete).toEqual([{ part: 'review', failure: 'model_rejected' }]);
    expect(await store.listCaseEvents('case-f')).toEqual([expect.objectContaining({ type: 'follow_up_unconfirmed' })]);
  });

  describe('while the call may still be going (a stream reconnect)', () => {
    const live = () => [call({ transcript: ASKED_IN_CALL, endedAt: undefined as never, conversation: { endedBy: 'agent', at: '2026-10-02T02:59:30.000Z' } })];
    const wait = async (ctx: Awaited<ReturnType<typeof withFollowUp>>) => {
      ctx.advance(31);
      return ctx;
    };

    it('does not judge a missing answer from the first half of the call', async () => {
      const ctx = await wait(await withFollowUp(asked(), live()));
      ctx.reviewer.next(review({ followUp: { asked: true, askedTurn: 4, answerTurn: null, summary: '' } }));
      await processCallReview(ctx.deps, ref);
      expect(await saved(ctx.store)).toMatchObject({ status: 'asked', askedCallId: ref.callId });
      expect((await ctx.store.getCall('res-1', ref.callId))!.analysisPending).toBe(true);

      const ctx2 = await wait(await withFollowUp(asked(), live()));
      ctx2.reviewer.next(notAsked);
      await processCallReview(ctx2.deps, ref);
      expect(await saved(ctx2.store)).toMatchObject({ status: 'asked', attempts: 1 });
    });

    it('still records an answer that is already there, and settles the rest once telephony says the call ended', async () => {
      const ctx = await wait(await withFollowUp(asked(), live()));
      ctx.reviewer.next(answered);
      await processCallReview(ctx.deps, ref);
      expect(await saved(ctx.store)).toMatchObject({ status: 'answered' });

      const ended = await wait(await withFollowUp(asked(), live()));
      await ended.store.updateCall('res-1', ref.callId, (c) => ({ ...c, endedAt: '2026-10-02T03:00:10.000Z' }));
      ended.reviewer.next(review({ followUp: { asked: true, askedTurn: 4, answerTurn: null, summary: '' } }));
      await processCallReview(ended.deps, ref);
      expect(await saved(ended.store)).toMatchObject({ status: 'unconfirmed', result: { outcome: 'no_answer' } });
    });

    it('is picked up again by the sweep, and settled then that the call is over', async () => {
      const ctx = await wait(await withFollowUp(asked(), live()));
      ctx.reviewer.next(review({ followUp: { asked: true, askedTurn: 4, answerTurn: null, summary: '' } }));
      await processCallReview(ctx.deps, ref);
      expect(await saved(ctx.store)).toMatchObject({ status: 'asked' });

      ctx.advance(6 * 60);
      expect((await sweepPendingReviews(ctx.deps)).queued).toBe(1);
      ctx.reviewer.next(review({ followUp: { asked: true, askedTurn: 4, answerTurn: null, summary: '' } }));
      await processCallReview(ctx.deps, ref);
      expect(await saved(ctx.store)).toMatchObject({ status: 'unconfirmed', result: { outcome: 'no_answer' } });
      expect((await ctx.store.getCall('res-1', ref.callId))!.analysisPending).toBe(false);
    });

    it('settles it anyway once the last stream ended long ago', async () => {
      const ctx = await withFollowUp(asked(), [call({ transcript: ASKED_IN_CALL, endedAt: undefined as never, conversation: { endedBy: 'agent', at: '2026-10-02T02:50:00.000Z' } })]);
      ctx.reviewer.next(review({ followUp: { asked: true, askedTurn: 4, answerTurn: null, summary: '' } }));
      await processCallReview(ctx.deps, ref);
      expect(await saved(ctx.store)).toMatchObject({ status: 'unconfirmed', result: { outcome: 'no_answer' } });
    });
  });

  it('settles a call where the resident never spoke as not reached, without the model', async () => {
    const silent: Turn[] = [{ speaker: 'agent', text: 'Hello Maggie, this is KopiChat.', startMs: 0, endMs: 2000 }];
    const { deps, store, reviewer } = await withFollowUp(asked(), [call({ transcript: silent })]);
    await processCallReview(deps, ref);
    expect(reviewer.inputs).toEqual([]);
    expect(await saved(store)).toMatchObject({ status: 'approved', attempts: 1 });
  });

  it('changes nothing when the call is analysed a second time', async () => {
    const { deps, store, reviewer } = await withFollowUp();
    reviewer.next(answered, review({ followUp: { asked: true, askedTurn: 4, answerTurn: null, summary: '' } }));
    await processCallReview(deps, ref);
    const before = await saved(store);
    await store.updateCall('res-1', ref.callId, (c) => ({ ...c, analysisPending: true }));
    await processCallReview(deps, ref);
    expect(await saved(store)).toEqual(before);
    expect(reviewer.inputs[1]!.followUp).toBeUndefined();
    expect(await store.listCaseEvents('case-f')).toHaveLength(1);
  });

  it('is not asked about on a call staff requested, or on one imported from the past', async () => {
    for (const patch of [{ trigger: 'staff' as const, requestedBy: 'staff-1' }, { source: 'imported' as const }]) {
      const { deps, store, reviewer } = await withFollowUp(asked(), [call({ transcript: ASKED_IN_CALL, ...patch })]);
      await processCallReview(deps, ref);
      expect(reviewer.inputs[0]!.followUp).toBeUndefined();
      expect(await saved(store)).toMatchObject({ status: 'asked' });
    }
  });

  it('ignores a question that was put through some other call', async () => {
    const { deps, store, reviewer } = await withFollowUp(asked({ askedCallId: 'another-call' }));
    reviewer.next(answered);
    await processCallReview(deps, ref);
    expect(reviewer.inputs[0]!.followUp).toBeUndefined();
    expect(await saved(store)).toMatchObject({ status: 'asked', askedCallId: 'another-call' });
  });
});

describe('answer clips from the recording', () => {
  it('stores where each set-question answer sits in the recording the worker already read, with the repairs heard in it', async () => {
    const { deps, store, reviewer, recordings } = await setup({ calls: [call({ audioUri: 'gs://rec/res-1/2026-10-02-1.wav' })], voice: true });
    reviewer.next(review({ answers: [{ itemId: 'uls3.left_out', answer: 'Often', turn: 3 }] }));
    await expect(processCallReview(deps, ref)).resolves.toMatchObject({ outcome: 'analyzed' });
    expect(recordings.reads).toHaveLength(1);
    const c = (await store.getCall('res-1', ref.callId))!;
    expect(c.analysis!.clips).toEqual([
      { itemId: 'uls3.left_out', answer: 'Often', startMs: 11000, endMs: 17000, quote: TRANSCRIPT[3]!.text, responseMs: 1000, repairs: [{ kind: 'repetition', quote: 'a a biscuit' }] },
    ]);
  });

  it('still analyses the call when the recording is unreadable, with no clips', async () => {
    const { deps, store, reviewer, recordings } = await setup({ calls: [call({ audioUri: 'gs://rec/res-1/2026-10-02-1.wav' })], voice: true });
    recordings.fallback = Buffer.from('not audio');
    reviewer.next(review({ answers: [{ itemId: 'uls3.left_out', answer: 'Often', turn: 3 }] }));
    await expect(processCallReview(deps, ref)).resolves.toMatchObject({ outcome: 'analyzed' });
    const c = (await store.getCall('res-1', ref.callId))!;
    expect(c.analysis!.clips).toBeUndefined();
    expect(c.analysis!.answers).toHaveLength(1);
  });
});

const NOW = new Date('2026-10-02T03:00:00.000Z');

describe('the no-response backstop shares the gateway’s claim (ADR 0008, round 8)', () => {
  const silent = (extra: Record<string, unknown> = {}) =>
    call({
      transcript: [TRANSCRIPT[0]!],
      conversation: { endedBy: 'silent_after_greeting', at: '2026-10-02T02:05:00.000Z', stream: 2, noResponseEscalated: true, ...extra } as never,
    });
  const claimFor = (attemptId: string) => buildSignalClaimId({ orgId: 'org-1', residentId: 'res-1', source: 'silence', callId: ref.callId, attemptId });

  it('applies a missing escalation under the claim for a call from before attempts (stream 2), and the gateway’s later flag replays it', async () => {
    const { deps, store, notifications } = await setup({ calls: [silent()] });
    await processCallReview(deps, ref);
    const claim = await store.getSignalClaim(claimFor('s2'));
    expect(claim).not.toBeNull();
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(cases[0]!.id).toBe(claim!.caseId);
    const sent = notifications.tasks.length;
    expect(sent).toBeGreaterThan(0);
    const r = (await store.getResident('res-1'))!;
    const gateway = await persistImpactSignals(store, r, [createSilenceEscalation('res-1', 'silent_after_greeting', '2026-10-02T02:05:00.000Z')], {
      now: NOW,
      newId: () => 'unused',
      appBaseUrl: 'https://app.example',
      signalClaim: silenceClaimFor({ callId: ref.callId, attemptId: 's2' }),
    });
    expect(gateway.replayed).toBe(true);
    expect(gateway.changes[0]!.caseId).toBe(cases[0]!.id);
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
  });

  it('uses the attempt id the ending carries, and gateway and analyzer processing at once make one case', async () => {
    const { deps, store } = await setup({ calls: [silent({ attemptId: 'att-1' })] });
    const r = (await store.getResident('res-1'))!;
    const gateway = persistImpactSignals(store, r, [createSilenceEscalation('res-1', 'silent_after_greeting', '2026-10-02T02:05:00.000Z')], {
      now: NOW,
      newId: () => 'unused',
      appBaseUrl: 'https://app.example',
      signalClaim: silenceClaimFor({ callId: ref.callId, attemptId: 'att-1' }),
    });
    await Promise.all([processCallReview(deps, ref), gateway]);
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
    expect(await store.getSignalClaim(claimFor('att-1'))).not.toBeNull();
    const [c] = await store.listCasesByResident('res-1');
    // The silence is in exactly one case, once: not merged a second time through the unkeyed path.
    expect(c!.detections.filter((d) => d.noResponse)).toHaveLength(1);
    expect(c!.detections).toHaveLength(1);
    const entries = await store.listOutboxByCase(c!.id);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it('keeps a speech-based I1 from the same call out of the claim', async () => {
    const { deps, store } = await setup({ calls: [call({ transcript: breathless })] });
    await processCallReview(deps, ref);
    const [c] = await store.listCasesByResident('res-1');
    expect(c).toMatchObject({ rule: 'I1' });
    expect(c!.id).toMatch(/^case-\d+$/); // made by newId: unkeyed
    for (const a of ['legacy', 's1', 'att-1']) expect(await store.getSignalClaim(claimFor(a))).toBeNull();
  });

  const silenceOnly = (c: StoredCase) => c.detections.filter((d) => d.noResponse);
  const speech = (callId: string) => ({ residentId: 'res-1', rule: 'I1' as const, urgency: 'emergency' as const, confidence: 0.9, summary: 'Chest pain', evidence: [{ callId, quote: 'My chest hurts' }], detectedAt: '2026-10-02T02:04:00.000Z' });

  it('still applies the silence backstop when an open I1 already holds speech evidence from this call', async () => {
    const { deps, store } = await setup({ calls: [silent({ attemptId: 'att-1' })] });
    const r = (await store.getResident('res-1'))!;
    await persistImpactSignals(store, r, [speech(ref.callId)], { now: NOW, newId: () => 'speech-case', appBaseUrl: 'https://app.example' });
    await processCallReview(deps, ref);
    expect(await store.getSignalClaim(claimFor('att-1'))).toMatchObject({ caseId: 'speech-case' });
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(silenceOnly(cases[0]!)).toHaveLength(1);
  });

  it('applies the backstop on a retry after the speech I1 committed and the keyed write failed', async () => {
    const both = call({
      transcript: breathless,
      conversation: { endedBy: 'stopped_responding', at: '2026-10-02T02:05:00.000Z', stream: 1, attemptId: 'att-1', noResponseEscalated: true } as never,
    });
    const { deps, store } = await setup({ calls: [both] });
    const apply = store.applyKeyedSignal.bind(store);
    let failOnce = true;
    store.applyKeyedSignal = async (i) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('contention exhausted');
      }
      return apply(i);
    };
    await expect(processCallReview(deps, ref)).rejects.toThrow();
    expect(await store.getSignalClaim(claimFor('att-1'))).toBeNull();
    expect((await store.listCasesByResident('res-1')).length).toBe(1); // the speech I1 committed
    await processCallReview(deps, ref);
    expect(await store.getSignalClaim(claimFor('att-1'))).not.toBeNull();
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(silenceOnly(cases[0]!)).toHaveLength(1);
    expect(cases[0]!.detections.filter((d) => !d.noResponse)).toHaveLength(1); // the speech I1, once
  });

  it('dispatches a replayed pending entry under its stored attempt count', async () => {
    const { deps, store, notifications } = await setup({ calls: [silent({ attemptId: 'att-1' })] });
    notifications.fail = true; // the first dispatch fails
    await processCallReview(deps, ref).catch(() => {});
    const claim = (await store.getSignalClaim(claimFor('att-1')))!;
    const [first] = claim.outboxIds;
    await store.updateOutbox(first!, (e) => ({ ...e, attempts: 2 }));
    notifications.fail = false;
    await store.updateCall('res-1', ref.callId, (c) => ({ ...c, analysisPending: true }));
    await processCallReview(deps, ref);
    const names = notifications.tasks.map((t) => t.name);
    expect(names).toContain(`outbox-${first}-a2`);
    expect(names).not.toContain(`outbox-${first}-a0`);
    for (const id of claim.outboxIds.slice(1)) expect(names).toContain(`outbox-${id}-a0`);
    expect(new Set(names).size).toBe(names.length);
  });
});
