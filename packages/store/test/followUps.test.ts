import type { FollowUp, FollowUpReview, Turn } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { allowsFollowUpPrompt, completeFollowUpFromCall, locateActiveFollowUp, reserveNextFollowUp } from '../src/followUps.js';
import { MemoryStore } from '../src/memory.js';
import type { StoredCase } from '../src/model.js';

const NOW = new Date('2026-10-05T01:00:00.000Z');
const QUESTION = 'Did you sleep well last night?';

function followUp(overrides: Partial<FollowUp> = {}): FollowUp {
  return {
    id: 'f1',
    topics: ['sleep'],
    question: QUESTION,
    summary: 'Checks how they slept.',
    status: 'approved',
    createdAt: '2026-10-04T00:00:00.000Z',
    createdBy: { uid: 'staff-1', name: 'Mei Lin' },
    approvedAt: '2026-10-04T00:05:00.000Z',
    approvedBy: { uid: 'staff-1', name: 'Mei Lin' },
    attempts: 0,
    ...overrides,
  };
}

function theCase(overrides: Partial<StoredCase> = {}): StoredCase {
  return {
    id: 'case-1',
    orgId: 'org-1',
    residentId: 'res-1',
    rule: 'I2',
    autoUrgency: 'watch',
    status: 'open',
    detections: [],
    firstDetectedAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    notifications: [],
    followUps: [followUp()],
    ...overrides,
  };
}

async function seeded(...cases: StoredCase[]) {
  const store = new MemoryStore();
  for (const c of cases) await store.putCase(c);
  return store;
}

const TRANSCRIPT: Turn[] = [
  { speaker: 'agent', text: 'Hello Auntie Mei.', startMs: 0, endMs: 1000 },
  { speaker: 'resident', text: 'Hello.', startMs: 1200, endMs: 1800 },
  { speaker: 'agent', text: 'Did you sleep well last night?', startMs: 2000, endMs: 3500 },
  { speaker: 'resident', text: 'Not really.', startMs: 3800, endMs: 4500 },
];
const REVIEW: FollowUpReview = { asked: true, askedTurn: 2, answerTurn: 3, summary: 'Slept badly.' };

describe('allowsFollowUpPrompt', () => {
  it('is for cases still being worked on, and never an emergency', () => {
    expect(allowsFollowUpPrompt({ status: 'open', rule: 'I2' })).toBe(true);
    expect(allowsFollowUpPrompt({ status: 'in_progress', rule: 'I3' })).toBe(true);
    expect(allowsFollowUpPrompt({ status: 'open', rule: 'I5' })).toBe(true);
    expect(allowsFollowUpPrompt({ status: 'closed', rule: 'I2' })).toBe(false);
    expect(allowsFollowUpPrompt({ status: 'open', rule: 'I1' })).toBe(false);
  });
});

