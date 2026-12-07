import { hashOutboxKey, MemoryStore, persistImpactSignals } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { detection, makeResident, NOW, storedCase } from './helpers.js';

function setup() {
  const store = new MemoryStore();
  let n = 0;
  const opts = { now: NOW, newId: () => `case-${++n}`, appBaseUrl: 'https://app.example' };
  return { store, opts };
}

const i1 = detection({ rule: 'I1', urgency: 'emergency', summary: 'Reported chest pain', evidence: [{ callId: 'c1', quote: 'My chest hurts' }] });

describe('persistImpactSignals', () => {
  it('opens an emergency case and queues immediate notifications for staff and family', async () => {
    const { store, opts } = setup();
    const resident = makeResident('res-1');
    const { changes, outbox } = await persistImpactSignals(store, resident, [i1], opts);
    expect(changes).toMatchObject([{ type: 'created', caseId: 'case-1', to: 'emergency' }]);
    expect((await store.getCase('case-1'))?.autoUrgency).toBe('emergency');
    expect(outbox.map((e) => `${e.recipient}:${e.channel}`).sort()).toEqual([
      'family:email',
      'family:sms',
      'family:voice',
      'staff:email',
      'staff:voice',
    ]);
    expect(outbox.every((e) => e.priority === 'immediate' && e.status === 'pending' && e.residentId === 'res-1')).toBe(true);
    expect(outbox[0]!.id).toBe(hashOutboxKey(outbox[0]!.idempotencyKey));
    expect(outbox.every((e) => !e.idempotencyKey.includes(e.address))).toBe(true);
    expect(outbox.find((e) => e.recipient === 'staff')!.body).toContain('https://app.example/staff/cases/case-1');
    expect(outbox.find((e) => e.recipient === 'family')!.body).not.toContain('My chest hurts');
  });

  it('skips channels handled elsewhere', async () => {
    const { store, opts } = setup();
    const resident = makeResident('res-1', { family: { name: 'Alice Lim', sms: '+6591000002', voice: '+6591000002' } });
    const { outbox } = await persistImpactSignals(store, resident, [i1], { ...opts, skipChannels: ['voice'] });
    expect(outbox.some((e) => e.channel === 'voice')).toBe(false);
  });

  it('merges into an open case without losing staff fields, and never notifies twice', async () => {
    const { store, opts } = setup();
    const resident = makeResident('res-1');
    await store.putCase(storedCase({ id: 'existing', rule: 'I1', autoUrgency: 'emergency', staffScoreOffset: 5 }));
    const first = await persistImpactSignals(store, resident, [i1], opts);
    expect(first.changes).toMatchObject([{ type: 'updated', caseId: 'existing' }]);
    expect(first.outbox).toEqual([]);
    const c = (await store.getCase('existing'))!;
    expect(c.detections).toHaveLength(2);
    expect(c.staffScoreOffset).toBe(5);
  });

  it('escalates an open case and is idempotent when retried', async () => {
    const { store, opts } = setup();
    const resident = makeResident('res-1');
    await store.putCase(storedCase({ id: 'i2', rule: 'I2', autoUrgency: 'watch' }));
    const urgent = detection({ urgency: 'urgent' });
    const a = await persistImpactSignals(store, resident, [urgent], opts);
    expect(a.changes).toMatchObject([{ type: 'escalated', to: 'urgent' }]);
    expect(a.outbox.every((e) => e.recipient === 'staff')).toBe(true);
    expect(a.outbox.length).toBeGreaterThan(0);
    await store.putCase(storedCase({ id: 'i2', rule: 'I2', autoUrgency: 'watch' }));
    const retried = await persistImpactSignals(store, resident, [urgent], opts);
    expect(retried.outbox).toEqual([]);
  });

  it('drops a staff-lowered urgency once a detection goes above it, and keeps it otherwise', async () => {
    const { store, opts } = setup();
    const resident = makeResident('res-1');
    await store.putCase(storedCase({ id: 'i2', rule: 'I2', autoUrgency: 'urgent', staffUrgency: 'watch' }));
    await persistImpactSignals(store, resident, [detection({ urgency: 'watch' })], opts);
    expect((await store.getCase('i2'))?.staffUrgency).toBe('watch');
    const { changes } = await persistImpactSignals(store, resident, [detection({ urgency: 'urgent' })], opts);
    expect(changes).toMatchObject([{ type: 'escalated', from: 'watch', to: 'urgent' }]);
    expect((await store.getCase('i2'))?.staffUrgency).toBeUndefined();
  });

  it('ignores closed cases', async () => {
    const { store, opts } = setup();
    await store.putCase(storedCase({ id: 'old', rule: 'I1', autoUrgency: 'emergency', status: 'closed' }));
    const { changes } = await persistImpactSignals(store, makeResident('res-1'), [i1], opts);
    expect(changes[0]).toMatchObject({ type: 'created', caseId: 'case-1' });
  });
});
