import type { Detection } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { persistImpactSignals } from '../src/detections.js';
import { MemoryStore } from '../src/memory.js';
import type { Resident, StoredCase } from '../src/model.js';

const NOW = new Date('2026-10-13T01:00:00.000Z');
const resident = {
  id: 'res-1',
  orgId: 'org-1',
  name: 'Mdm Tan',
  staff: { name: 'Wei Ling', phone: '+6591000001', email: 'staff@example.test' },
} as unknown as Resident;
const silence: Detection = {
  residentId: 'res-1', rule: 'I1', urgency: 'emergency', confidence: 1, noResponse: 'silent_after_greeting',
  summary: 'No response after all check-in prompts.', evidence: [], detectedAt: NOW.toISOString(),
};
function opts(signalKey?: string, id = 'case-a') {
  let n = 0;
  return { now: NOW, appBaseUrl: 'https://app.example', newId: () => (n++ ? `${id}-${n - 1}` : id), ...(signalKey ? { signalKey } : {}) };
}

describe('createCaseIfAbsent', () => {
  it('creates once and reports false for an id that exists, leaving the first untouched', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts());
    const first = (await store.getCase('case-a'))!;
    expect(await store.createCaseIfAbsent({ ...first, id: 'fresh' })).toBe(true);
    expect(await store.createCaseIfAbsent({ ...first, id: 'fresh', autoUrgency: 'watch' })).toBe(false);
    expect((await store.getCase('fresh'))!.autoUrgency).toBe('emergency');
  });
});

describe('signalKey', () => {
  it('two concurrent flaggers for one attempt create exactly one case and one detection', async () => {
    const store = new MemoryStore();
    const both = await Promise.all([
      persistImpactSignals(store, resident, [silence], opts('k1')),
      persistImpactSignals(store, resident, [silence], opts('k1')),
    ]);
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections).toHaveLength(1);
    expect(cases[0]!.signalKeys).toEqual(['k1']);
    expect(both[0]!.changes[0]!.caseId).toBe(both[1]!.changes[0]!.caseId);
  });

  it('never merges the same signal twice into an existing open I1 case', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts('k1'));
    // another flagger arrives with a different generated id: still the same attempt
    await persistImpactSignals(store, resident, [silence], opts('k1', 'other'));
    await persistImpactSignals(store, resident, [silence], opts('k1', 'third'));
    const [c] = await store.listCasesByResident('res-1');
    expect(c!.detections).toHaveLength(1);
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
  });

  it('merges a different attempt’s signal into the open case normally, and remembers both keys', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts('k1'));
    const later = { ...silence, detectedAt: new Date(NOW.getTime() + 60000).toISOString() };
    await persistImpactSignals(store, resident, [later], opts('k2', 'case-b'));
    const cases = await store.listCasesByResident('res-1');
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections).toHaveLength(2);
    expect(cases[0]!.signalKeys).toEqual(['k1', 'k2']);
  });

  it('a replay finds a case that was closed in the meantime and does not open another', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts('k1'));
    await store.mutateCase('case-a', (c) => ({ case: { ...c, status: 'closed' } as StoredCase, events: [] }));
    const again = await persistImpactSignals(store, resident, [silence], opts('k1', 'case-a'));
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
    expect(again.changes[0]!.caseId).toBe('case-a');
  });

  it('leaves callers without a key exactly as they were', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts());
    await persistImpactSignals(store, resident, [silence], opts(undefined, 'again'));
    const [c] = await store.listCasesByResident('res-1');
    expect(c!.detections).toHaveLength(2);
    expect(c!.signalKeys).toBeUndefined();
  });
});

describe('signalKey with cases that close', () => {
  const close = (store: MemoryStore, id: string) => store.mutateCase(id, (c) => ({ case: { ...c, status: 'closed' } as StoredCase, events: [] }));

  it('saves a new case, carrying the key, when staff close the selected one between listing and the transaction', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts('k1'));
    const list = store.listCasesByResident.bind(store);
    let closed = false;
    store.listCasesByResident = async (id) => {
      const out = await list(id);
      if (!closed) {
        closed = true;
        await close(store, 'case-a');
      }
      return out;
    };
    const later = { ...silence, detectedAt: new Date(NOW.getTime() + 60000).toISOString() };
    const { changes } = await persistImpactSignals(store, resident, [later], opts('k2', 'case-b'));
    const created = (await store.getCase('case-b'))!;
    expect(created).toMatchObject({ status: 'open', signalKeys: ['k2'] });
    expect(created.detections).toHaveLength(1);
    expect(changes[0]).toMatchObject({ type: 'created', caseId: 'case-b' });
    const old = (await store.getCase('case-a'))!;
    expect(old.status).toBe('closed');
    expect(old.signalKeys).toEqual(['k1']);
    expect(old.detections).toHaveLength(1);
  });

  it('a replay after the original case closed creates and merges nothing', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts('k1'));
    await close(store, 'case-a');
    const again = await persistImpactSignals(store, resident, [silence], opts('k1', 'case-z'));
    expect(await store.listCasesByResident('res-1')).toHaveLength(1);
    expect((await store.getCase('case-a'))!.detections).toHaveLength(1);
    expect(await store.getCase('case-z')).toBeNull();
    expect(again.changes[0]!.caseId).toBe('case-a');
  });

  it('a replay after the original case closed and another opened merges nothing into the new one', async () => {
    const store = new MemoryStore();
    await persistImpactSignals(store, resident, [silence], opts('k1'));
    await close(store, 'case-a');
    await persistImpactSignals(store, resident, [silence], opts('k2', 'case-b'));
    await persistImpactSignals(store, resident, [silence], opts('k1', 'case-z'));
    expect((await store.getCase('case-b'))!.detections).toHaveLength(1);
    expect(await store.listCasesByResident('res-1')).toHaveLength(2);
  });
});