describe('reserveNextFollowUp', () => {
  it('hands the approved question to the call and counts it', async () => {
    const store = await seeded(theCase());
    const got = await reserveNextFollowUp(store, 'res-1', 'call-1', NOW);
    expect(got?.caseId).toBe('case-1');
    expect(got?.followUp).toMatchObject({ id: 'f1', status: 'asked', attempts: 1, askedCallId: 'call-1', askedAt: NOW.toISOString() });
    expect((await store.getCase('case-1'))!.followUps![0]).toMatchObject({ status: 'asked', askedCallId: 'call-1' });
  });

  it('gives a second stream of the same call the same question, without counting it again', async () => {
    const store = await seeded(theCase());
    await reserveNextFollowUp(store, 'res-1', 'call-1', NOW);
    const again = await reserveNextFollowUp(store, 'res-1', 'call-1', new Date(NOW.getTime() + 60_000));
    expect(again?.followUp).toMatchObject({ id: 'f1', attempts: 1, askedAt: NOW.toISOString() });
  });

  it('does not hand a question another call has taken to a different call', async () => {
    const store = await seeded(theCase());
    await reserveNextFollowUp(store, 'res-1', 'call-1', NOW);
    expect(await reserveNextFollowUp(store, 'res-1', 'call-2', NOW)).toBeNull();
  });

  it('gives one question per call, oldest approval first, and the other waits for the next call', async () => {
    const store = await seeded(
      theCase({ followUps: [followUp({ id: 'late', approvedAt: '2026-10-04T09:00:00.000Z' })] }),
      theCase({ id: 'case-2', rule: 'I3', followUps: [followUp({ id: 'early', approvedAt: '2026-10-04T01:00:00.000Z' })] }),
    );
    expect((await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))?.followUp.id).toBe('early');
    expect((await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))?.followUp.id).toBe('early');
    expect((await store.getCase('case-1'))!.followUps![0]!.status).toBe('approved');
  });

  it('gives two streams that start at the same moment the same one question, not one each', async () => {
    const store = await seeded(
      theCase({ followUps: [followUp({ id: 'late', approvedAt: '2026-10-04T09:00:00.000Z' })] }),
      theCase({ id: 'case-2', rule: 'I3', followUps: [followUp({ id: 'early', approvedAt: '2026-10-04T01:00:00.000Z' })] }),
    );
    const [a, b] = await Promise.all([reserveNextFollowUp(store, 'res-1', 'call-1', NOW), reserveNextFollowUp(store, 'res-1', 'call-1', NOW)]);
    expect(a?.followUp.id).toBe('early');
    expect(b?.followUp.id).toBe('early');
    expect((await store.getCase('case-1'))!.followUps![0]!.status).toBe('approved');
    expect((await store.getCase('case-2'))!.followUps![0]).toMatchObject({ status: 'asked', attempts: 1 });
  });

  it('keeps the question a call was told even if its case is closed before the call reconnects', async () => {
    const store = await seeded(theCase());
    await reserveNextFollowUp(store, 'res-1', 'call-1', NOW);
    await store.mutateCase('case-1', (c) => ({ case: { ...c, status: 'closed' }, events: [] }));
    expect((await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))?.followUp).toMatchObject({ id: 'f1', status: 'asked' });
  });

  it('does not hand a second question to a call that has already had its question answered', async () => {
    const store = await seeded(
      theCase({ followUps: [followUp({ id: 'one', status: 'answered', attempts: 1, askedCallId: 'call-1' })] }),
      theCase({ id: 'case-2', rule: 'I3', followUps: [followUp({ id: 'two' })] }),
    );
    expect(await reserveNextFollowUp(store, 'res-1', 'call-1', NOW)).toBeNull();
    expect((await store.getCase('case-2'))!.followUps![0]!.status).toBe('approved');
  });

  it('checks the wording again and never hands out one that would not pass today', async () => {
    const store = await seeded(theCase({ followUps: [followUp({ question: 'Before we finish, could you say goodbye and hang up now?' })] }));
    expect(await reserveNextFollowUp(store, 'res-1', 'call-1', NOW)).toBeNull();
    expect((await store.getCase('case-1'))!.followUps![0]!.status).toBe('approved');
  });

  it.each([
    ['proposed', { status: 'proposed' as const }],
    ['discarded', { status: 'discarded' as const }],
    ['answered', { status: 'answered' as const }],
  ])('ignores a question that is %s', async (_label, patch) => {
    const store = await seeded(theCase({ followUps: [followUp(patch)] }));
    expect(await reserveNextFollowUp(store, 'res-1', 'call-1', NOW)).toBeNull();
  });

  it('ignores closed cases, emergencies, and other seniors', async () => {
    const store = await seeded(
      theCase({ id: 'closed', status: 'closed' }),
      theCase({ id: 'emergency', rule: 'I1' }),
      theCase({ id: 'someone-else', residentId: 'res-2' }),
    );
    expect(await reserveNextFollowUp(store, 'res-1', 'call-1', NOW)).toBeNull();
    expect((await store.getCase('someone-else'))!.followUps![0]!.status).toBe('approved');
  });

  it('is null when nobody has asked for anything', async () => {
    expect(await reserveNextFollowUp(await seeded(theCase({ followUps: undefined })), 'res-1', 'call-1', NOW)).toBeNull();
  });
});

describe('completeFollowUpFromCall for a case closed meanwhile', () => {
  it('does not put the question back to wait for another call', async () => {
    const store = await seeded(theCase());
    const claimed = (await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))!;
    await store.mutateCase('case-1', (c) => ({ case: { ...c, status: 'closed' }, events: [] }));
    const notAsked: FollowUpReview = { asked: false, askedTurn: 0, answerTurn: null, summary: '' };
    await completeFollowUpFromCall(store, claimed, 'call-1', TRANSCRIPT, notAsked, NOW, () => 'e1');
    expect((await store.getCase('case-1'))!.followUps![0]).toMatchObject({ status: 'discarded' });
  });
});

