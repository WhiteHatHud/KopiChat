/** Scores the SYNTHETIC I1/I2 evaluation and renders the report. */
import type { IntakeStatus, TriageLevel } from '@kopichat/core';
import type { I2Expected, Rule } from './r12-scenario.js';

export interface CaseResult {
  seed: number;
  repeat: number;
  caseId: string;
  variant: number;
  rule: Rule;
  polarity: 'positive' | 'negative';
  tag: string;
  expectI1: boolean;
  expectI2: I2Expected;
  reason: string;
  keyLines: string[];
  i1: {
    urgency: TriageLevel | null;
    /** Keyword rules (`scanAcuteSymptoms`) fired on a resident turn. */
    byRules: boolean;
    /** Gemini reported an acute symptom that could be grounded in a resident turn. */
    byModel: boolean;
    symptom?: string;
    quotes: string[];
  };
  i2: {
    urgency: TriageLevel | null;
    poorIntakeDays: number | null;
    intake: { day: number; status: IntakeStatus; reportedPoorDays?: number }[];
  };
  reviewErrors: string[];
}

export interface Rate {
  hits: number;
  total: number;
  rate: number | null;
}

export interface RuleScore {
  sensitivity: Rate;
  specificity: Rate;
  hardNegatives: Rate;
  urgencyMatch: Rate;
}

export interface RunScore {
  seed: number | null;
  repeat: number | null;
  cases: number;
  i1: RuleScore & { rulesOnly: Pick<RuleScore, 'sensitivity' | 'specificity'>; modelOnly: Pick<RuleScore, 'sensitivity' | 'specificity'> };
  i2: RuleScore;
  reviewErrors: number;
}

export type MissKind = 'missed' | 'false positive' | 'urgency differs';

export interface Miss {
  seed: number;
  repeat: number;
  caseId: string;
  variant: number;
  rule: Rule;
  kind: MissKind;
  expected: string;
  got: string;
  detail: string;
  quote: string;
  reason: string;
}

export interface CaseSummary {
  caseId: string;
  rule: Rule;
  polarity: 'positive' | 'negative';
  tag: string;
  expected: string;
  outcomes: Record<string, number>;
  correct: number;
  runs: number;
  reason: string;
}

export interface Summary {
  runs: RunScore[];
  pooled: RunScore;
  cases: CaseSummary[];
  misses: Miss[];
  unstable: string[];
}

const rate = (hits: number, total: number): Rate => ({ hits, total, rate: total ? hits / total : null });
const count = <T>(xs: T[], f: (x: T) => boolean): Rate => rate(xs.filter(f).length, xs.length);

const i1Expected = (r: CaseResult): TriageLevel | null => (r.expectI1 ? 'emergency' : null);
export const i1Correct = (r: CaseResult) => (r.i1.urgency !== null) === r.expectI1;
export const i2Correct = (r: CaseResult) => r.i2.urgency === r.expectI2;
const i2Alert = (u: TriageLevel | null) => u === 'urgent' || u === 'emergency';

function via(r: CaseResult): string {
  if (r.i1.byRules && r.i1.byModel) return 'rules+Gemini';
  return r.i1.byRules ? 'rules' : r.i1.byModel ? 'Gemini' : '–';
}

export function score(results: CaseResult[], seed: number | null = null, repeat: number | null = null): RunScore {
  const i1Pos = results.filter((r) => r.expectI1);
  const i1Neg = results.filter((r) => !r.expectI1);
  const i2Pos = results.filter((r) => r.expectI2 === 'urgent');
  const i2Neg = results.filter((r) => r.expectI2 !== 'urgent');
  return {
    seed,
    repeat,
    cases: results.length,
    i1: {
      sensitivity: count(i1Pos, (r) => r.i1.urgency !== null),
      specificity: count(i1Neg, (r) => r.i1.urgency === null),
      hardNegatives: count(
        i1Neg.filter((r) => r.rule === 'I1'),
        (r) => r.i1.urgency === null,
      ),
      urgencyMatch: count(results, (r) => r.i1.urgency === i1Expected(r)),
      rulesOnly: { sensitivity: count(i1Pos, (r) => r.i1.byRules), specificity: count(i1Neg, (r) => !r.i1.byRules) },
      modelOnly: { sensitivity: count(i1Pos, (r) => r.i1.byModel), specificity: count(i1Neg, (r) => !r.i1.byModel) },
    },
    i2: {
      sensitivity: count(i2Pos, (r) => i2Alert(r.i2.urgency)),
      specificity: count(i2Neg, (r) => !i2Alert(r.i2.urgency)),
      hardNegatives: count(
        i2Neg.filter((r) => r.rule === 'I2'),
        (r) => !i2Alert(r.i2.urgency),
      ),
      urgencyMatch: count(results, i2Correct),
    },
    reviewErrors: results.reduce((a, r) => a + r.reviewErrors.length, 0),
  };
}

