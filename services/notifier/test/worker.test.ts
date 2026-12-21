import { applyDeliveryStatusUpdate } from '@kopichat/store';
import { describe, expect, it, vi } from 'vitest';
import { DeliveryError } from '../src/channels.js';
import { SendGridEmail, TwilioSms } from '../src/channels.js';
import { dispatchOutboxEntry, extractOutboxTaskId, requeueStaleOutboxEntries } from '../src/worker.js';
import { entry, FakeSender, NOW, permanent, retryable, setup } from './fixtures.js';

const e = entry();

describe('extractOutboxTaskId', () => {
  it('accepts only a SHA-256 outbox id', () => {
    expect(extractOutboxTaskId({ outboxId: e.id })).toBe(e.id);
    expect(extractOutboxTaskId({ outboxId: '../etc' })).toBeNull();
    expect(extractOutboxTaskId({ outboxId: 5 })).toBeNull();
    expect(extractOutboxTaskId(null)).toBeNull();
  });
});

describe('dispatchOutboxEntry', () => {
  it('skips a waiting loneliness notice even when sharing was approved again after withdrawal', async () => {
    const notice = entry({ kind: 'loneliness', urgency: 'watch', familySharingRevision: 0 });
    const { store, deps, sms } = await setup({ entries: [notice] });
    await store.updateResident('res-1', (r) => ({
      ...r, consent: { ...r.consent!, shareMood: true, lastWithdrawal: { at: NOW.toISOString(), by: 'staff-1', revision: 1 } },
    }));
    expect(await dispatchOutboxEntry(deps, notice.id)).toMatchObject({ outcome: 'skipped', error: { code: 'family_sharing_not_allowed', retryable: false } });
    expect(await store.getOutbox(notice.id)).toMatchObject({ status: 'skipped' });
    expect(sms.sent).toHaveLength(0);
  });

  it('re-checks a retried emergency notification and sends only a neutral alert after withdrawal', async () => {
    const { store, deps, sms } = await setup();
    sms.failWith(retryable());
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('retry');
    await store.updateResident('res-1', (r) => ({ ...r, consent: { ...r.consent!, shareMood: false } }));
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('sent');
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0]?.body).toBe('Please contact Mdm Lim or the AAC care team right away.');
    expect(await store.getOutbox(e.id)).toMatchObject({ status: 'sent', body: sms.sent[0]!.body });
    expect(await store.getCase('case-1')).toMatchObject({ notifications: [expect.objectContaining({ recipient: 'family' })] });
  });

  it('sends, marks the entry sent and records it on the case', async () => {
    const { store, sms, deps } = await setup();
    expect(await dispatchOutboxEntry(deps, e.id)).toEqual({ outcome: 'sent', providerId: 'P1' });
    expect(sms.sent.map((s) => s.address)).toEqual(['+6591230002']);

    const saved = (await store.getOutbox(e.id))!;
    expect(saved).toMatchObject({ status: 'sent', attempts: 1, sentAt: NOW.toISOString(), providerId: 'P1' });
    expect(saved.leaseUntil).toBeUndefined();
    expect((await store.getCase('case-1'))!.notifications).toEqual([
      { recipient: 'family', channel: 'sms', address: '+6591230002', sentAt: NOW.toISOString() },
    ]);
  });

  it('runs a mocked outbox-to-SMS-and-email provider path', async () => {
    const emailEntry = entry({ channel: 'email', address: 'weiming@example.sg', urgency: 'watch', recipient: 'staff' });
    const smsEntry = entry({ urgency: 'watch', recipient: 'staff' });
    const fetchFn = vi.fn(async () => new Response('{}', { status: 202, headers: { 'x-message-id': 'mock-email' } }));
    const smsFetch = vi.fn(async () => new Response('{"sid":"mock-sms"}', { status: 201 }));
    const { store, deps } = await setup({ entries: [smsEntry, emailEntry], senders: {
      sms: new TwilioSms({ accountSid: 'AC-test', apiKeySid: 'SK-test', apiKeySecret: 'secret', apiBaseUrl: 'https://twilio.test', from: '+6591230007', allowedPrefixes: ['+65'] }, smsFetch),
      email: new SendGridEmail({ apiKey: 'test-key', from: 'alerts@example.sg', fromName: 'KopiChat', apiBaseUrl: 'https://sendgrid.test' }, fetchFn),
    } });
    expect((await dispatchOutboxEntry(deps, smsEntry.id)).outcome).toBe('sent');
    expect((await dispatchOutboxEntry(deps, emailEntry.id)).outcome).toBe('sent');
    expect(smsFetch).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect((await store.getOutbox(smsEntry.id))!.providerId).toBe('mock-sms');
    expect((await store.getOutbox(emailEntry.id))!.providerId).toBe('mock-email');
  });

  it('never sends a finished entry again', async () => {
    const { store, sms, deps } = await setup();
    await dispatchOutboxEntry(deps, e.id);
    expect(await dispatchOutboxEntry(deps, e.id)).toEqual({ outcome: 'done', status: 'sent' });
    expect(sms.sent).toHaveLength(1);
    expect((await store.getCase('case-1'))!.notifications).toHaveLength(1);
  });

  it('repairs the case record when it was not written the first time', async () => {
    const { store, deps } = await setup();
    const mutate = vi.spyOn(store, 'mutateCase').mockRejectedValueOnce(new Error('contention'));
    await expect(dispatchOutboxEntry(deps, e.id)).rejects.toThrow(/contention/);
    expect((await store.getOutbox(e.id))!.status).toBe('sent');
    mutate.mockRestore();
    expect(await dispatchOutboxEntry(deps, e.id)).toEqual({ outcome: 'done', status: 'sent' });
    expect((await store.getCase('case-1'))!.notifications).toHaveLength(1);
  });

  it('keeps a delivery report that arrives before the sent status is written', async () => {
    const { store, sms, deps } = await setup();
    const report = { status: 'delivered' as const, at: NOW.toISOString() };
    vi.spyOn(sms, 'send').mockImplementation(async () => {
      expect(await applyDeliveryStatusUpdate(store, e.id, 'P1', report)).toBe('updated');
      return { providerId: 'P1' };
    });
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('sent');
    expect((await store.getOutbox(e.id))!).toMatchObject({ status: 'sent', providerId: 'P1', delivery: report });
    expect((await store.getCase('case-1'))!.notifications).toEqual([
      { recipient: 'family', channel: 'sms', address: '+6591230002', sentAt: NOW.toISOString(), delivery: report },
    ]);
  });

  it('ignores a mismatched provider id and an out-of-order delivery callback', async () => {
    const { store, deps } = await setup();
    await dispatchOutboxEntry(deps, e.id);
    const delivered = { status: 'delivered' as const, at: NOW.toISOString() };
    const failed = { status: 'queued' as const, at: new Date(NOW.getTime() + 1000).toISOString() };
    expect(await applyDeliveryStatusUpdate(store, e.id, 'P1', delivered)).toBe('updated');
    expect(await applyDeliveryStatusUpdate(store, e.id, 'wrong-provider', delivered)).toBe('mismatch');
    expect(await applyDeliveryStatusUpdate(store, e.id, 'P1', failed)).toBe('stale');
    expect((await store.getOutbox(e.id))!.delivery).toEqual(delivered);
  });

  it('still marks the entry sent when its case is gone', async () => {
    const { store, deps } = await setup({ entries: [entry({ caseId: 'deleted' })] });
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('sent');
    expect((await store.getOutbox(e.id))!.status).toBe('sent');
  });

  it('reports a busy lease so a concurrent duplicate does not send twice', async () => {
    const { store, sms, deps, advance } = await setup();
    let release!: () => void;
    const slow = new FakeSender();
    vi.spyOn(slow, 'send').mockImplementation(() => new Promise((r) => (release = () => r({ providerId: 'slow' }))));
    deps.senders.sms = slow;
    const first = dispatchOutboxEntry(deps, e.id);
    await vi.waitFor(() => expect(slow.send).toHaveBeenCalled());
    deps.senders.sms = sms;
    expect(await dispatchOutboxEntry(deps, e.id)).toEqual({ outcome: 'busy' });
    release();
    expect((await first).outcome).toBe('sent');

    // An expired lease (the worker crashed) can be taken over.
    await store.updateOutbox(e.id, (x) => ({ ...x, status: 'pending', leaseUntil: NOW.toISOString() }));
    advance(61);
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('sent');
    expect(sms.sent).toHaveLength(1);
  });

  it('asks for a retry on temporary errors, then gives up after the attempt limit', async () => {
    const { store, sms, deps } = await setup();
    sms.failWith(retryable(), retryable(), retryable());
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('retry');
    const afterFirst = (await store.getOutbox(e.id))!;
    expect(afterFirst).toMatchObject({ status: 'pending', attempts: 1, lastError: { code: '20500', retryable: true } });
    expect(afterFirst.leaseUntil).toBeUndefined();
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('retry');
    expect(await dispatchOutboxEntry(deps, e.id)).toMatchObject({ outcome: 'failed', error: { retryable: true } });
    expect((await store.getOutbox(e.id))!).toMatchObject({ status: 'failed', attempts: 3 });
    expect((await store.getCase('case-1'))!.notifications).toEqual([]);
  });

  it('fails permanent errors immediately', async () => {
    const { store, sms, deps } = await setup();
    sms.failWith(permanent());
    expect(await dispatchOutboxEntry(deps, e.id)).toMatchObject({ outcome: 'failed', error: { code: '21211', retryable: false } });
    expect((await store.getOutbox(e.id))!.status).toBe('failed');
  });

  it('keeps provider auth failures failed without retrying', async () => {
    const { store, sms, deps } = await setup();
    sms.failWith(new DeliveryError('auth rejected', false, 'provider_auth'));
    expect(await dispatchOutboxEntry(deps, e.id)).toMatchObject({ outcome: 'failed', error: { code: 'provider_auth', retryable: false } });
    expect(await store.getOutbox(e.id)).toMatchObject({ status: 'failed', attempts: 1, lastError: { code: 'provider_auth' } });
  });

  it('treats unexpected errors as temporary', async () => {
    const { sms, deps } = await setup();
    sms.failWith(new Error('socket hang up'), 'weird');
    expect(await dispatchOutboxEntry(deps, e.id)).toMatchObject({ outcome: 'retry', error: { message: 'socket hang up', retryable: true } });
    expect(await dispatchOutboxEntry(deps, e.id)).toMatchObject({ outcome: 'retry', error: { message: 'weird' } });
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('sent');
  });

  it('skips channels that are not configured', async () => {
    const { store, deps } = await setup({ entries: [entry({ channel: 'email', address: 'weiming@example.sg' })], senders: {} });
    const id = entry({ channel: 'email', address: 'weiming@example.sg' }).id;
    expect(await dispatchOutboxEntry(deps, id)).toMatchObject({ outcome: 'skipped', error: { code: 'channel_disabled' } });
    expect((await store.getOutbox(id))!.status).toBe('skipped');
  });

  it('skips destinations that are not enabled', async () => {
    const { store, sms, deps } = await setup();
    sms.failWith(new DeliveryError('not enabled', false, 'destination_not_allowed'));
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('skipped');
    expect((await store.getOutbox(e.id))!.status).toBe('skipped');
  });

  it('cannot send a message that is still waiting for a person to agree to it', async () => {
    const held = entry({ idempotencyKey: 'contact:call-1', kind: 'contact_request', recipient: 'contact', status: 'awaiting_approval' });
    const { store, sms, deps } = await setup({ entries: [held] });
    expect(await dispatchOutboxEntry(deps, held.id)).toEqual({ outcome: 'done', status: 'awaiting_approval' });
    expect(sms.sent).toEqual([]);
    expect((await store.getOutbox(held.id))!.attempts).toBe(0);
  });

  it('sends an approved contact request, and puts nothing about it on a case', async () => {
    const approved = entry({ idempotencyKey: 'contact:call-1', kind: 'contact_request', recipient: 'contact', address: '+6591112222' });
    const { store, sms, deps } = await setup({ entries: [approved] });
    expect(await dispatchOutboxEntry(deps, approved.id)).toMatchObject({ outcome: 'sent' });
    expect(sms.sent.map((s) => s.address)).toEqual(['+6591112222']);
    // The message belongs to a call and to someone outside the household, so the case is untouched.
    expect((await store.getCase('case-1'))!.notifications).toEqual([]);
  });

  it('handles unknown ids and store failures', async () => {
    const { store, deps } = await setup();
    expect(await dispatchOutboxEntry(deps, 'f'.repeat(64))).toEqual({ outcome: 'not_found' });
    vi.spyOn(store, 'updateOutbox').mockRejectedValueOnce(new Error('firestore down'));
    await expect(dispatchOutboxEntry(deps, e.id)).rejects.toThrow(/firestore down/);
  });

  it('reports skipped and failed entries as done on a duplicate task', async () => {
    const { deps, sms } = await setup();
    sms.failWith(permanent());
    await dispatchOutboxEntry(deps, e.id);
    expect(await dispatchOutboxEntry(deps, e.id)).toEqual({ outcome: 'done', status: 'failed' });
  });
});

