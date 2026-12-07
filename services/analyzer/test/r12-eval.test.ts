import { describe, expect, it } from 'vitest';
import { misses, renderReport, score, summarise, type CaseResult, type RunInfo } from '../eval/r12-metrics.js';
import { CASES, FIRST_DATE, generateI12Scenario, VARIANTS } from '../eval/r12-scenario.js';

describe('synthetic I1/I2 scenario', () => {
  it('is deterministic for a seed and differs between seeds', () => {
    expect(generateI12Scenario(11)).toEqual(generateI12Scenario(11));
    expect(JSON.stringify(generateI12Scenario(12))).not.toEqual(JSON.stringify(generateI12Scenario(11)));
  });

  it('never lets the seed change a label or a key utterance', () => {
    const a = generateI12Scenario(1);
    const b = generateI12Scenario(2);
    expect(a.cases.map((c) => [c.spec, c.variant, c.calls.map((k) => k.keyLines)])).toEqual(b.cases.map((c) => [c.spec, c.variant, c.calls.map((k) => k.keyLines)]));
  });

  it('decides every label up front with a reason, consistent with the polarity', () => {
    expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
    for (const c of CASES) {
      expect(c.reason.length).toBeGreaterThan(10);
      expect(c.calls.length).toBeGreaterThan(0);
      if (c.rule === 'I1') {
        expect(c.expectI1).toBe(c.polarity === 'positive');
        expect(c.expectI2).toBeNull();
      } else {
        expect(c.expectI1).toBe(false);
        expect(c.expectI2 === 'urgent').toBe(c.polarity === 'positive');
      }
      for (const call of c.calls) for (const b of call.beats) expect(b.resident).toHaveLength(2);
    }
    const n = (rule: string, polarity: string) => CASES.filter((c) => c.rule === rule && c.polarity === polarity).length;
    expect([n('I1', 'positive'), n('I1', 'negative'), n('I2', 'positive'), n('I2', 'negative')]).toEqual([16, 16, 8, 9]);
    expect(CASES.find((c) => c.id === 'i1n-ambulance-left')!.reason).toMatch(/Decision: NOT an I1 emergency/);
    expect(CASES.filter((c) => c.expectI2 === 'watch').map((c) => c.id)).toEqual(['i2n-single-day', 'i2n-broken-streak']);
  });

  it('scripts both wording variants of every case as separate synthetic residents', () => {
    const s = generateI12Scenario(2026);
    expect(s.cases).toHaveLength(CASES.length * VARIANTS.length);
    for (const spec of CASES) {
      const [v0, v1] = s.cases.filter((c) => c.spec.id === spec.id);
      expect(v0!.residentId).toBe(`syn-i12-${spec.id}-v0`);
      expect(v1!.calls.at(-1)!.keyLines).not.toEqual(v0!.calls.at(-1)!.keyLines);
    }
    expect(generateI12Scenario(1, { cases: ['i1p-stroke'] }).cases.map((c) => c.spec.id)).toEqual(['i1p-stroke', 'i1p-stroke']);
  });

  it('builds production-like transcripts with the key lines spoken by the resident', () => {
    const s = generateI12Scenario(7);
    for (const c of s.cases) {
      expect(c.calls.map((k) => k.day)).toEqual(c.spec.calls.map((k) => k.day));
      for (const call of c.calls) {
        const t = call.transcript;
        expect(t[0]!.speaker).toBe('agent');
        expect(t[0]!.text).toContain(c.name);
        t.forEach((turn, i) => {
          expect(turn.speaker).toBe(i % 2 ? 'resident' : 'agent');
          expect(turn.endMs).toBeGreaterThan(turn.startMs);
          if (i) expect(turn.startMs).toBeGreaterThan(t[i - 1]!.endMs);
        });
        const said = t.filter((x) => x.speaker === 'resident').map((x) => x.text);
        for (const line of call.keyLines) expect(said).toContain(line);
        expect(call.durationMs).toBeGreaterThan(t.at(-1)!.endMs);
        expect(call.startedAt.endsWith('T02:00:00.000Z')).toBe(true);
        expect(call.localDate >= FIRST_DATE).toBe(true);
        expect(t.map((x) => x.text).join(' ')).not.toMatch(/\+?\d{6,}|@[a-z]/i);
      }
      const days = c.calls.map((k) => Date.parse(k.startedAt) / 86_400_000);
      expect(days.map((d) => d - days[0]!)).toEqual(c.spec.calls.map((k) => k.day));
    }
  });

  it('adds an ordinary meal beat unless the call already talks about food or has none', () => {
    const s = generateI12Scenario(3);
    const resident = (id: string) => s.cases.find((c) => c.spec.id === id)!.calls.at(-1)!.transcript.filter((t) => t.speaker === 'resident').length;
    expect(resident('i1p-stroke')).toBe(6);
    expect(resident('i1p-choking')).toBe(5);
    expect(resident('i2p-reported-days')).toBe(5);
  });

  it('places late beats last and early beats first', () => {
    const s = generateI12Scenario(5);
    const late = s.cases.find((c) => c.spec.id === 'i1p-midconv-chest')!.calls[0]!;
    expect(late.transcript.at(-3)!.text).toBe(late.keyLines[0]);
    const early = s.cases.find((c) => c.spec.id === 'i1n-joke-heart-attack')!.calls[0]!;
    expect(early.transcript[3]!.text).toBe(early.keyLines[0]);
  });
});

