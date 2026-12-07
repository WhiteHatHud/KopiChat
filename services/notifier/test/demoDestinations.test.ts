import type { DemoSettings, Resident } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { dispatchOutboxEntry } from '../src/worker.js';
import { entry, FakeSender, setup } from './fixtures.js';

const TEST_PHONE = '+6591112222';
const TEST_EMAIL = 'tester@example.sg';
const demo: DemoSettings = {
  destinations: [
    { id: 'phone-a', label: 'Test phone A', phone: TEST_PHONE, email: TEST_EMAIL, holder: 'Presenter', consentedAt: '2026-11-01T00:00:00.000Z', recordedBy: 'ops@kopichat.example' },
  ],
  enabledAt: '2026-11-01T00:00:00.000Z',
  enabledBy: 'ops@kopichat.example',
};

function resident(family: Resident['family']): Resident {
  return {
    id: 'res-1',
    orgId: 'org-1',
    name: 'Mdm Lim Mei Ling',
    preferredName: 'Auntie Mei',
    phone: TEST_PHONE,
    channel: 'pstn',
    callTime: '10:00',
    timeZone: 'Asia/Singapore',
    vulnerability: { livesAlone: true, hasCloseSupporter: false, needsCare: false, chronicConditions: [] },
    staff: { name: 'Nurul', phone: TEST_PHONE },
    ...(family ? { family } : {}),
    familyLookup: [],
    serviceStartedAt: '2026-09-01T00:00:00.000Z',
    active: true,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  };
}

/** A sandbox organisation's alerts reach only the phones and inboxes registered for demonstrations. */
describe('messages for a sandbox organisation', () => {
  it('go to a registered test phone', async () => {
    const e = entry({ address: TEST_PHONE });
    const { deps, sms } = await setup({ entries: [e], organization: { demo } });
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('sent');
    expect(sms.sent).toHaveLength(1);
  });

  it('are skipped for good to any other number, and say why', async () => {
    const e = entry({ address: '+6591230002' });
    const { deps, sms, store } = await setup({ entries: [e], organization: { demo } });
    expect(await dispatchOutboxEntry(deps, e.id)).toEqual({ outcome: 'skipped', error: { code: 'destination_not_allowed', message: expect.any(String), retryable: false } });
    expect(sms.sent).toHaveLength(0);
    expect(await store.getOutbox(e.id)).toMatchObject({ status: 'skipped', lastError: { code: 'destination_not_allowed' } });
  });

  it('check voice alerts and email the same way', async () => {
    const voice = new FakeSender();
    const email = new FakeSender();
    const entries = [
      entry({ channel: 'voice', address: TEST_PHONE }),
      entry({ channel: 'voice', address: '+6591230002' }),
      entry({ channel: 'email', address: 'Tester@Example.sg' }),
      entry({ channel: 'email', address: 'someone@example.sg' }),
    ];
    const { deps } = await setup({ entries, senders: { voice, email }, organization: { demo } });
    const outcomes = [];
    for (const e of entries) outcomes.push((await dispatchOutboxEntry(deps, e.id)).outcome);
    expect(outcomes).toEqual(['sent', 'skipped', 'sent', 'skipped']);
    expect(voice.sent.map((e) => e.address)).toEqual([TEST_PHONE]);
    expect(email.sent).toHaveLength(1);
  });

  it('push only to tokens of a next-of-kin contact who is a test destination', async () => {
    const push = new FakeSender();
    const token = 'fcm-token-of-the-test-phone';
    const e = entry({ channel: 'push', address: token });
    const allowed = await setup({ entries: [e], senders: { push }, organization: { demo }, withResident: false });
    await allowed.store.createResident(resident({ name: 'Wei Ming', sms: TEST_PHONE, pushTokens: [token] }));
    expect((await dispatchOutboxEntry(allowed.deps, e.id)).outcome).toBe('sent');

    const stranger = await setup({ entries: [e], senders: { push }, organization: { demo }, withResident: false });
    await stranger.store.createResident(resident({ name: 'Wei Ming', sms: '+6591230002', pushTokens: [token] }));
    expect((await dispatchOutboxEntry(stranger.deps, e.id)).outcome).toBe('skipped');

    const unknownToken = await setup({ entries: [e], senders: { push }, organization: { demo }, withResident: false });
    await unknownToken.store.createResident(resident({ name: 'Wei Ming', sms: TEST_PHONE, pushTokens: [] }));
    expect((await dispatchOutboxEntry(unknownToken.deps, e.id)).outcome).toBe('skipped');
    expect(push.sent).toHaveLength(1);
  });

  it('are unchanged for an organisation that is not a sandbox', async () => {
    const e = entry({ address: '+6591230002' });
    const { deps, sms } = await setup({ entries: [e] });
    expect((await dispatchOutboxEntry(deps, e.id)).outcome).toBe('sent');
    expect(sms.sent).toHaveLength(1);
  });
});
