/**
 * SYNTHETIC I1/I2 evaluation: runs synthetic call transcripts through the production worker
 * (`processCallReview` → GeminiCallReviewer + evaluateCall + persistImpactSignals) against an in-memory store.
 *
 *   npm run eval:r12 -w @kopichat/analyzer -- [--seed 2026 --seed 7] [--repeats 2] [--case i1p-stroke] [--fresh] [--concurrency 16] [--ignore-budget]
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import type { EnqueueRequest, TaskQueue } from '@kopichat/cloud';
import { loadBudgetSettings, scanAcuteSymptoms, USD, type Detection } from '@kopichat/core';
import { MemoryStore, type CallRecord, type Resident } from '@kopichat/store';
import { groundAcuteSymptoms } from '../src/analysis.js';
import {
  buildReviewPrompt,
  CallReviewError,
  GeminiCallReviewer,
  renderTranscriptForReview,
  type CallReviewer,
  type ModelReview,
  type ReviewInput,
} from '../src/model.js';
import { processCallReview, type WorkerDeps } from '../src/worker.js';
import { renderReport, summarise, type CaseResult } from './r12-metrics.js';
import { generateI12Scenario, type ScriptedCase } from './r12-scenario.js';
import { BudgetRefused, openEvalSpend, spendBanner, type EvalSpend } from './spend.js';

const { values: args } = parseArgs({
  options: {
    seed: { type: 'string', multiple: true, default: ['2026', '7'] },
    repeats: { type: 'string', default: '2' },
    case: { type: 'string', multiple: true },
    fresh: { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '16' },
    out: { type: 'string' },
    'ignore-budget': { type: 'boolean', default: false },
  },
});

const EVAL_DIR = import.meta.dirname;
const CACHE = join(EVAL_DIR, '.cache');
const REPO = join(EVAL_DIR, '..', '..', '..');
const seeds = args.seed.map(Number);
const repeats = Number(args.repeats);
const outDir = args.out ?? (args.case ? join(CACHE, 'smoke') : join(REPO, 'docs', 'eval'));
const concurrency = Number(args.concurrency);
const project = process.env.GOOGLE_CLOUD_PROJECT?.trim() || 'kopichat-sg';
const model = process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash';
const location = process.env.GEMINI_LOCATION?.trim() || 'global';

const sha = (...parts: string[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

async function cached<T>(file: string, compute: () => Promise<T>): Promise<T> {
  if (!args.fresh) {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as T;
    } catch {
      // Not cached yet.
    }
  }
  const value = await compute();
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify(value));
  return value;
}

let geminiRequests = 0;
let promptTokens = 0;
let outputTokens = 0;

let spend: EvalSpend;
try {
  spend = await openEvalSpend({ project, ignoreBudget: args['ignore-budget'] });
} catch (err) {
  if (!(err instanceof BudgetRefused)) throw err;
  console.error(`eval:i12 refused: ${err.message}`);
  process.exit(1);
}

const ai = new GoogleGenAI({ enterprise: true, project, location });
const metered = {
  models: {
    generateContent: async (req: Parameters<GoogleGenAI['models']['generateContent']>[0]) => {
      const res = await ai.models.generateContent(req);
      const u = res.usageMetadata;
      const used = { in: u?.promptTokenCount ?? 0, out: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) };
      promptTokens += used.in;
      outputTokens += used.out;
      spend.record(used);
      return res;
    },
  },
} as unknown as Pick<GoogleGenAI, 'models'>;
const gemini = new GeminiCallReviewer(metered, model);

class EvalReviewer implements CallReviewer {
  readonly reviews = new Map<string, ModelReview>();
  readonly errors: string[] = [];
  constructor(private readonly repeat: number) {}
  get model() {
    return gemini.model;
  }
  async review(input: ReviewInput): Promise<ModelReview> {
    const transcript = renderTranscriptForReview(input.preferredName, input.transcript);
    const key = sha(model, buildReviewPrompt(input.staffLocale), transcript, `repeat-${this.repeat}`);
    try {
      const review = await cached(join(CACHE, 'gemini', `i12-review-${key}.json`), async () => {
        for (let i = 0; ; i++) {
          try {
            geminiRequests++;
            return await gemini.review(input);
          } catch (err) {
            if (!(err instanceof CallReviewError) || !err.retryable || i + 1 >= 5) throw err;
            await sleep(1000 * 2 ** i + Math.random() * 500);
          }
        }
      });
      this.reviews.set(transcript, review);
      return review;
    } catch (err) {
      this.errors.push((err as Error).message);
      throw err;
    }
  }
}

const noQueue: TaskQueue = { enqueue: async (_req: EnqueueRequest) => 'created' };

function residentFor(c: ScriptedCase): Resident {
  const at = c.calls[0]!.startedAt;
  return {
    id: c.residentId,
    orgId: 'eval',
    name: `${c.name} (synthetic)`,
    preferredName: c.name,
    phone: '',
    channel: 'pstn',
    callTime: '10:00',
    timeZone: 'Asia/Singapore',
    vulnerability: { livesAlone: true, hasCloseSupporter: false, needsCare: false, chronicConditions: [] },
    staff: { name: 'Synthetic staff', phone: '' },
    familyLookup: [],
    serviceStartedAt: '2026-08-01T00:00:00.000Z',
    active: true,
    synthetic: true,
    createdAt: at,
    updatedAt: at,
  };
}

async function runCase(seed: number, repeat: number, c: ScriptedCase): Promise<CaseResult> {
  const store = new MemoryStore();
  const resident = residentFor(c);
  await store.createResident(resident);
  const reviewer = new EvalReviewer(repeat);
  let ids = 0;
  let detections: Detection[] = [];
  for (const sc of c.calls) {
    const endedAt = new Date(Date.parse(sc.startedAt) + sc.durationMs);
    const call: CallRecord = {
      id: sc.id,
      residentId: resident.id,
      source: 'live',
      synthetic: true,
      status: 'completed',
      channel: 'pstn',
      startedAt: sc.startedAt,
      endedAt: endedAt.toISOString(),
      durationSec: Math.round(sc.durationMs / 1000),
      localDate: sc.localDate,
      transcript: sc.transcript,
      analysisPending: true,
      createdAt: sc.startedAt,
    };
    await store.addCalls([call]);
    const now = new Date(endedAt.getTime() + 60_000);
    const deps: WorkerDeps = {
      store,
      reviewer,
      queue: noQueue,
      now: () => now,
      newId: () => `${c.residentId}-${++ids}`,
      config: { leaseSec: 300, settleSec: 0, modelAttempts: 1, staffLocale: 'en', appBaseUrl: 'https://kopichat.invalid', spend: loadBudgetSettings(process.env) },
    };
    const outcome = await processCallReview(deps, { residentId: resident.id, callId: call.id });
    if (outcome.outcome !== 'analyzed') throw new Error(`${call.id}: ${JSON.stringify(outcome)}`);
    detections = (await store.listCasesByResident(resident.id)).flatMap((k) => k.detections).filter((d) => d.detectedAt === now.toISOString());
  }

  const last = c.calls.at(-1)!;
  const stored = await store.listCalls(resident.id);
  const review = reviewer.reviews.get(renderTranscriptForReview(resident.preferredName, last.transcript)) ?? null;
  const i1 = detections.find((d) => d.rule === 'I1');
  const i2 = detections.find((d) => d.rule === 'I2');
  const grounded = review ? groundAcuteSymptoms(review, last.transcript, last.id) : [];
  return {
    seed,
    repeat,
    caseId: c.spec.id,
    variant: c.variant,
    rule: c.spec.rule,
    polarity: c.spec.polarity,
    tag: c.spec.tag,
    expectI1: c.spec.expectI1,
    expectI2: c.spec.expectI2,
    reason: c.spec.reason,
    keyLines: last.keyLines,
    i1: {
      urgency: i1?.urgency ?? null,
      byRules: last.transcript.some((t) => t.speaker === 'resident' && scanAcuteSymptoms(t.text).length > 0),
      byModel: grounded.length > 0,
      ...(grounded[0] ? { symptom: grounded.map((g) => g.symptom).join('; ') } : {}),
      quotes: i1?.evidence.map((e) => e.quote) ?? [],
    },
    i2: {
      urgency: i2?.urgency ?? null,
      poorIntakeDays: i2?.poorIntakeDays ?? null,
      intake: c.calls.map((sc) => {
        const i = stored.find((x) => x.id === sc.id)?.analysis?.intake;
        return { day: sc.day, status: i?.status ?? 'unknown', ...(i?.reportedPoorDays ? { reportedPoorDays: i.reportedPoorDays } : {}) };
      }),
    },
    reviewErrors: reviewer.errors,
  };
}

// ---------------------------------------------------------------- main

const started = Date.now();
console.log(spendBanner(spend));
const scenarios = seeds.map((seed) => generateI12Scenario(seed, args.case ? { cases: args.case } : {}));
const jobs = scenarios.flatMap((s) => Array.from({ length: repeats }, (_, repeat) => s.cases.map((c) => ({ seed: s.seed, repeat, c }))).flat());
const calls = jobs.reduce((a, j) => a + j.c.calls.length, 0);
const caseCount = new Set(scenarios[0]?.cases.map((c) => c.spec.id)).size;
console.log(`SYNTHETIC I1/I2 eval: seeds ${seeds.join(', ')} × ${repeats} repeats, ${caseCount} cases × 2 variants, ${calls} calls, model ${model}`);

let done = 0;
const results = await pool(jobs, concurrency, async (j) => {
  const r = await runCase(j.seed, j.repeat, j.c);
  if (++done % 20 === 0 || done === jobs.length) console.log(`  analysed ${done}/${jobs.length} cases`);
  return r;
});

await spend.flush();
const summary = summarise(results);
const cost = spend.spentMicros > 0 ? spend.spentMicros / USD : null;
const run = {
  synthetic: true,
  seeds,
  repeats,
  generatedAt: new Date().toISOString(),
  model,
  cases: caseCount,
  calls,
  durationSec: (Date.now() - started) / 1000,
  geminiRequests,
  promptTokens,
  outputTokens,
  estimatedCostUsd: cost,
};
const transcripts = scenarios.flatMap((s) =>
  s.cases.map((c) => ({ seed: s.seed, caseId: c.spec.id, variant: c.variant, calls: c.calls.map((sc) => ({ id: sc.id, turns: sc.transcript.map((t) => `${t.speaker}: ${t.text}`) })) })),
);
const oneLineEach = (xs: unknown[]) => `[\n${xs.map((x) => `    ${JSON.stringify(x)}`).join(',\n')}\n  ]`;
await mkdir(outDir, { recursive: true });
await writeFile(
  join(outDir, 'i12-synthetic.json'),
  `{\n  "run": ${JSON.stringify(run)},\n  "summary": ${JSON.stringify(summary, null, 1)},\n  "results": ${oneLineEach(results)},\n  "transcripts": ${oneLineEach(transcripts)}\n}\n`,
);
await writeFile(join(outDir, 'i12-synthetic.md'), renderReport(summary, run));

const p = summary.pooled;
const f = (r: { hits: number; total: number }) => `${r.hits}/${r.total}`;
console.log(
  [
    `I1 sensitivity ${f(p.i1.sensitivity)}, specificity ${f(p.i1.specificity)} (rules ${f(p.i1.rulesOnly.sensitivity)}/${f(p.i1.rulesOnly.specificity)}, Gemini ${f(p.i1.modelOnly.sensitivity)}/${f(p.i1.modelOnly.specificity)})`,
    `I2 sensitivity ${f(p.i2.sensitivity)}, specificity ${f(p.i2.specificity)}, urgency match ${f(p.i2.urgencyMatch)}`,
    `misses ${summary.misses.length}, unstable ${summary.unstable.length}; Gemini requests ${geminiRequests}, tokens ${promptTokens}/${outputTokens}${cost !== null ? ` ≈ $${cost.toFixed(3)}` : ''}; ${Math.round(run.durationSec)} s`,
    spend.describe(),
    `report: ${join(outDir, 'i12-synthetic.md')}`,
  ].join('\n'),
);