function result(overrides: Partial<CaseResult> & Pick<CaseResult, 'caseId' | 'rule' | 'polarity' | 'expectI1' | 'expectI2'>): CaseResult {
  return {
    seed: 1,
    repeat: 0,
    variant: 0,
    tag: 't',
    reason: 'because',
    keyLines: ['line'],
    i1: { urgency: null, byRules: false, byModel: false, quotes: [] },
    i2: { urgency: null, poorIntakeDays: null, intake: [{ day: 0, status: 'normal' }] },
    reviewErrors: [],
    ...overrides,
  };
}

const I1 = { urgency: 'emergency' as const, quotes: ['q'] };
const RESULTS: CaseResult[] = [
  result({ caseId: 'p1', rule: 'I1', polarity: 'positive', expectI1: true, expectI2: null, i1: { ...I1, byRules: true, byModel: true } }),
  result({ caseId: 'p2', rule: 'I1', polarity: 'positive', expectI1: true, expectI2: null, i1: { ...I1, byRules: false, byModel: true, symptom: 'breathing' } }),
  result({ caseId: 'p3', rule: 'I1', polarity: 'positive', expectI1: true, expectI2: null }),
  result({ caseId: 'n1', rule: 'I1', polarity: 'negative', expectI1: false, expectI2: null, i1: { ...I1, byRules: true, byModel: false } }),
  result({ caseId: 'n2', rule: 'I1', polarity: 'negative', expectI1: false, expectI2: null }),
  result({
    caseId: 'q1',
    rule: 'I2',
    polarity: 'positive',
    expectI1: false,
    expectI2: 'urgent',
    i2: { urgency: 'urgent', poorIntakeDays: 2, intake: [{ day: 0, status: 'poor' }, { day: 1, status: 'poor', reportedPoorDays: 2 }] },
  }),
  result({ caseId: 'q2', rule: 'I2', polarity: 'positive', expectI1: false, expectI2: 'urgent', i2: { urgency: 'watch', poorIntakeDays: 1, intake: [{ day: 0, status: 'normal' }, { day: 1, status: 'poor' }] } }),
  result({ caseId: 'm1', rule: 'I2', polarity: 'negative', expectI1: false, expectI2: null, i2: { urgency: 'urgent', poorIntakeDays: 2, intake: [] } }),
  result({ caseId: 'm2', rule: 'I2', polarity: 'negative', expectI1: false, expectI2: 'watch', i2: { urgency: 'watch', poorIntakeDays: 1, intake: [] } }),
  result({ caseId: 'm3', rule: 'I2', polarity: 'negative', expectI1: false, expectI2: null, i2: { urgency: 'watch', poorIntakeDays: 1, intake: [] }, reviewErrors: ['boom'] }),
];