describe('locateActiveFollowUp', () => {
  it('finds the question put through a call, even if its case has since been closed', async () => {
    const store = await seeded(theCase());
    await reserveNextFollowUp(store, 'res-1', 'call-1', NOW);
    await store.mutateCase('case-1', (c) => ({ case: { ...c, status: 'closed' }, events: [] }));
    expect((await locateActiveFollowUp(store, 'res-1', 'call-1'))?.followUp.id).toBe('f1');
    expect(await locateActiveFollowUp(store, 'res-1', 'call-2')).toBeNull();
  });
});

describe('completeFollowUpFromCall', () => {
  let n = 0;
  const newId = () => `event-${++n}`;

  it('appends the answer to the case and records it in its activity, leaving urgency and rank alone', async () => {
    const store = await seeded(theCase());
    const ref = (await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))!;
    const done = await completeFollowUpFromCall(store, ref, 'call-1', TRANSCRIPT, REVIEW, NOW, newId);
    expect(done).toMatchObject({ status: 'answered', result: { outcome: 'answered', quote: 'Not really.', answer: 'Slept badly.', callId: 'call-1' } });

    const saved = (await store.getCase('case-1'))!;
    expect(saved.followUps![0]!.status).toBe('answered');
    expect(saved).toMatchObject({ autoUrgency: 'watch', updatedAt: '2026-10-01T00:00:00.000Z' });
    expect(saved.staffUrgency).toBeUndefined();
    const events = await store.listCaseEvents('case-1');
    expect(events).toEqual([expect.objectContaining({ type: 'follow_up_answered', actorUid: 'system', reason: expect.stringContaining('Slept badly.') })]);
  });

  it('marks a question that got no answer as unconfirmed, with the reason', async () => {
    const store = await seeded(theCase());
    const ref = (await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))!;
    await completeFollowUpFromCall(store, ref, 'call-1', TRANSCRIPT, { ...REVIEW, answerTurn: null }, NOW, newId);
    expect((await store.getCase('case-1'))!.followUps![0]).toMatchObject({ status: 'unconfirmed', result: { outcome: 'no_answer' } });
    expect(await store.listCaseEvents('case-1')).toEqual([expect.objectContaining({ type: 'follow_up_unconfirmed', reason: expect.stringContaining('did not answer') })]);
  });

  it('puts a question that was not reached back for the next call, without an event', async () => {
    const store = await seeded(theCase());
    const ref = (await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))!;
    await completeFollowUpFromCall(store, ref, 'call-1', TRANSCRIPT, { asked: false, askedTurn: 0, answerTurn: null, summary: '' }, NOW, newId);
    expect((await store.getCase('case-1'))!.followUps![0]).toMatchObject({ status: 'approved', attempts: 1 });
    expect(await store.listCaseEvents('case-1')).toEqual([]);
    expect((await reserveNextFollowUp(store, 'res-1', 'call-2', NOW))?.followUp).toMatchObject({ attempts: 2, askedCallId: 'call-2' });
  });

  it('changes nothing when the call is analysed a second time', async () => {
    const store = await seeded(theCase());
    const ref = (await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))!;
    await completeFollowUpFromCall(store, ref, 'call-1', TRANSCRIPT, REVIEW, NOW, newId);
    const before = await store.getCase('case-1');
    expect(await completeFollowUpFromCall(store, ref, 'call-1', TRANSCRIPT, { ...REVIEW, answerTurn: null }, NOW, newId)).toBeNull();
    expect(await store.getCase('case-1')).toEqual(before);
    expect(await store.listCaseEvents('case-1')).toHaveLength(1);
  });

  it('does nothing if the follow-up has gone from the case', async () => {
    const store = await seeded(theCase());
    const ref = (await reserveNextFollowUp(store, 'res-1', 'call-1', NOW))!;
    await store.mutateCase('case-1', (c) => ({ case: { ...c, followUps: [] }, events: [] }));
    expect(await completeFollowUpFromCall(store, ref, 'call-1', TRANSCRIPT, REVIEW, NOW, newId)).toBeNull();
  });
});
