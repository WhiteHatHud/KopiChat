/**
 * SYNTHETIC F02 evaluation: how often `extractScreenedAnswerClips` finds each set-question answer in the recording.
 *
 *   npm run eval:f02 -w @kopichat/analyzer -- [--seed 2026] [--out <dir>]
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { decodePcmWav, extractScreenedAnswerClips, pickDailyCheckItems } from '@kopichat/core';
import { asLiveTranscript, type TranscriptTiming } from './live-transcript.js';
import { mixCall, trimSilence, type Clip } from './mix.js';
import { generateScenario, hashSeed, KOPICHAT_VOICE, SERVICE_STARTED_AT, type PersonProfile, type ScriptedCall } from './scenario.js';
import { checkAnswers, withSetQuestions, type AnswerCheck, type AnswerOutcome } from './set-questions.js';
import { CloudTts, TTS_SAMPLE_RATE } from './tts.js';

const { values: args } = parseArgs({ options: { seed: { type: 'string', default: '2026' }, out: { type: 'string' } } });
const EVAL_DIR = import.meta.dirname;
const outDir = args.out ?? join(EVAL_DIR, '..', '..', '..', 'docs', 'eval');
const seed = Number(args.seed);
const project = process.env.GOOGLE_CLOUD_PROJECT?.trim() || 'kopichat-sg';
const tts = new CloudTts(join(EVAL_DIR, '.cache', 'tts'), project);

const TIMINGS: { name: string; timing: TranscriptTiming }[] = [
  { name: 'Exact', timing: 'exact' },
  { name: 'As live', timing: 'live' },
  { name: 'Stressed', timing: 'stressed' },
];

async function render(call: ScriptedCall, p: PersonProfile) {
  const clips: Clip[] = [];
  for (const t of call.turns) {
    const pcm = t.speaker === 'agent' ? await tts.synth(KOPICHAT_VOICE, t.spoken, 1) : await tts.synth(p.voice, t.spoken, p.speakingRate);
    clips.push({ speaker: t.speaker, pcm: trimSilence(pcm, TTS_SAMPLE_RATE), gapBeforeMs: t.gapBeforeMs, text: t.text, interrupts: t.interrupts });
  }
  return mixCall(clips, { sampleRate: TTS_SAMPLE_RATE, noiseSeed: hashSeed(seed, call.id, 'noise') });
}

interface Row {
  lag: string;
  personId: string;
  callId: string;
  check: AnswerCheck;
}

const start = SERVICE_STARTED_AT.slice(0, 10);
const rows: Row[] = [];
const people = generateScenario(seed).people;
await Promise.all(
  people.map(async ({ profile, calls }) => {
    for (const scripted of calls) {
      const date = new Date(Date.parse(scripted.startedAt)).toISOString().slice(0, 10);
      const { call, asked } = withSetQuestions(seed, scripted, profile, pickDailyCheckItems(start, date));
      const mixed = await render(call, profile);
      const audio = decodePcmWav(mixed.wav);
      const answered = asked.flatMap((a) => (a.option === null ? [] : [{ itemId: a.itemId, option: a.option, turn: a.turn }]));
      for (const lag of TIMINGS) {
        const clips = extractScreenedAnswerClips(audio, asLiveTranscript(mixed.transcript, seed, call.id, lag.timing), answered);
        const checks = checkAnswers(asked.filter((a) => a.option !== null), mixed.transcript, answered.map((a) => ({ date, ...a })), clips);
        rows.push(...checks.map((check) => ({ lag: lag.name, personId: profile.id, callId: call.id, check })));
      }
    }
  }),
);

const OUTCOMES: AnswerOutcome[] = ['clip on the answer', 'clip elsewhere', 'no clip'];
const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(1)}%` : '–');
function table(groups: [string, Row[]][]): string[] {
  const lines = ['| | Answers | Clip on the answer | Clip on another reply | No clip |', '|---|---:|---:|---:|---:|'];
  for (const [name, rs] of groups) {
    const n = (o: AnswerOutcome) => rs.filter((r) => r.check.outcome === o).length;
    lines.push(`| ${name} | ${rs.length} | ${OUTCOMES.map((o) => `${n(o)} (${pct(n(o), rs.length)})`).join(' | ')} |`);
  }
  return lines;
}

const live = rows.filter((r) => r.lag === TIMINGS[1]!.name);
const wrong = rows.filter((r) => r.check.outcome === 'clip elsewhere');
const report = [
  '# Answer clips on synthetic calls',
  '',
  `SYNTHETIC: ${people.length} made-up people, ${people[0]!.calls.length} calls each (seed ${seed}), synthesised with Cloud TTS. Each call asks that day's two set`,
  'questions. Replies vary as `eval/set-questions.ts` describes: plain, around the answer, hedged, after an aside, after asking KopiChat to repeat',
  'the question, and, for yes-or-no questions, sometimes barging in over its end. Replies that settle nothing are left out here.',
  '',
  'The answers come from the script, not from Gemini: this measures only whether `extractScreenedAnswerClips` finds each answer in the recording.',
  '',
  '## By transcript timing',
  '',
  ...table(TIMINGS.map((l) => [l.name, rows.filter((r) => r.lag === l.name)])),
  '',
  `## By reply, with turn times as live`,
  '',
  ...table([
    ['Barged in over the question', live.filter((r) => r.check.asked.bargedIn)],
    ...(['plain', 'around', 'hedged', 'aside', 'pardon'] as const).map((k): [string, Row[]] => [k, live.filter((r) => r.check.asked.kind === k && !r.check.asked.bargedIn)]),
  ]),
  '',
  '## Clips on another reply',
  '',
  ...(wrong.length
    ? wrong.map((r) => `- ${r.lag}: ${r.callId} ${r.check.asked.itemId} (${r.check.asked.kind}${r.check.asked.bargedIn ? ', barged in' : ''}), ${((r.check.offByMs ?? 0) / 1000).toFixed(1)} s from the reply`)
    : ['None.']),
  '',
  'What this does not cover: real phone audio (codec, echo, the resident\'s voice on KopiChat\'s channel), transcription errors, and people who',
  'talk over KopiChat more than once in a turn. Synthetic voices also answer more cleanly than people do.',
  '',
].join('\n');

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'f02-synthetic.md'), report);
await writeFile(join(outDir, 'f02-synthetic.json'), `${JSON.stringify({ seed, timings: TIMINGS, rows }, null, 2)}\n`);
console.log(report);
