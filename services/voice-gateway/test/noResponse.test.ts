import { MemoryStore } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { SilenceEscalationHandler } from '../src/noResponse.js';
import { resident } from './fixtures.js';

describe('immediate I1 no-response flags', () => {
  it('records observed silence, creates normal notifications and is safe to retry', async () => {
    const store = new MemoryStore(), r = resident();
    await store.createResident(r);
    const tasks: { name: string; path: string }[] = [];
    const notifications = { async enqueue(task: { name: string; path: string }) { tasks.push(task); return 'created' as const; } };
    const service = new SilenceEscalationHandler({ store, notifications, appBaseUrl: 'https://app.example', newId: () => 'no-response-case' });
    const input = { resident: r, kind: 'silent_after_greeting' as const, at: '2026-10-13T01:00:00.000Z', claim: { callId: 'call-1', attemptId: 'att-1' } };
    const caseId = await service.flag(input);
    expect(caseId).toMatch(/^silence-[0-9a-f]{64}$/);
    expect(await service.flag(input)).toBe(caseId);
    const cases = await store.listCasesByResident(r.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]).toMatchObject({ rule: 'I1', autoUrgency: 'emergency' });
    expect(cases[0]!.detections[0]).toMatchObject({ noResponse: 'silent_after_greeting', evidence: [] });
    expect(cases[0]!.detections[0]!.summary).toContain('cause is unknown');
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.every((t) => t.path === '/tasks/send')).toBe(true);
    const outbox = await store.listOutboxByCase(caseId);
    expect(new Set(outbox.map((e) => e.id)).size).toBe(outbox.length);
  });
});

describe('one case per attempt, however many flaggers', () => {
  it('two concurrent flaggers with the same claim create one case and one set of entries', async () => {
    const store = new MemoryStore(), r = resident();
    await store.createResident(r);
    const mk = (id: string) => new SilenceEscalationHandler({ store, appBaseUrl: 'https://app.example', newId: () => id });
    const input = { resident: r, kind: 'silent_after_greeting' as const, at: '2026-10-13T01:00:00.000Z', claim: { callId: 'call-1', attemptId: 'att-1' } };
    const [a, b] = await Promise.all([mk('x').flag(input), mk('y').flag(input)]);
    expect(a).toBe(b);
    const cases = await store.listCasesByResident(r.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections).toHaveLength(1);
    const entries = await store.listOutboxByCase(a);
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
  });

  it('a second attempt’s flag still merges into the open case', async () => {
    const store = new MemoryStore(), r = resident();
    await store.createResident(r);
    const h = new SilenceEscalationHandler({ store, appBaseUrl: 'https://app.example', newId: () => 'z' });
    const base = { resident: r, kind: 'silent_after_greeting' as const, at: '2026-10-13T01:00:00.000Z' };
    await h.flag({ ...base, claim: { callId: 'call-1', attemptId: 'att-1' } });
    await h.flag({ ...base, claim: { callId: 'call-1', attemptId: 'att-2' } });
    await h.flag({ ...base, claim: { callId: 'call-1', attemptId: 'att-2' } });
    const cases = await store.listCasesByResident(r.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.detections).toHaveLength(2);
  });
});
