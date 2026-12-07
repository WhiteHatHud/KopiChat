/**
 * SYNTHETIC check: whether the repairs Gemini hears in a demo call end up on the right answer.
 *
 *   npm run eval:f02-repairs -w @kopichat/analyzer -- [--seed 2026] [--people syn-c1,syn-c2,syn-s1] [--offline] [--out <dir>]
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import { decodePcmWav, extractScreenedAnswerClips, splitSpeechWords, type AnswerClip, type HeardRepair } from '@kopichat/core';
import { analyzeCallAudio, GeminiSpeechListener, SPEECH_LISTENING_PROMPT, type ListeningReview, type SpeechListener } from '../src/voice.js';
import { demoCall, demoPeople, demoProfile } from './demo-call.js';
import { asLiveTranscript } from './live-transcript.js';
import { mixCall, trimSilence, type Clip } from './mix.js';
import { generateScenario, hashSeed, KOPICHAT_VOICE, type PersonProfile, type ScriptedCall } from './scenario.js';
import { CloudTts, TTS_SAMPLE_RATE } from './tts.js';

const { values: args } = parseArgs({
  options: {
    seed: { type: 'string', default: '2026' },
    people: { type: 'string', default: 'syn-c1,syn-c2,syn-s1' },
    offline: { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});
const outDir = args.out ?? join(import.meta.dirname, '..', '..', '..', 'docs', 'eval');
const CACHE = join(import.meta.dirname, '.cache');
const project = process.env.GOOGLE_CLOUD_PROJECT?.trim() || 'kopichat-sg';
const model = process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash';
const seed = Number(args.seed);
const tts = new CloudTts(join(CACHE, 'tts'), project);

const sha = (...parts: (string | Buffer)[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
};

class Uncached extends Error {}

class CachedListener implements SpeechListener {
  private inner: SpeechListener | null = null;
  readonly model = model;
  async listen(wav: Buffer): Promise<ListeningReview> {
    const file = join(CACHE, 'gemini', `listen-${sha(model, SPEECH_LISTENING_PROMPT, wav)}.json`);
    try {
      return JSON.parse(await readFile(file, 'utf8')) as ListeningReview;
    } catch {
      if (args.offline) throw new Uncached();
      this.inner ??= new GeminiSpeechListener(new GoogleGenAI({ enterprise: true, project, location: process.env.GEMINI_LOCATION?.trim() || 'global' }), model);
      const heard = await this.inner.listen(wav);
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, JSON.stringify(heard));
      return heard;
    }
  }
}

async function render(call: ScriptedCall, profile: PersonProfile) {
  const clips: Clip[] = [];
  for (const t of call.turns) {
    const pcm = t.speaker === 'agent' ? await tts.synth(KOPICHAT_VOICE, t.spoken, 1) : await tts.synth(profile.voice, t.spoken, t.speakingRate ?? profile.speakingRate);
    clips.push({ speaker: t.speaker, pcm: trimSilence(pcm, TTS_SAMPLE_RATE), gapBeforeMs: t.gapBeforeMs, text: t.text, interrupts: t.interrupts });
  }
  return mixCall(clips, { sampleRate: TTS_SAMPLE_RATE, noiseSeed: hashSeed(seed, call.id, 'noise') });
}

const words = (s: string) => splitSpeechWords(s.replace(/<[^>]+>/g, ' '));
function contains(hay: string[], needle: string[]): boolean {
  if (!needle.length) return false;
  for (let i = 0; i + needle.length <= hay.length; i++) if (needle.every((w, k) => hay[i + k] === w)) return true;
  return false;
}

interface Placed {
  personId: string;
  outsideMs: number;
}
interface AnswerRow {
  personId: string;
  day: number;
  given: number;
  inReply: number;
  inReplyGiven: number;
  fromElsewhere: number;
}

const scenario = generateScenario(seed);
const start = scenario.serviceStartedAt.slice(0, 10);
const wanted = args.people.split(',').map((s) => s.trim());
const people = [...scenario.people, ...demoPeople(seed)].filter((p) => wanted.includes(p.profile.id));
const listener = new CachedListener();
const placed: Placed[] = [];
const answers: AnswerRow[] = [];
let skipped = 0;
let ambiguous = 0;
let unmatched = 0;

for (const { profile, calls } of people) {
  for (const scripted of calls) {
    const { call, asked } = demoCall(seed, profile, scripted.day, start, scripted.startedAt.slice(0, 10));
    const mixed = await render(call, profile);
    const live = asLiveTranscript(mixed.transcript, seed, call.id);
    let heard: HeardRepair[];
    try {
      heard = (await analyzeCallAudio(mixed.wav, live, listener)).repairs ?? [];
    } catch (err) {
      if (!(err instanceof Uncached)) throw err;
      skipped++;
      continue;
    }
    const replies = mixed.transcript.flatMap((t, i) => (t.speaker === 'resident' ? [i] : []));
    const spoken = new Map(replies.map((i) => [i, words(call.turns[i]!.spoken)]));
    const owner = (r: HeardRepair): number | null | undefined => {
      const found = replies.filter((i) => contains(spoken.get(i)!, words(r.quote)));
      if (found.length > 1) return undefined;
      return found[0] ?? null;
    };
    const owners = heard.map(owner);
    for (const [k, r] of heard.entries()) {
      const o = owners[k];
      if (o === undefined) ambiguous++;
      else if (o === null) unmatched++;
      else {
        const t = mixed.transcript[o]!;
        placed.push({ personId: profile.id, outsideMs: Math.max(0, t.startMs - r.startMs, r.startMs - t.endMs) });
      }
    }
    const answered = asked.flatMap((a) => (a.option === null ? [] : [{ itemId: a.itemId, option: a.option, turn: a.turn }]));
    const clips: AnswerClip[] = extractScreenedAnswerClips(decodePcmWav(mixed.wav), live, answered, heard);
    for (const a of answered) {
      const clip = clips.find((c) => c.itemId === a.itemId);
      if (!clip?.repairs) continue;
      const given = new Set(clip.repairs.map((r) => `${r.kind}\0${r.quote}`));
      const mine = heard.filter((_, k) => owners[k] === a.turn);
      answers.push({
        personId: profile.id,
        day: scripted.day,
        given: clip.repairs.length,
        inReply: mine.length,
        inReplyGiven: mine.filter((r) => given.has(`${r.kind}\0${r.quote}`)).length,
        fromElsewhere: heard.filter((r, k) => typeof owners[k] === 'number' && owners[k] !== a.turn && given.has(`${r.kind}\0${r.quote}`)).length,
      });
    }
  }
}

const pct = (n: number, of: number) => (of ? `${((100 * n) / of).toFixed(1)}%` : '–');
const mean = (xs: number[]) => (xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : '–');
const sum = (f: (a: AnswerRow) => number) => answers.reduce((n, a) => n + f(a), 0);
const within = (ms: number) => placed.filter((p) => p.outsideMs <= ms).length;
const report = [
  `# Repairs per answer on synthetic demo calls (seed ${seed})`,
  '',
  `People: ${people.map((p) => p.profile.id).join(', ')}. Calls skipped as not listened to yet: ${skipped}.`,
  `Repairs heard: ${placed.length + ambiguous + unmatched}; quote in exactly one reply: ${placed.length}, in several: ${ambiguous}, in none: ${unmatched}.`,
  '',
  '## Where the model placed each repair, against the reply its quote is in',
  '',
  '| Within | Repairs |',
  '|---|---:|',
  ...[0, 500, 1000, 2000, 5000].map((ms) => `| ${ms} ms of the reply | ${within(ms)} (${pct(within(ms), placed.length)}) |`),
  '',
  'So a repair goes to an answer only when the words around it are also in that answer as transcribed.',
  '',
  '## Repairs given to each answer',
  '',
  `Answers: ${answers.length}. Of the ${sum((a) => a.inReply)} repairs whose quote is only in the answer, the clip got ${pct(sum((a) => a.inReplyGiven), sum((a) => a.inReply))}.`,
  `Repairs a clip got that were said in another reply: ${sum((a) => a.fromElsewhere)} of ${sum((a) => a.given)}.`,
  '',
  '| Person | Mean per answer, first 28 days | Mean per answer, last 5 calls |',
  '|---|---:|---:|',
  ...people.map(({ profile, calls }) => {
    const last = new Set(calls.slice(-5).map((c) => c.day));
    const mine = answers.filter((a) => a.personId === profile.id);
    return `| ${profile.id} (${demoProfile(profile).change}) | ${mean(mine.filter((a) => a.day < 28).map((a) => a.given))} | ${mean(mine.filter((a) => last.has(a.day)).map((a) => a.given))} |`;
  }),
  '',
  'What this does not cover: real phone audio and real transcripts. Synthetic voices restart where the script says, and the live',
  'transcript here is the script without its hesitations, which a real one only approximates.',
  '',
].join('\n');

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'f02-repairs-synthetic.md'), report);
console.log(report);