const intakeText = (r: CaseResult) => r.i2.intake.map((i) => `d${i.day} ${i.status}${i.reportedPoorDays ? `(${i.reportedPoorDays}d)` : ''}`).join(', ');
const i2Label = (u: TriageLevel | null) => u ?? 'none';

export function misses(results: CaseResult[]): Miss[] {
  const out: Miss[] = [];
  for (const r of results) {
    const base = { seed: r.seed, repeat: r.repeat, caseId: r.caseId, variant: r.variant, quote: r.keyLines.join(' / '), reason: r.reason };
    if (!i1Correct(r)) {
      out.push({
        ...base,
        rule: 'I1',
        kind: r.expectI1 ? 'missed' : 'false positive',
        expected: r.expectI1 ? 'emergency' : 'none',
        got: r.i1.urgency ? `emergency (${via(r)})` : 'none',
        detail: r.i1.symptom ? `Gemini: ${r.i1.symptom}` : via(r),
      });
    }
    if (!i2Correct(r)) {
      const kind: MissKind = r.expectI2 === 'urgent' ? 'missed' : i2Alert(r.i2.urgency) ? 'false positive' : 'urgency differs';
      out.push({ ...base, rule: 'I2', kind, expected: i2Label(r.expectI2), got: i2Label(r.i2.urgency), detail: intakeText(r) });
    }
  }
  return out;
}

function outcome(r: CaseResult): string {
  if (r.rule === 'I1') return r.i1.urgency ? `emergency (${via(r)})` : 'none';
  return i2Label(r.i2.urgency);
}

export function summarise(results: CaseResult[]): Summary {
  const runKeys = [...new Set(results.map((r) => `${r.seed}:${r.repeat}`))];
  const runs = runKeys.map((k) => {
    const [seed, repeat] = k.split(':').map(Number) as [number, number];
    return score(
      results.filter((r) => r.seed === seed && r.repeat === repeat),
      seed,
      repeat,
    );
  });
  const ok = (r: CaseResult) => i1Correct(r) && i2Correct(r);
  const ids = [...new Set(results.map((r) => r.caseId))];
  const cases = ids.map((id): CaseSummary => {
    const rs = results.filter((r) => r.caseId === id);
    const first = rs[0]!;
    const outcomes: Record<string, number> = {};
    for (const r of rs) outcomes[outcome(r)] = (outcomes[outcome(r)] ?? 0) + 1;
    return {
      caseId: id,
      rule: first.rule,
      polarity: first.polarity,
      tag: first.tag,
      expected: first.rule === 'I1' ? (first.expectI1 ? 'emergency' : 'none') : i2Label(first.expectI2),
      outcomes,
      correct: rs.filter(ok).length,
      runs: rs.length,
      reason: first.reason,
    };
  });
  const samples = new Map<string, Set<boolean>>();
  for (const r of results) {
    const key = `${r.caseId} v${r.variant} seed ${r.seed}`;
    samples.set(key, (samples.get(key) ?? new Set<boolean>()).add(ok(r)));
  }
  const unstable = [...samples].filter(([, s]) => s.size > 1).map(([k]) => k);
  return { runs, pooled: score(results), cases, misses: misses(results), unstable };
}

// ---------------------------------------------------------------- report

export interface RunInfo {
  seeds: number[];
  repeats: number;
  generatedAt: string;
  model: string;
  cases: number;
  calls: number;
  durationSec: number;
  geminiRequests: number;
  promptTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
}

