import { describe, expect, it } from 'vitest';
import { applyAuthFailedOutboxRecovery, reviewAuthFailedOutboxRecovery } from '../src/recovery.js';
import { entry, setup } from './fixtures.js';

describe('auth failed outbox recovery', () => {
  it('lists safe eligible entries without address or body, then requeues only confirmed ids', async () => {
    const failed = entry({ status: 'failed', lastError: { code: 'provider_auth', message: 'auth', retryable: false }, urgency: 'watch' });
    const { store, deps } = await setup({ entries: [failed] });
    const review = await reviewAuthFailedOutboxRecovery(deps);
    expect(review.entries).toEqual([expect.objectContaining({ id: failed.id, caseId: 'case-1', channel: 'sms' })]);
    expect(JSON.stringify(review)).not.toContain(failed.address);
    expect(JSON.stringify(review)).not.toContain(failed.body);
    expect(await applyAuthFailedOutboxRecovery(deps, [failed.id])).toEqual({ requeued: [failed.id], skipped: [], enqueueFailed: [] });
    expect(await store.getOutbox(failed.id)).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await applyAuthFailedOutboxRecovery(deps, [failed.id])).toEqual({ requeued: [], skipped: [failed.id], enqueueFailed: [] });
  });

  it('requires explicit emergency and stale confirmation and excludes closed cases', async () => {
    const urgent = entry({ status: 'failed', lastError: { code: 'provider_auth', message: 'auth', retryable: false } });
    const old = entry({ channel: 'email', address: 'weiming@example.sg', status: 'failed', createdAt: '2026-10-02T00:00:00.000Z', urgency: 'watch', lastError: { code: 'provider_auth', message: 'auth', retryable: false } });
    const { store, deps } = await setup({ entries: [urgent, old] });
    expect(await applyAuthFailedOutboxRecovery(deps, [urgent.id, old.id])).toEqual({ requeued: [], skipped: [urgent.id, old.id], enqueueFailed: [] });
    expect(await applyAuthFailedOutboxRecovery(deps, [urgent.id, old.id], { emergencyConfirmedIds: [urgent.id], staleOverrideIds: [old.id] })).toEqual({ requeued: [urgent.id, old.id], skipped: [], enqueueFailed: [] });
    const closed = entry({ channel: 'voice', address: '+6591230009', status: 'failed', urgency: 'watch', lastError: { code: 'provider_auth', message: 'auth', retryable: false } });
    await store.enqueueOutbox([closed]);
    await store.putCase({ ...(await store.getCase('case-1'))!, status: 'closed' });
    expect((await reviewAuthFailedOutboxRecovery(deps)).entries.find((x) => x.id === closed.id)).toMatchObject({ eligible: false, reason: 'case_not_relevant' });
  });

  it('keeps attempt count to produce a fresh task name and reports enqueue failures separately', async () => {
    const failed = entry({ status: 'failed', attempts: 2, lastError: { code: 'provider_auth', message: 'auth', retryable: false }, urgency: 'watch' });
    const { store, deps, queue } = await setup({ entries: [failed] });
    queue.tasks.push({ name: `outbox-${failed.id}-a0`, payload: { outboxId: failed.id } } as never);
    expect(await applyAuthFailedOutboxRecovery(deps, [failed.id])).toEqual({ requeued: [failed.id], skipped: [], enqueueFailed: [] });
    expect(queue.tasks.at(-1)?.name).toBe(`outbox-${failed.id}-a2`);
    expect((await store.getOutbox(failed.id))?.attempts).toBe(2);
    const failed2 = entry({ channel: 'email', address: 'weiming@example.sg', status: 'failed', attempts: 1, urgency: 'watch', lastError: { code: 'provider_auth', message: 'auth', retryable: false } });
    const { deps: deps2, queue: q2 } = await setup({ entries: [failed2] });
    q2.fail = true;
    expect(await applyAuthFailedOutboxRecovery(deps2, [failed2.id])).toEqual({ requeued: [], skipped: [], enqueueFailed: [failed2.id] });
  });
});
