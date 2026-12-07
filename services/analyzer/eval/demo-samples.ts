/**
 * Renders a few SYNTHETIC demo calls as `seed:demo` would, but only to local files, so the way the
 * residents speak can be listened to before re-seeding: a stereo WAV per call, and its transcript
 * with what was synthesised and the pauses measured on the resident's line. Writes nothing to
 * Firestore or Cloud Storage. Cloud TTS is cached under `.cache/tts`. With --listen, Gemini also
 * transcribes the resident's line verbatim (cached), to check what the voice actually said.
 *
 *   npm run demo:samples -w @kopichat/analyzer -- --out <dir> [--seed 2026] [--calls syn-c1:6,syn-c1:32,syn-c2:32] [--listen]
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { GoogleGenAI } from '@google/genai';
import { analyzeStereoVoiceTiming, decodePcmWav, detectActiveSpeechSpans, encodeMonoWav, splitSpeechWords } from '@kopichat/core';
import { GeminiSpeechListener, SPEECH_LISTENING_PROMPT, type ListeningReview } from '../src/voice.js';
import { demoCall, demoPeople, demoProfile } from './demo-call.js';
import { mixCall, trimSilence, type Clip } from './mix.js';
import { generateScenario, hashSeed, KOPICHAT_VOICE, SERVICE_STARTED_AT } from './scenario.js';
import { CloudTts, TTS_SAMPLE_RATE } from './tts.js';

const { values: args } = parseArgs({
  options: {
    seed: { type: 'string', default: '2026' },
    calls: { type: 'string', default: 'syn-c1:6,syn-c1:32,syn-c2:6,syn-c2:32,syn-s1:9' },
    out: { type: 'string' },
    listen: { type: 'boolean', default: false },
  },
});
if (!args.out) throw new Error('Pass --out <directory> for the WAV files');
const out = args.out;
const seed = Number(args.seed);
const project = process.env.GOOGLE_CLOUD_PROJECT?.trim() || 'kopichat-sg';
const CACHE = join(import.meta.dirname, '.cache');
const tts = new CloudTts(join(CACHE, 'tts'), project);
const listener = args.listen
  ? new GeminiSpeechListener(new GoogleGenAI({ enterprise: true, project, location: process.env.GEMINI_LOCATION?.trim() || 'global' }), process.env.GEMINI_MODEL?.trim() || 'gemini-3.8-flash')
  : null;
/** A silence on the resident's line this long inside a turn counts as a pause. */
const PAUSE_MS = 250;

async function listen(wav: Buffer): Promise<ListeningReview> {
  const file = join(CACHE, 'gemini', `listen-${createHash('sha256').update(`${listener!.model}\0${SPEECH_LISTENING_PROMPT}\0`).update(wav).digest('hex')}.json`);
  try {
    return JSON.parse(await readFile(file, 'utf8')) as ListeningReview;
  } catch {
    const heard = await listener!.listen(wav);
    await mkdir(join(CACHE, 'gemini'), { recursive: true });
    await writeFile(file, JSON.stringify(heard));
    return heard;
  }
}

const everyone = [...generateScenario(seed).people, ...demoPeople(seed)];
await mkdir(out, { recursive: true });
for (const spec of args.calls.split(',')) {
  const [personId, dayText] = spec.trim().split(':');
  const person = everyone.find((p) => p.profile.id === personId);
  const scripted = person?.calls.find((c) => c.day === Number(dayText));
  if (!person || !scripted) throw new Error(`No call ${spec}; give <personId>:<day>`);
  const p = person.profile;
  const date = new Date(Date.parse(SERVICE_STARTED_AT) + scripted.day * 86_400_000).toISOString().slice(0, 10);
  const { call } = demoCall(seed, p, scripted.day, SERVICE_STARTED_AT.slice(0, 10), date);
  const clips: Clip[] = [];
  const pauses: number[] = [];
  for (const t of call.turns) {
    const pcm = trimSilence(
      t.speaker === 'agent' ? await tts.synth(KOPICHAT_VOICE, t.spoken, 1) : await tts.synth(p.voice, t.spoken, t.speakingRate ?? p.speakingRate),
      TTS_SAMPLE_RATE,
    );
    if (t.speaker === 'resident') {
      const segs = detectActiveSpeechSpans(pcm, TTS_SAMPLE_RATE, { bridgeMs: 150 });
      pauses.push(...segs.slice(1).map((s, i) => s.startMs - segs[i]!.endMs).filter((ms) => ms >= PAUSE_MS));
    }
    clips.push({ speaker: t.speaker, pcm, gapBeforeMs: t.gapBeforeMs, text: t.text, interrupts: t.interrupts });
  }
  const mixed = mixCall(clips, { sampleRate: TTS_SAMPLE_RATE, noiseSeed: hashSeed(seed, call.id, 'noise') });
  const residentTurns = call.turns.filter((t) => t.speaker === 'resident');
  const words = splitSpeechWords(residentTurns.map((t) => t.text).join(' ')).length;
  const timing = analyzeStereoVoiceTiming(decodePcmWav(mixed.wav));
  const stats = {
    call: call.id,
    durationSec: Math.round(mixed.durationMs / 100) / 10,
    residentWords: words,
    responseLatencyMs: timing.responseLatencyMs,
    pausesPer100Words: Math.round((pauses.length / words) * 1000) / 10,
    meanPauseMs: pauses.length ? Math.round(pauses.reduce((a, b) => a + b, 0) / pauses.length) : 0,
    longestPauseMs: Math.max(0, ...pauses),
    pausesOver1s: pauses.filter((ms) => ms >= 1000).length,
  };
  const name = `${p.name.toLowerCase()}-day${String(call.day).padStart(2, '0')}`;
  const lines = [
    `SYNTHETIC demo call ${call.id} (${p.name}, day ${call.day}, change ${demoProfile(p).change}, strength ${call.strength})`,
    JSON.stringify(stats),
    '',
    ...mixed.transcript.map((t, i) => {
      const turn = call.turns[i]!;
      const at = `[${(t.startMs / 1000).toFixed(1).padStart(5)} s]`;
      return turn.speaker === 'agent' ? `${at} KopiChat: ${t.text}` : `${at} ${p.name}: ${t.text}\n          spoken (rate ${turn.speakingRate ?? p.speakingRate}): ${turn.spoken}`;
    }),
  ];
  if (listener) {
    const heard = await listen(encodeMonoWav(decodePcmWav(mixed.wav).channels[0]!, TTS_SAMPLE_RATE));
    lines.push('', `Gemini heard on the resident's line (${heard.disfluencies.length} disfluencies):`, heard.verbatim);
  }
  await writeFile(join(out, `${name}.wav`), mixed.wav);
  await writeFile(join(out, `${name}.txt`), `${lines.join('\n')}\n`);
  console.log(name, JSON.stringify(stats));
}
console.log(`TTS: ${tts.requests} requests, ${tts.cached} cached`);