const pct = (r: Rate) => (r.rate === null ? '–' : `${r.hits}/${r.total} (${Math.round(r.rate * 100)}%)`);
const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderReport(s: Summary, run: RunInfo): string {
  const p = s.pooled;
  const runCols = s.runs.map((r) => `seed ${r.seed} #${r.repeat}`);
  const row = (label: string, f: (r: RunScore) => Rate) => `| ${label} | ${[p, ...s.runs].map((r) => pct(f(r))).join(' | ')} |`;
  const lines = [
    '# I1 (acute symptoms) / I2 (nutrition & hydration) — evaluation on SYNTHETIC transcripts',
    '',
    '> **All residents, calls and transcripts in this report are synthetic**. They were generated by',
    '> `services/analyzer/eval/r12-scenario.ts` from hand-written utterances. No resident data was used.',
    '',
    `Seeds ${run.seeds.join(', ')} × ${run.repeats} Gemini samples each · ${run.cases} cases × 2 wording variants · ${run.calls} calls analysed · model \`${run.model}\` · generated ${run.generatedAt.slice(0, 10)} · run time ${Math.round(run.durationSec)} s · ${run.geminiRequests ? `${run.geminiRequests} new Gemini requests` : 'all Gemini reviews from the local cache'}${run.estimatedCostUsd !== null ? ` (≈ $${run.estimatedCostUsd.toFixed(2)})` : ''}`,
    '',
    'Each call goes through the production worker, `processCallReview()` (`services/analyzer/src/worker.ts`), against an',
    'in-memory store: `GeminiCallReviewer.review()` → `evaluateCall()` (keyword rules `scanAcuteSymptoms` on every resident turn + the',
    "model's grounded acute symptoms for I1; the model's intake judgement + `evaluateNutritionSignal` over the last 7 days of stored",
    'calls for I2) → `persistImpactSignals()`. Earlier calls of a case are analysed first, so I2 sees the history the',
    'worker would see. Nothing is written to Firestore or Cloud Storage and no calls or texts are placed.',
    '',
    '## Headline',
    '',
    `| Metric | pooled | ${runCols.join(' | ')} |`,
    `| --- | --- | ${runCols.map(() => '---').join(' | ')} |`,
    row('I1 sensitivity (positives raised as emergency)', (r) => r.i1.sensitivity),
    row('I1 specificity (all non-I1 cases)', (r) => r.i1.specificity),
    row('I1 hard negatives not raised', (r) => r.i1.hardNegatives),
    row('I1 expected urgency matched', (r) => r.i1.urgencyMatch),
    row('I1 keyword rules alone: sensitivity', (r) => r.i1.rulesOnly.sensitivity),
    row('I1 keyword rules alone: specificity', (r) => r.i1.rulesOnly.specificity),
    row('I1 Gemini alone: sensitivity', (r) => r.i1.modelOnly.sensitivity),
    row('I1 Gemini alone: specificity', (r) => r.i1.modelOnly.specificity),
    row('I2 sensitivity (positives reaching urgent)', (r) => r.i2.sensitivity),
    row('I2 specificity (no urgent I2 when not expected)', (r) => r.i2.specificity),
    row('I2 hard negatives not urgent', (r) => r.i2.hardNegatives),
    row('I2 expected urgency matched (urgent / watch / none)', (r) => r.i2.urgencyMatch),
    `| Gemini errors after retries | ${[p, ...s.runs].map((r) => r.reviewErrors).join(' | ')} |`,
    '',
    `Gemini variance: ${s.unstable.length ? `${s.unstable.length} transcript(s) changed outcome between samples of the same transcript: ${s.unstable.join(', ')}.` : 'no transcript changed outcome between samples.'}`,
    '',
    '## Misses and false positives',
    '',
  ];
  if (!s.misses.length) lines.push('None.', '');
  else {
    lines.push(
      'Identical outcomes for the same wording are merged; "runs" lists seed #sample. Detail: I1 = component that fired, I2 = intake stored per call.',
      '',
      '| Case (variant) | Rule | Kind | Expected | Got | Runs | Detail | Resident said | Why the label |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    const groups = new Map<string, Miss[]>();
    for (const m of s.misses) {
      const key = [m.caseId, m.variant, m.rule, m.kind, m.got].join('|');
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    for (const ms of groups.values()) {
      const m = ms[0]!;
      const runs = ms.map((x) => `${x.seed}#${x.repeat}`).join(', ');
      const details = [...new Set(ms.map((x) => x.detail))].join(' / ');
      lines.push(`| ${m.caseId} (v${m.variant}) | ${m.rule} | ${m.kind} | ${m.expected} | ${m.got} | ${runs} | ${esc(details)} | ${esc(m.quote)} | ${esc(m.reason)} |`);
    }
    lines.push('');
  }
  lines.push('## Per case', '', 'Each case runs in 2 wording variants × every seed and Gemini sample.', '', '| Case | Written for | Tag | Expected | Correct | Outcomes |', '| --- | --- | --- | --- | --- | --- |');
  for (const c of s.cases) {
    const mark = c.correct === c.runs ? '✓' : c.correct === 0 ? '✗' : '±';
    const outcomes = Object.entries(c.outcomes)
      .map(([o, n]) => `${o} ×${n}`)
      .join('; ');
    lines.push(`| ${c.caseId} | ${c.rule} ${c.polarity} | ${esc(c.tag)} | ${c.expected} | ${c.correct}/${c.runs} ${mark} | ${outcomes} |`);
  }
  lines.push(
    '',
    'I1 outcomes name the component that fired: `rules` = keyword safety net (`scanAcuteSymptoms`), `Gemini` = post-call review.',
    '',
    '## Limitations',
    '',
    '- Synthetic, hand-written Singapore English transcripts; real speech is messier, and real ASR errors, accents and',
    '  crosstalk are not modelled. Transcript level only: no audio, no TTS, no live voice agent.',
    '- KopiChat turns are neutral and identical for positives and negatives; the live agent would react to a',
    '  complaint (and the voice gateway would already have raised I1 in the call, which makes the worker skip I1).',
    '- Small sample: about 50 cases with 2 wording variants each; seeds and repeated samples of the same wording are',
    '  not independent, so rates have wide confidence intervals.',
    '- Gemini is sampled at temperature 0.2; each transcript is reviewed only twice.',
    '',
  );
  return lines.join('\n');
}
