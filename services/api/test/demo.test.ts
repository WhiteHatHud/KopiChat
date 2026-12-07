import { MemoryStore } from '@kopichat/store';
import { describe, expect, it } from 'vitest';
import { createApiServer, ORG_HEADER } from '../src/app.js';
import { DEMO_SEED, generateDemoSeedData } from '../src/demo.js';
import { filterMissingDemoDocs, formatDemoDocuments } from '../src/demo-seed.js';

const NOW = new Date('2026-10-15T01:00:00Z'); // 09:00 SGT — some of today's call slots have not happened yet.

describe('fictional Singapore Active Ageing Centres', () => {
  it('builds three independent AAC teams with varied senior schedules, past call histories, and I2/I3/I5 cases', () => {
    const data = generateDemoSeedData(NOW);
    expect(data.organizations).toHaveLength(3);
    expect(data.organizations.every((o) => o.timeZone === 'Asia/Singapore')).toBe(true);
    expect(data.memberships).toHaveLength(12);
    expect(data.residents).toHaveLength(15);
    expect(data.calls).toHaveLength(105);
    for (const org of data.organizations) {
      const team = data.memberships.filter((m) => m.orgId === org.id);
      const seniors = data.residents.filter((r) => r.orgId === org.id);
      expect(team.map((m) => m.role)).toEqual(['owner', 'admin', 'member', 'member']);
      expect(seniors).toHaveLength(5);
      expect(new Set(seniors.map((r) => r.callTime)).size).toBe(5);
      for (const senior of seniors) {
        expect(team.some((m) => m.uid === senior.owner?.uid)).toBe(true);
        expect(senior.staff.uid).toBe(senior.owner?.uid);
        const history = data.calls.filter((c) => c.residentId === senior.id);
        expect(history).toHaveLength(7);
        expect(history.every((c) => Date.parse(c.endedAt!) <= NOW.getTime())).toBe(true);
      }
    }
    expect(data.cases).toHaveLength(9);
    expect(data.cases.every((c) => data.residents.some((r) => r.id === c.residentId && r.orgId === c.orgId))).toBe(true);
    // Includes realistic I5 body pain cases with both connect_doctor and gentle_exercises guidance.
    const painCases = data.cases.filter((c) => c.rule === 'I5');
    expect(painCases).toHaveLength(3);
    expect(painCases.find((c) => c.orgId === 'demo-aac-toapayoh')?.detections[0]).toMatchObject({
      rule: 'I5',
      painArea: 'knee',
      painDays: 3,
      painGuidance: 'connect_doctor',
    });
    expect(painCases.find((c) => c.orgId === 'demo-aac-tampines')?.detections[0]).toMatchObject({
      rule: 'I5',
      painArea: 'back',
      painDays: 1,
      painGuidance: 'gentle_exercises',
    });
    // Healthy and paused seniors have history without fabricated triage cases.
    expect(data.residents.filter((r) => !data.cases.some((c) => c.residentId === r.id))).toHaveLength(6);
    const paths = formatDemoDocuments(data).map((d) => d.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('gives each senior a week of different conversations that match their summaries', () => {
    const data = generateDemoSeedData(NOW);
    for (const senior of data.residents) {
      const history = data.calls.filter((c) => c.residentId === senior.id);
      const said = history.map((c) => c.transcript!.filter((t) => t.speaker === 'resident').map((t) => t.text).join(' '));
      expect(new Set(said).size).toBe(history.length);
      for (const call of history) {
        const [opening] = call.transcript!;
        expect(opening!.text).toMatch(new RegExp(`^Good (morning|afternoon|evening), ${senior.preferredName}\\. `));
        expect(call.durationSec! * 1000).toBeGreaterThanOrEqual(call.transcript!.at(-1)!.endMs);
        expect(call.analysis!.turns).toBe(call.transcript!.length);
        for (const tag of call.wellbeing!.tags) expect(call.transcript![tag.turn]!.speaker).toBe('resident');
      }
    }
    for (const c of data.cases) {
      for (const e of c.detections.flatMap((d) => d.evidence)) {
        const call = data.calls.find((x) => x.residentId === c.residentId && x.id === e.callId)!;
        expect(call.transcript!.find((t) => t.startMs === e.startMs)?.text).toContain(e.quote);
      }
    }
    // Paused seniors stop being called: their last call is days old and says why.
    for (const senior of data.residents.filter((r) => !r.active)) {
      const last = data.calls.find((c) => c.residentId === senior.id && c.id === 'demo-call-1')!;
      expect(NOW.getTime() - Date.parse(last.startedAt!)).toBeGreaterThan(2 * 86_400_000);
      expect(last.transcript!.map((t) => t.text).join(' ')).toContain('while I am away');
    }
  });

  it('keeps hosted demo records away from real people and outbound processing', () => {
    const data = generateDemoSeedData(NOW);
    expect(data.organizations.every((o) => !o.verifiedAt)).toBe(true);
    expect(data.memberships.every((m) => m.email.endsWith('.example.invalid') && !m.phone && !m.sms)).toBe(true);
    expect(data.residents.every((r) => r.synthetic && !r.phone && !r.staff.phone && !r.family && !r.familyLookup.length)).toBe(true);
    expect(data.calls.every((c) => c.synthetic && c.source === 'imported' && !c.analysisPending && !c.audioUri)).toBe(true);
    expect(data.cases.every((c) => c.notifications.length === 0)).toBe(true);
  });

  it('gives an existing presenter access without replacing any original team member', () => {
    const data = generateDemoSeedData(NOW, { uid: 'presenter', email: 'presenter@example.invalid' });
    expect(data.memberships.filter((m) => m.uid === 'presenter').map((m) => m.role)).toEqual(['admin', 'admin', 'admin']);
    expect(data.memberships.filter((m) => m.role === 'owner')).toHaveLength(3);
    const owner = generateDemoSeedData(NOW, { uid: 'demo-toapayoh-1', email: 'wei.ling.tan@toapayoh.example.invalid' });
    expect(owner.memberships.filter((m) => m.uid === 'demo-toapayoh-1')).toHaveLength(3);
    expect(owner.memberships.find((m) => m.uid === 'demo-toapayoh-1' && m.orgId === 'demo-aac-toapayoh')?.role).toBe('owner');
  });

  it('preserves edited demo schedules on repeat seeds and refuses collisions with unrelated records', () => {
    const documents = formatDemoDocuments(generateDemoSeedData(NOW));
    const path = 'residents/demo-toapayoh-senior-1';
    const existing = new Map([[path, { demoSeed: DEMO_SEED, callTime: '16:45' }]]);
    const missing = filterMissingDemoDocs(documents, existing);
    expect(missing).toHaveLength(documents.length - 1);
    expect(missing.some((d) => d.path === path)).toBe(false);
    expect(existing.get(path)?.callTime).toBe('16:45');
    expect(filterMissingDemoDocs(documents, new Map(documents.map((d) => [d.path, d.data])))).toEqual([]);
    expect(() => filterMissingDemoDocs(documents, new Map([[path, { name: 'Existing senior' }]]))).toThrow('Refusing to seed');
  });

  it('keeps AAC data separate and lets assigned staff save only their own seniors’ schedules', async () => {
    const data = generateDemoSeedData(NOW);
    const store = new MemoryStore();
    store.seedAccounts(data);
    for (const r of data.residents) await store.createResident(r);
    const app = createApiServer({
      store,
      now: () => NOW,
      verifier: {
        verify: async (uid) => {
          const member = data.memberships.find((m) => m.uid === uid);
          if (!member) throw new Error('Unknown demo user');
          return { uid, email: member.email, emailVerified: true };
        },
      },
    });
    const headers = { authorization: 'Bearer demo-toapayoh-3', [ORG_HEADER]: 'demo-aac-toapayoh' };
    try {
      const list = await app.inject({ method: 'GET', url: '/api/residents', headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().residents.map((r: { orgId: string }) => r.orgId)).toEqual(Array(5).fill('demo-aac-toapayoh'));
      const url = '/api/residents/demo-toapayoh-senior-3';
      const saved = await app.inject({ method: 'PATCH', url, headers, payload: { callTime: '16:45' } });
      expect(saved.statusCode).toBe(200);
      expect((await store.getResident('demo-toapayoh-senior-3'))?.callTime).toBe('16:45');
      expect((await store.getResident('demo-toapayoh-senior-1'))?.callTime).toBe('08:30');
      const forbidden = await app.inject({ method: 'PATCH', url: '/api/residents/demo-toapayoh-senior-1', headers, payload: { callTime: '16:45' } });
      expect(forbidden.statusCode).toBe(403);
      const otherCentre = await app.inject({ method: 'GET', url: '/api/residents', headers: { ...headers, [ORG_HEADER]: 'demo-aac-tampines' } });
      expect(otherCentre.statusCode).toBe(403);
      const invalid = await app.inject({ method: 'PATCH', url, headers, payload: { callTime: '24:00' } });
      expect(invalid.statusCode).toBe(400);
      expect((await store.getResident('demo-toapayoh-senior-3'))?.callTime).toBe('16:45');
    } finally {
      await app.close();
    }
  });
});