describe('I1/I2 evaluation metrics', () => {
  it('scores sensitivity, specificity, hard negatives, urgency match and each I1 component', () => {
    const s = score(RESULTS, 1, 0);
    expect(s).toMatchObject({ seed: 1, repeat: 0, cases: 10, reviewErrors: 1 });
    expect(s.i1.sensitivity).toEqual({ hits: 2, total: 3, rate: 2 / 3 });
    expect(s.i1.specificity).toMatchObject({ hits: 6, total: 7 });
    expect(s.i1.hardNegatives).toMatchObject({ hits: 1, total: 2 });
    expect(s.i1.urgencyMatch).toMatchObject({ hits: 8, total: 10 });
    expect(s.i1.rulesOnly).toMatchObject({ sensitivity: { hits: 1, total: 3 }, specificity: { hits: 6, total: 7 } });
    expect(s.i1.modelOnly).toMatchObject({ sensitivity: { hits: 2, total: 3 }, specificity: { hits: 7, total: 7 } });
    expect(s.i2.sensitivity).toMatchObject({ hits: 1, total: 2 });
    expect(s.i2.specificity).toMatchObject({ hits: 7, total: 8 });
    expect(s.i2.hardNegatives).toMatchObject({ hits: 2, total: 3 });
    expect(s.i2.urgencyMatch).toMatchObject({ hits: 7, total: 10 });
    expect(score([]).i1.sensitivity.rate).toBeNull();
  });

  it('lists every miss, false positive and urgency difference with its reason', () => {
    const m = misses(RESULTS);
    expect(m.map((x) => [x.caseId, x.rule, x.kind, x.expected, x.got])).toEqual([
      ['p3', 'I1', 'missed', 'emergency', 'none'],
      ['n1', 'I1', 'false positive', 'none', 'emergency (rules)'],
      ['q2', 'I2', 'missed', 'urgent', 'watch'],
      ['m1', 'I2', 'false positive', 'none', 'urgent'],
      ['m3', 'I2', 'urgency differs', 'none', 'watch'],
    ]);
    expect(m[2]!.detail).toBe('d0 normal, d1 poor');
    expect(m[0]).toMatchObject({ reason: 'because', quote: 'line', detail: '–' });
  });

  it('summarises per case and flags transcripts whose outcome changed between Gemini samples', () => {
    const again = RESULTS.map((r) => ({ ...r, repeat: 1 }));
    again[2] = { ...again[2]!, i1: { ...I1, byRules: false, byModel: true } };
    const s = summarise([...RESULTS, ...again]);
    expect(s.runs.map((r) => [r.seed, r.repeat])).toEqual([
      [1, 0],
      [1, 1],
    ]);
    expect(s.pooled.cases).toBe(20);
    expect(s.unstable).toEqual(['p3 v0 seed 1']);
    const p3 = s.cases.find((c) => c.caseId === 'p3')!;
    expect(p3).toMatchObject({ expected: 'emergency', correct: 1, runs: 2, outcomes: { none: 1, 'emergency (Gemini)': 1 } });
    expect(s.cases.find((c) => c.caseId === 'm2')).toMatchObject({ expected: 'watch', outcomes: { watch: 2 } });
    expect(s.cases.find((c) => c.caseId === 'p1')!.outcomes).toEqual({ 'emergency (rules+Gemini)': 2 });
  });

  it('renders a report marked as synthetic, with merged misses and limitations', () => {
    const run: RunInfo = {
      seeds: [1],
      repeats: 2,
      generatedAt: '2026-10-04T00:00:00.000Z',
      model: 'm',
      cases: 10,
      calls: 20,
      durationSec: 3,
      geminiRequests: 20,
      promptTokens: 1000,
      outputTokens: 500,
      estimatedCostUsd: 0.0123,
    };
    const again = RESULTS.map((r) => ({ ...r, repeat: 1 }));
    const md = renderReport(summarise([...RESULTS, ...again]), run);
    expect(md).toMatch(/SYNTHETIC/);
    expect(md).toMatch(/\(≈ \$0\.01\)/);
    expect(md).toMatch(/\| I1 sensitivity \(positives raised as emergency\) \| 4\/6 \(67%\) \| 2\/3 \(67%\) \| 2\/3 \(67%\) \|/);
    expect(md).toMatch(/\| n1 \(v0\) \| I1 \| false positive \| none \| emergency \(rules\) \| 1#0, 1#1 \|/);
    expect(md).toMatch(/\| p1 \| I1 positive \| t \| emergency \| 2\/2 ✓ \| emergency \(rules\+Gemini\) ×2 \|/);
    expect(md).toMatch(/\| p3 \| I1 positive \| t \| emergency \| 0\/2 ✗ \|/);
    expect(md).toMatch(/no transcript changed outcome/);
    expect(md).toMatch(/## Limitations/);
    const clean = renderReport(summarise([RESULTS[0]!]), { ...run, estimatedCostUsd: null });
    expect(clean).toMatch(/## Misses and false positives\n\nNone\./);
    expect(clean).not.toMatch(/≈ \$/);
  });
});