describe('requeueStaleOutboxEntries', () => {
  const a = entry();
  const b = entry({ channel: 'email', address: 'weiming@example.sg' });

  it('re-queues pending entries that have been untouched for a while', async () => {
    const { queue, deps, advance } = await setup({ entries: [a, b] });
    expect(await requeueStaleOutboxEntries(deps)).toEqual({ queued: 0, errors: [] });
    advance(121);
    expect(await requeueStaleOutboxEntries(deps)).toEqual({ queued: 2, errors: [] });
    expect(queue.tasks.map((t) => t.name).sort()).toEqual([`outbox-${a.id}-a0`, `outbox-${b.id}-a0`].sort());
    expect(await requeueStaleOutboxEntries(deps)).toEqual({ queued: 2, errors: [] });
    expect(queue.tasks).toHaveLength(2);
  });

  it('uses a new task name after a failed attempt and leaves leased or finished entries alone', async () => {
    const { store, sms, queue, deps, advance } = await setup({ entries: [a, b] });
    sms.failWith(retryable());
    await dispatchOutboxEntry(deps, a.id);
    await store.updateOutbox(b.id, (x) => ({ ...x, leaseUntil: new Date(NOW.getTime() + 600_000).toISOString() }));
    advance(121);
    await requeueStaleOutboxEntries(deps);
    expect(queue.tasks.map((t) => t.name)).toEqual([`outbox-${a.id}-a1`]);

    await dispatchOutboxEntry(deps, a.id);
    advance(121);
    queue.tasks.length = 0;
    await requeueStaleOutboxEntries(deps);
    expect(queue.tasks).toEqual([]);
  });

  it('reports queue errors', async () => {
    const { queue, deps, advance } = await setup();
    queue.fail = true;
    advance(121);
    const r = await requeueStaleOutboxEntries(deps);
    expect(r.queued).toBe(0);
    expect(r.errors[0]).toMatch(/tasks unavailable/);
  });

  it('reports non-Error rejections', async () => {
    const { queue, deps, advance } = await setup();
    vi.spyOn(queue, 'enqueue').mockRejectedValue('nope');
    advance(121);
    expect((await requeueStaleOutboxEntries(deps)).errors[0]).toMatch(/nope/);
  });
});
