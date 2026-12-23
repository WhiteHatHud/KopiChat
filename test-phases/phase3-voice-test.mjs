#!/usr/bin/env node
/**
 * Phase 3: Live Two-Way AI Voice Conversation (Local Voice Gateway + Twilio Media Streams)
 *
 * Runs KopiChat's real Voice Gateway (`createGatewayServer` + `VoiceCallSession` + KopiChat's
 * senior check-in prompt, audio resampler, barge-in, silence prompts, and tool calls) locally
 * on a single port behind your Cloudflare Quick Tunnel (`https://` + `wss://`).
 *
 * Compatible with Twilio Trial accounts (uses `Url` -> `POST /twiml` -> `<Connect><Stream>`).
 * Stores transcripts (.json) and stereo audio (.wav) locally in `test-phases/recordings/`.
 *
 * Usage:
 *   # 1. Add GEMINI_API_KEY=AIza... to test-phases/.env.local
 *   # 2. Start Phase 3 server (default http://127.0.0.1:8787)
 *   node test-phases/phase3-voice-test.mjs
 *
 *   # 3. Expose via Cloudflare Quick Tunnel (supports both https:// and wss://)
 *   cloudflared tunnel --url http://127.0.0.1:8787
 *
 *   # 4. Open http://127.0.0.1:8787 in your browser
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FunctionResponseScheduling, GoogleGenAI, Modality } from '@google/genai';
import { dialPhase3 } from './lib/dial.mjs';
import { DestinationGuardError } from './lib/destinationGuard.mjs';
import { phase3DialArgs } from './lib/dialArgs.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const envFile = resolve(__dirname, '.env.local');
const recordingsDir = resolve(__dirname, 'recordings');

const requiredDist = [
  'packages/core/dist/index.js',
  'packages/store/dist/index.js',
  'services/telephony/dist/twilio.js',
  'services/voice-gateway/dist/app.js',
  'services/voice-gateway/dist/audio.js',
  'services/voice-gateway/dist/live.js',
  'services/voice-gateway/dist/emergency.js',
];

for (const rel of requiredDist) {
  if (!existsSync(resolve(repoRoot, rel))) {
    console.error(`Missing built artifact: ${rel}`);
    console.error('Run `npm ci && npm run build` from the repo root first.');
    process.exit(1);
  }
}

const [{ PDPA_PRIVACY_NOTICE }, { MemoryStore }, telephonyMod, gatewayAppMod, audioMod, liveMod, emergencyMod] =
  await Promise.all([
    import(pathToFileURL(resolve(repoRoot, 'packages/core/dist/index.js')).href),
    import(pathToFileURL(resolve(repoRoot, 'packages/store/dist/index.js')).href),
    import(pathToFileURL(resolve(repoRoot, 'services/telephony/dist/twilio.js')).href),
    import(pathToFileURL(resolve(repoRoot, 'services/voice-gateway/dist/app.js')).href),
    import(pathToFileURL(resolve(repoRoot, 'services/voice-gateway/dist/audio.js')).href),
    import(pathToFileURL(resolve(repoRoot, 'services/voice-gateway/dist/live.js')).href),
    import(pathToFileURL(resolve(repoRoot, 'services/voice-gateway/dist/emergency.js')).href),
  ]);

const { escapeTwimlText, renderMediaStreamTwiml, verifyTwilioWebhook } = telephonyMod;
const { createGatewayServer } = gatewayAppMod;
const { int16PcmToBytes } = audioMod;
const { LIVE_AGENT_TOOLS, routeLiveServerMessage, VertexLiveClient } = liveMod;
const { ActiveEmergencyTracker } = emergencyMod;

mkdirSync(recordingsDir, { recursive: true });

const E164 = /^\+[1-9]\d{7,14}$/;
const HOST = '127.0.0.1';

function readEnvMap() {
  const merged = { ...process.env };
  if (existsSync(envFile)) {
    const raw = readFileSync(envFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      merged[key] = val;
    }
  }
  return merged;
}

const initialEnv = readEnvMap();
const PORT = Number(initialEnv.PHASE3_PORT || initialEnv.PHASE2_PORT || 8787);

function maskPhone(phone) {
  if (!phone) return '(not set)';
  return phone.length > 6 ? `${phone.slice(0, 4)}****${phone.slice(-2)}` : '****';
}

function loadConfig() {
  const env = readEnvMap();
  const clean = (name) => {
    const v = env[name]?.trim();
    if (!v || v.includes('xxxx') || v.includes('your_')) return '';
    return v;
  };
  const geminiApiKey = clean('GEMINI_API_KEY') || clean('GOOGLE_API_KEY');
  const geminiAuthMode = env.GEMINI_AUTH_MODE?.trim().toLowerCase() || 'api_key';
  return {
    accountSid: clean('TWILIO_ACCOUNT_SID'),
    apiKeySid: clean('TWILIO_API_KEY_SID'),
    apiKeySecret: clean('TWILIO_API_KEY_SECRET'),
    authToken: clean('TWILIO_AUTH_TOKEN') || undefined,
    from: clean('TWILIO_VOICE_FROM'),
    to: clean('TEST_CALL_TO'),
    // Raw text; the destination guard parses it at the dial and refuses when it is missing or malformed.
    allowlist: clean('TEST_DESTINATION_ALLOWLIST') || undefined,
    preferredName: env.TEST_PREFERRED_NAME?.trim() || 'Friend',
    publicBaseUrl: env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '') || undefined,
    apiBaseUrl: (env.TWILIO_API_BASE_URL?.trim() || 'https://api.twilio.com').replace(/\/+$/, ''),
    geminiApiKey,
    geminiAuthMode,
    geminiModel: env.GEMINI_LIVE_MODEL?.trim() || env.GEMINI_MODEL?.trim() || 'gemini-3.8-live',
    geminiVoice: env.GEMINI_VOICE?.trim() || 'Aoede',
    geminiProject: clean('GOOGLE_CLOUD_PROJECT'),
    geminiLocation: env.GEMINI_LOCATION?.trim() || 'us-central1',
  };
}

function validateTwilioConfig(cfg) {
  if (!/^AC[0-9a-fA-F]{32}$/.test(cfg.accountSid)) throw new Error('TWILIO_ACCOUNT_SID is missing or invalid in test-phases/.env.local.');
  if (!/^SK[0-9a-fA-F]{32}$/.test(cfg.apiKeySid)) throw new Error('TWILIO_API_KEY_SID is missing or invalid in test-phases/.env.local.');
  if (!cfg.apiKeySecret) throw new Error('TWILIO_API_KEY_SECRET is missing in test-phases/.env.local.');
  if (!E164.test(cfg.from)) throw new Error('TWILIO_VOICE_FROM must be in E.164 format.');
  if (!E164.test(cfg.to)) throw new Error('TEST_CALL_TO must be in E.164 format.');
  if (cfg.from === cfg.to) throw new Error('TEST_CALL_TO cannot be the same as TWILIO_VOICE_FROM.');
}

function normalizeHttpsOrigin(raw) {
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('Tunnel URL must be a valid https:// URL (e.g. https://xxxx.trycloudflare.com).');
  }
  if (u.protocol !== 'https:') throw new Error('Tunnel URL must use https://.');
  return u.origin;
}

// --- In-memory live state for the Phase 3 Console UI ---
const store = new MemoryStore();
const emergencies = new ActiveEmergencyTracker();
const events = [];
const liveTranscript = [];
const safetyEvents = [];
const pendingStreamsByCallId = new Map();
let activeCallMeta = null;
let selectedRuntime = { model: '', voice: '' };

function pushEvent(type, summary, extra = {}) {
  const entry = { at: new Date().toISOString(), type, summary, ...extra };
  events.unshift(entry);
  if (events.length > 150) events.length = 150;
  console.log(`[${entry.at}] [${type}] ${summary}`);
  return entry;
}

function appendLiveTurn(speaker, text) {
  const clean = String(text ?? '');
  if (!clean) return;
  const last = liveTranscript.at(-1);
  if (last && last.speaker === speaker && !last.finalized) {
    last.text += clean;
    last.updatedAt = new Date().toISOString();
  } else {
    liveTranscript.push({
      speaker,
      text: clean,
      at: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      finalized: false,
    });
    if (liveTranscript.length > 200) liveTranscript.shift();
  }
}

function finalizeLiveTurn(speaker) {
  const last = liveTranscript.at(-1);
  if (last && (!speaker || last.speaker === speaker)) {
    last.finalized = true;
  }
}

function listSavedArtifacts() {
  if (!existsSync(recordingsDir)) return [];
  return readdirSync(recordingsDir)
    .filter((f) => f.endsWith('.wav') || f.endsWith('.json'))
    .map((name) => {
      const st = statSync(resolve(recordingsDir, name));
      return { name, sizeBytes: st.size, modifiedAt: st.mtime.toISOString(), kind: name.endsWith('.wav') ? 'audio' : 'transcript' };
    })
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
    .slice(0, 30);
}

// --- Gemini Live Connector (supports both Gemini API Key and Vertex AI, with live UI telemetry) ---
const COMPRESSION = { triggerTokens: '16000', slidingWindow: { targetTokens: '8000' } };

function buildLiveConnector({ modelOverride, voiceOverride } = {}) {
  const cfg = loadConfig();
  const model = modelOverride?.trim() || selectedRuntime.model || cfg.geminiModel;
  const voice = voiceOverride?.trim() || selectedRuntime.voice || cfg.geminiVoice;

  const wrapHandlers = (handlers) => ({
    ...handlers,
    ready: () => {
      pushEvent('gemini', `Gemini Live session READY (model=${model}, voice=${voice})`);
      handlers.ready?.();
    },
    inputTranscript: (text) => {
      appendLiveTurn('resident', text);
      handlers.inputTranscript(text);
    },
    outputTranscript: (text) => {
      finalizeLiveTurn('resident');
      appendLiveTurn('agent', text);
      handlers.outputTranscript(text);
    },
    interrupted: () => {
      finalizeLiveTurn();
      pushEvent('gemini', 'Senior interrupted KopiChat (barge-in)');
      handlers.interrupted();
    },
    turnComplete: () => {
      finalizeLiveTurn();
      handlers.turnComplete();
    },
    toolCalls: (calls) => {
      for (const c of calls) {
        pushEvent('tool', `Gemini called tool ${c.name}(${JSON.stringify(c.args)})`);
      }
      handlers.toolCalls(calls);
    },
    closed: (reason) => {
      finalizeLiveTurn();
      pushEvent('gemini', `Gemini Live socket closed: ${reason}`);
      handlers.closed(reason);
    },
  });

  if (cfg.geminiAuthMode === 'vertex') {
    if (!cfg.geminiProject) {
      throw new Error('GEMINI_AUTH_MODE=vertex requires GOOGLE_CLOUD_PROJECT in test-phases/.env.local.');
    }
    const ai = new GoogleGenAI({ enterprise: true, project: cfg.geminiProject, location: cfg.geminiLocation });
    const inner = new VertexLiveClient(ai, model, voice);
    return {
      mode: 'vertex',
      model,
      voice,
      connect: (setup, handlers) => inner.connect(setup, wrapHandlers(handlers)),
    };
  }

  if (!cfg.geminiApiKey) {
    throw new Error('Missing GEMINI_API_KEY in test-phases/.env.local. Get a free key from https://aistudio.google.com/apikey');
  }

  const ai = new GoogleGenAI({ apiKey: cfg.geminiApiKey });
  const connectTimeoutMs = 12_000;

  return {
    mode: 'api_key',
    model,
    voice,
    async connect(setup, handlers) {
      const wrapped = wrapHandlers(handlers);
      let closedByUs = false;
      let timedOut = false;
      let timer;

      const config = {
        responseModalities: [Modality.AUDIO],
        systemInstruction: setup.systemInstruction,
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        tools: [{ functionDeclarations: LIVE_AGENT_TOOLS }],
        sessionResumption: setup.resumeHandle ? { handle: setup.resumeHandle } : {},
        contextWindowCompression: COMPRESSION,
      };

      const connecting = ai.live.connect({
        model,
        config,
        callbacks: {
          onmessage: (m) => routeLiveServerMessage(m, wrapped),
          onerror: (e) => {
            if (!closedByUs) wrapped.closed(`error: ${e?.message ?? 'unknown'}`);
          },
          onclose: (e) => {
            if (!closedByUs) wrapped.closed(`closed: ${e?.code ?? ''} ${e?.reason ?? ''}`.trim());
          },
        },
      });

      connecting.then((late) => timedOut && late.close(), () => undefined);

      let session;
      try {
        session = await Promise.race([
          connecting,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              timedOut = closedByUs = true;
              reject(new Error(`Gemini Live connect timed out after ${connectTimeoutMs} ms`));
            }, connectTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }

      return {
        sendAudio: (pcm) =>
          session.sendRealtimeInput({
            audio: { data: int16PcmToBytes(pcm).toString('base64'), mimeType: 'audio/pcm;rate=16000' },
          }),
        sendText: (text) => session.sendRealtimeInput({ text }),
        respondToTool: (call, response, scheduling) =>
          session.sendToolResponse({
            functionResponses: [
              { id: call.id, name: call.name, response, scheduling: FunctionResponseScheduling[scheduling] },
            ],
          }),
        close: () => {
          closedByUs = true;
          session.close();
        },
        drop: () => session.close(),
      };
    },
  };
}

const dynamicLiveConnector = {
  connect(setup, handlers) {
    const connector = buildLiveConnector();
    pushEvent('gemini', `Connecting to Gemini Live (${connector.mode}, model=${connector.model}, voice=${connector.voice})...`);
    return connector.connect(setup, handlers);
  },
};

// --- Local Recording Sink & Local Transcript Persistence ---
const localRecordings = {
  async save(relPath, wav) {
    const safeName = basename(relPath).replace(/[^A-Za-z0-9._-]/g, '_');
    const outPath = resolve(recordingsDir, safeName);
    writeFileSync(outPath, wav);
    pushEvent('recording', `Saved stereo WAV recording: test-phases/recordings/${safeName} (${Math.round(wav.length / 1024)} KB)`);
    return `file://${outPath}`;
  },
};

async function saveTranscriptFile(residentId, callId) {
  const call = await store.getCall(residentId, callId);
  const resident = await store.getResident(residentId);
  if (!call) return;
  const fileName = `${callId}.transcript.json`;
  const outPath = resolve(recordingsDir, fileName);
  const payload = {
    callId,
    residentId,
    residentName: resident?.preferredName ?? 'Friend',
    providerCallId: call.providerCallId ?? null,
    endedBy: call.conversation?.endedBy ?? null,
    endedAt: call.conversation?.at ?? new Date().toISOString(),
    turns: call.transcript ?? [],
    safetyEvents: safetyEvents.filter((s) => s.callId === callId),
    audioUri: call.audioUri ?? null,
  };
  writeFileSync(outPath, JSON.stringify(payload, null, 2));
  pushEvent('transcript', `Saved transcript (${payload.turns.length} turns): test-phases/recordings/${fileName}`);
}

// --- Safe Local Emergency & No-Response Handlers (no real calls/SMS sent) ---
const localEmergency = {
  async raise(input) {
    const record = {
      at: new Date().toISOString(),
      kind: 'I1_EMERGENCY',
      callId: input.callId,
      category: input.category,
      symptom: input.symptom ?? null,
      quote: input.quote,
      confidence: input.confidence,
    };
    safetyEvents.unshift(record);
    pushEvent(
      'safety',
      `[LOCAL TEST - NO REAL ALERT SENT] I1 Emergency detected: category=${input.category}${input.symptom ? `, symptom="${input.symptom}"` : ''}, quote="${input.quote}"`,
    );
  },
};

const localNoResponse = {
  async flag(input) {
    const caseId = `local-i4-${Date.now()}`;
    const record = {
      at: new Date().toISOString(),
      kind: 'I4_SILENCE',
      callId: activeCallMeta?.callId ?? 'unknown',
      pattern: input.kind,
      caseId,
    };
    safetyEvents.unshift(record);
    pushEvent('safety', `[LOCAL TEST - NO REAL ALERT SENT] Silence escalation triggered: ${input.kind} (case=${caseId})`);
    return caseId;
  },
};

// --- Create KopiChat's REAL Voice Gateway Fastify Server ---
const app = createGatewayServer({
  store,
  live: dynamicLiveConnector,
  emergencies,
  emergency: localEmergency,
  noResponse: localNoResponse,
  recordings: localRecordings,
  analysis: {
    request: async (residentId, callId) => {
      await saveTranscriptFile(residentId, callId);
    },
  },
  config: {
    maxConversationSec: 300,
    silence: { promptSec: 5, prompts: 3, intervalsSec: [4, 5, 5] },
  },
  logger: true,
});

app.addHook('onRequest', async (req) => {
  if (req.url.startsWith('/twilio/stream')) {
    pushEvent('ws', `Incoming WebSocket upgrade on /twilio/stream (host=${req.headers.host || 'n/a'})`);
  }
});

// Parse Twilio's application/x-www-form-urlencoded POST payloads.
app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
  done(null, Object.fromEntries(new URLSearchParams(body)));
});

function isDirectLocalhost(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) {
    return false;
  }
  const host = String(req.headers.host || '').toLowerCase();
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

function resolveExternalUrl(req, cfg) {
  const path = req.url || '/';
  if (cfg.publicBaseUrl) return `${cfg.publicBaseUrl}${path}`;
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = typeof protoHeader === 'string' && protoHeader.length > 0 ? protoHeader.split(',')[0].trim() : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`;
  return `${proto}://${host}${path}`;
}

// --- Public Twilio Webhook Routes (reachable via Cloudflare Tunnel) ---
app.post('/twiml', async (req, reply) => {
  const cfg = loadConfig();
  const params = (req.body ?? {}) && typeof req.body === 'object' ? req.body : {};
  if (cfg.authToken) {
    const sig = typeof req.headers['x-twilio-signature'] === 'string' ? req.headers['x-twilio-signature'] : undefined;
    const ok = verifyTwilioWebhook(cfg.authToken, resolveExternalUrl(req, cfg), params, sig);
    if (!ok) {
      pushEvent('twiml', 'Rejected /twiml (invalid Twilio signature)');
      return reply.status(403).send({ error: 'Invalid signature' });
    }
  }

  const query = req.query ?? {};
  const callId = typeof query.callId === 'string' ? query.callId : '';
  const pending = pendingStreamsByCallId.get(callId);
  if (!pending) {
    pushEvent('twiml', `No pending stream metadata for callId=${callId || '(empty)'} -> hanging up`);
    return reply.type('text/xml').send('<Response><Say>No active Phase 3 test call was found.</Say><Hangup/></Response>');
  }

  const xml = renderMediaStreamTwiml({
    residentId: pending.residentId,
    callId: pending.callId,
    streamUrl: pending.streamUrl,
    streamToken: pending.streamToken,
    afterStreamUrl: pending.afterStreamUrl,
  });

  pushEvent('twiml', `Twilio fetched /twiml (CallSid=${params.CallSid || 'n/a'}) -> bridging to ${pending.streamUrl}`);
  return reply.type('text/xml').send(xml);
});

app.post('/twilio/after-stream', async (req, reply) => {
  const query = req.query ?? {};
  const callId = typeof query.callId === 'string' ? query.callId : '';
  const body = (req.body ?? {}) && typeof req.body === 'object' ? req.body : {};
  const details = Object.entries(body)
    .filter(([k]) => /status|error|stream|reason|duration/i.test(k))
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  pushEvent('twilio', `Media stream ended for callId=${callId || 'n/a'}${details ? ` (${details})` : ''} -> returning <Hangup/>`);
  return reply.type('text/xml').send('<Response><Hangup/></Response>');
});

// --- Localhost-Only Routes (blocked over public tunnel) ---
function guardLocal(req, reply) {
  if (!isDirectLocalhost(req)) {
    void reply.status(404).send({ error: 'Not found' });
    return false;
  }
  return true;
}

app.get('/', async (req, reply) => {
  if (!guardLocal(req, reply)) return reply;
  return reply.type('text/html; charset=utf-8').send(renderConsoleHtml());
});

app.get('/api/state', async (req, reply) => {
  if (!guardLocal(req, reply)) return reply;
  const cfg = loadConfig();
  return {
    config: {
      fromMasked: maskPhone(cfg.from),
      toMasked: maskPhone(cfg.to),
      preferredName: cfg.preferredName,
      geminiAuthMode: cfg.geminiAuthMode,
      geminiConfigured: cfg.geminiAuthMode === 'vertex' ? Boolean(cfg.geminiProject) : Boolean(cfg.geminiApiKey),
      geminiModel: selectedRuntime.model || cfg.geminiModel,
      geminiVoice: selectedRuntime.voice || cfg.geminiVoice,
      authTokenConfigured: Boolean(cfg.authToken),
    },
    activeCall: activeCallMeta,
    liveTranscript,
    safetyEvents,
    events,
    artifacts: listSavedArtifacts(),
  };
});

app.post('/api/test-gemini', async (req, reply) => {
  if (!guardLocal(req, reply)) return reply;
  const body = (req.body ?? {}) && typeof req.body === 'object' ? req.body : {};
  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const voice = typeof body.voice === 'string' ? body.voice.trim() : '';
  if (model) selectedRuntime.model = model;
  if (voice) selectedRuntime.voice = voice;

  try {
    const connector = buildLiveConnector({ modelOverride: model, voiceOverride: voice });
    const started = Date.now();
    await new Promise((resolveReady, rejectReady) => {
      let settled = false;
      let sessionRef = null;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        try {
          sessionRef?.close();
        } catch {}
        fn(val);
      };
      const timeout = setTimeout(() => done(rejectReady, new Error('Timed out waiting for Gemini setupComplete (10s)')), 10_000);
      connector
        .connect(
          { systemInstruction: 'You are KopiChat performing a quick connectivity handshake.' },
          {
            ready: () => {
              clearTimeout(timeout);
              done(resolveReady, undefined);
            },
            audio: () => {},
            inputTranscript: () => {},
            outputTranscript: () => {},
            interrupted: () => {},
            turnComplete: () => {},
            toolCalls: () => {},
            resumable: () => {},
            notResumable: () => {},
            usage: () => {},
            goingAway: () => {},
            closed: (reason) => {
              clearTimeout(timeout);
              done(rejectReady, new Error(`Gemini closed before ready: ${reason}`));
            },
          },
        )
        .then((s) => {
          sessionRef = s;
          if (settled) s.close();
        })
        .catch((err) => {
          clearTimeout(timeout);
          done(rejectReady, err);
        });
    });

    const elapsedMs = Date.now() - started;
    pushEvent('gemini-test', `Gemini Live handshake PASSED in ${elapsedMs}ms (${connector.mode}, model=${connector.model}, voice=${connector.voice})`);
    return { ok: true, mode: connector.mode, model: connector.model, voice: connector.voice, elapsedMs };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pushEvent('gemini-test', `Gemini Live handshake FAILED: ${message}`);
    return reply.status(400).send({ ok: false, error: message });
  }
});

app.post('/api/dial', async (req, reply) => {
  if (!guardLocal(req, reply)) return reply;
  const body = (req.body ?? {}) && typeof req.body === 'object' ? req.body : {};
  const cfg = loadConfig();

  try {
    validateTwilioConfig(cfg);
    if (cfg.geminiAuthMode === 'api_key' && !cfg.geminiApiKey) {
      throw new Error('Add GEMINI_API_KEY to test-phases/.env.local first (free key at https://aistudio.google.com/apikey).');
    }
    const origin = normalizeHttpsOrigin(String(body.publicUrl || ''));
    const wsOrigin = origin.replace(/^https:/, 'wss:');
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : cfg.geminiModel;
    const voice = typeof body.voice === 'string' && body.voice.trim() ? body.voice.trim() : cfg.geminiVoice;
    const preferredName = typeof body.preferredName === 'string' && body.preferredName.trim() ? body.preferredName.trim() : cfg.preferredName;

    selectedRuntime = { model, voice };
    liveTranscript.length = 0;

    const nowIso = new Date().toISOString();
    const residentId = 'phase3-local-resident';
    const callId = `phase3-${Date.now()}`;
    const streamToken = randomUUID();

    // Upsert test resident in MemoryStore with valid PDPA consent.
    const resident = {
      id: residentId,
      orgId: 'phase3-local-org',
      name: preferredName,
      preferredName,
      phone: cfg.to,
      channel: 'pstn',
      callTime: '09:00',
      timeZone: 'Asia/Singapore',
      vulnerability: { livesAlone: true, hasCloseSupporter: true, needsCare: false, chronicConditions: [] },
      staff: { name: 'Local Test AAC', phone: cfg.from, email: 'local-test@kopichat.invalid' },
      familyLookup: [],
      serviceStartedAt: nowIso,
      active: true,
      synthetic: true,
      callConsent: {
        accepted: true,
        noticeVersion: PDPA_PRIVACY_NOTICE.version,
        recordedAt: nowIso,
        recordedBy: 'phase3-local-test',
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const existing = await store.getResident(residentId);
    if (existing) {
      await store.updateResident(residentId, () => resident);
    } else {
      await store.createResident(resident);
    }

    await store.createCallIfAbsent({
      id: callId,
      residentId,
      source: 'live',
      synthetic: true,
      status: 'in_progress',
      channel: 'pstn',
      startedAt: nowIso,
      streamToken,
      analysisPending: false,
      createdAt: nowIso,
    });

    const streamUrl = `${wsOrigin}/twilio/stream`;
    const afterStreamUrl = `${origin}/twilio/after-stream?residentId=${encodeURIComponent(residentId)}&callId=${encodeURIComponent(callId)}`;
    const twimlUrl = `${origin}/twiml?residentId=${encodeURIComponent(residentId)}&callId=${encodeURIComponent(callId)}`;

    pendingStreamsByCallId.set(callId, { residentId, callId, streamUrl, streamToken, afterStreamUrl });

    // Place outbound call via Twilio `Url` (Twilio Trial-compatible).
    // The dial goes through the destination guard (TEST_DESTINATION_ALLOWLIST). A refusal throws before any
    // request, so nothing was dialled and the pending stream is dropped. Any other failure (for example the
    // 15 s timeout, after Twilio may already have accepted the call) keeps the stream registered as before.
    let twilioRes;
    try {
      twilioRes = await dialPhase3(phase3DialArgs({ fetch, cfg, twimlUrl }));
    } catch (dialErr) {
      if (dialErr instanceof DestinationGuardError) pendingStreamsByCallId.delete(callId);
      throw dialErr;
    }
    const json = twilioRes.json;
    if (!twilioRes.ok || !json.sid) {
      pendingStreamsByCallId.delete(callId);
      throw new Error(`Twilio ${twilioRes.status}: ${json.message ?? 'unknown error'}`);
    }

    activeCallMeta = {
      callId,
      providerCallId: json.sid,
      toMasked: maskPhone(cfg.to),
      preferredName,
      model,
      voice,
      startedAt: nowIso,
    };
    pushEvent('dial', `Dialing ${maskPhone(cfg.to)} (CallSid=${json.sid}, model=${model}, voice=${voice})`);
    return { ok: true, ...activeCallMeta, streamUrl };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pushEvent('dial-error', message);
    return reply.status(400).send({ ok: false, error: message });
  }
});

app.get('/recordings/:name', async (req, reply) => {
  if (!guardLocal(req, reply)) return reply;
  const rawName = String(req.params?.name || '');
  const safeName = basename(rawName);
  if (!safeName || safeName !== rawName || !/^[A-Za-z0-9._-]+$/.test(safeName)) {
    return reply.status(400).send({ error: 'Invalid filename' });
  }
  const fullPath = resolve(recordingsDir, safeName);
  if (!existsSync(fullPath)) return reply.status(404).send({ error: 'Not found' });
  const contentType = safeName.endsWith('.wav') ? 'audio/wav' : 'application/json; charset=utf-8';
  return reply.type(contentType).send(readFileSync(fullPath));
});

function renderConsoleHtml() {
  const cfg = loadConfig();
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>KopiChat — Phase 3 Live AI Voice Console</title>
  <style>
    :root { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color-scheme: dark; }
    body { margin: 0; padding: 24px; background: #0f172a; color: #e2e8f0; max-width: 980px; margin-inline: auto; }
    h1 { margin: 0 0 4px; font-size: 1.5rem; }
    .sub { color: #94a3b8; margin: 0 0 18px; font-size: 0.92rem; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
    .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 760px) { .two-col { grid-template-columns: 1fr; } }
    .kv { font-size: 0.9rem; }
    .kv span { display: block; color: #94a3b8; font-size: 0.78rem; }
    code { background: #0b1220; border: 1px solid #334155; border-radius: 6px; padding: 2px 6px; font-size: 0.84rem; }
    label { display: block; font-size: 0.84rem; color: #cbd5e1; margin-bottom: 6px; }
    input[type="url"], input[type="text"], select { width: 100%; box-sizing: border-box; padding: 9px 11px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.92rem; }
    .row { display: flex; gap: 10px; align-items: center; margin-top: 12px; flex-wrap: wrap; }
    button { background: #2563eb; color: white; border: none; border-radius: 8px; padding: 10px 16px; font-size: 0.92rem; font-weight: 600; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    button.secondary { background: #334155; }
    button.secondary:hover { background: #475569; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.76rem; font-weight: 600; }
    .ok { background: #14532d; color: #86efac; }
    .warn { background: #713f12; color: #fde047; }
    .err { background: #7f1d1d; color: #fca5a5; }
    .info { background: #1e3a8a; color: #93c5fd; }
    .status-line { margin-top: 10px; font-size: 0.9rem; }
    .scroll { max-height: 320px; overflow-y: auto; }
    .turn { padding: 8px 10px; border-radius: 8px; margin-bottom: 8px; font-size: 0.9rem; line-height: 1.4; }
    .turn.agent { background: #172554; border: 1px solid #1d4ed8; }
    .turn.resident { background: #14532d55; border: 1px solid #15803d; }
    .turn-meta { font-size: 0.75rem; color: #94a3b8; margin-bottom: 2px; }
    .event { border-top: 1px solid #334155; padding: 8px 0; font-size: 0.84rem; }
    .event:first-child { border-top: none; }
    .ts { color: #94a3b8; font-family: monospace; font-size: 0.76rem; }
    .artifact { border-top: 1px solid #334155; padding: 10px 0; font-size: 0.86rem; }
    .artifact:first-child { border-top: none; }
    audio { width: 100%; margin-top: 6px; height: 34px; }
    a { color: #60a5fa; }
  </style>
</head>
<body>
  <h1>KopiChat — Phase 3 Live AI Voice Console</h1>
  <p class="sub">Real two-way phone conversation via Twilio Media Streams (<code>wss://</code>) &rarr; KopiChat <code>VoiceCallSession</code> &rarr; Gemini Live API.</p>

  <div class="card">
    <div class="grid">
      <div class="kv"><span>From &rarr; To (.env.local)</span><strong id="cfgPhones">${maskPhone(cfg.from)} &rarr; ${maskPhone(cfg.to)}</strong></div>
      <div class="kv"><span>Gemini Auth</span><div id="cfgGemini">checking...</div></div>
      <div class="kv"><span>Active Model / Voice</span><strong id="cfgModel">${escapeTwimlText(cfg.geminiModel)} / ${escapeTwimlText(cfg.geminiVoice)}</strong></div>
      <div class="kv"><span>Recordings Folder</span><code>test-phases/recordings/</code></div>
    </div>
  </div>

  <div class="card">
    <label for="tunnelUrl">1. Cloudflare Quick Tunnel URL (<code>cloudflared tunnel --url http://127.0.0.1:${PORT}</code>):</label>
    <input id="tunnelUrl" type="url" placeholder="https://example-words.trycloudflare.com" value="${escapeTwimlText(cfg.publicBaseUrl ?? '')}" />

    <div class="grid" style="margin-top: 12px;">
      <div>
        <label for="preferredName">2. Senior Preferred Name</label>
        <input id="preferredName" type="text" value="${escapeTwimlText(cfg.preferredName)}" />
      </div>
      <div>
        <label for="modelSelect">3. Gemini Live Model</label>
        <select id="modelSelect">
          <option value="gemini-3.8-live" ${cfg.geminiModel === 'gemini-3.8-live' ? 'selected' : ''}>gemini-3.8-live (KopiChat default)</option>
          <option value="gemini-4-live" ${cfg.geminiModel === 'gemini-4-live' ? 'selected' : ''}>gemini-4-live</option>
          <option value="gemini-3.1-flash-live-preview" ${cfg.geminiModel === 'gemini-3.1-flash-live-preview' ? 'selected' : ''}>gemini-3.1-flash-live-preview</option>
          <option value="gemini-2.5-flash-native-audio-preview-12-2025" ${cfg.geminiModel === 'gemini-2.5-flash-native-audio-preview-12-2025' ? 'selected' : ''}>gemini-2.5-flash-native-audio-preview-12-2025</option>
        </select>
      </div>
      <div>
        <label for="voiceSelect">4. Gemini Voice</label>
        <select id="voiceSelect">
          <option value="Aoede" ${cfg.geminiVoice === 'Aoede' ? 'selected' : ''}>Aoede (KopiChat default)</option>
          <option value="Kore" ${cfg.geminiVoice === 'Kore' ? 'selected' : ''}>Kore</option>
          <option value="Puck" ${cfg.geminiVoice === 'Puck' ? 'selected' : ''}>Puck</option>
          <option value="Charon" ${cfg.geminiVoice === 'Charon' ? 'selected' : ''}>Charon</option>
        </select>
      </div>
    </div>

    <div class="row">
      <button id="testGeminiBtn" class="secondary" onclick="testGemini()">Test Gemini Live Connection</button>
      <button id="dialBtn" onclick="dial()">Place Phase 3 AI Call</button>
    </div>
    <div id="actionStatus" class="status-line"></div>
  </div>

  <div class="two-col">
    <div class="card">
      <strong>Live Two-Way Transcript</strong>
      <div id="transcript" class="scroll" style="margin-top: 10px;">No active conversation yet.</div>
    </div>
    <div class="card">
      <strong>Safety &amp; Tool Events (I1 / I4 / Tools)</strong>
      <div id="safety" class="scroll" style="margin-top: 10px;">No safety alerts triggered yet.</div>
    </div>
  </div>

  <div class="card">
    <strong>Saved Recordings &amp; Transcripts (<code>test-phases/recordings/</code>)</strong>
    <div id="artifacts" style="margin-top: 8px;">No recordings saved yet. Complete a call to see stereo WAV + JSON transcript here.</div>
  </div>

  <div class="card">
    <strong>Live Server Events</strong>
    <div id="events" class="scroll" style="margin-top: 8px;">Waiting for activity...</div>
  </div>

  <script>
    function esc(s) {
      return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    async function testGemini() {
      const btn = document.getElementById('testGeminiBtn');
      const status = document.getElementById('actionStatus');
      btn.disabled = true;
      status.innerHTML = '<span class="badge info">Testing</span> Connecting to Gemini Live API...';
      try {
        const res = await fetch('/api/test-gemini', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: document.getElementById('modelSelect').value,
            voice: document.getElementById('voiceSelect').value,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          status.innerHTML = '<span class="badge err">Gemini Test Failed</span> ' + esc(data.error);
        } else {
          status.innerHTML = '<span class="badge ok">Gemini Live Ready</span> Connected in ' + data.elapsedMs + 'ms (' + esc(data.model) + ' / ' + esc(data.voice) + ')';
        }
      } catch (e) {
        status.innerHTML = '<span class="badge err">Error</span> ' + esc(e.message);
      } finally {
        btn.disabled = false;
        poll();
      }
    }

    async function dial() {
      const btn = document.getElementById('dialBtn');
      const status = document.getElementById('actionStatus');
      const publicUrl = document.getElementById('tunnelUrl').value.trim();
      if (!publicUrl) {
        status.innerHTML = '<span class="badge err">Enter your https://*.trycloudflare.com URL first.</span>';
        return;
      }
      btn.disabled = true;
      status.innerHTML = '<span class="badge info">Dialing</span> Placing outbound call via Twilio...';
      try {
        const res = await fetch('/api/dial', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            publicUrl,
            preferredName: document.getElementById('preferredName').value.trim(),
            model: document.getElementById('modelSelect').value,
            voice: document.getElementById('voiceSelect').value,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          status.innerHTML = '<span class="badge err">Dial Failed</span> ' + esc(data.error);
        } else {
          status.innerHTML = '<span class="badge ok">Dialing ' + esc(data.toMasked) + '</span> Call SID: <code>' + esc(data.providerCallId) + '</code> &rarr; streaming to <code>' + esc(data.streamUrl) + '</code>';
        }
      } catch (e) {
        status.innerHTML = '<span class="badge err">Error</span> ' + esc(e.message);
      } finally {
        btn.disabled = false;
        poll();
      }
    }

    async function poll() {
      try {
        const res = await fetch('/api/state');
        const st = await res.json();
        document.getElementById('cfgPhones').textContent = st.config.fromMasked + ' → ' + st.config.toMasked;
        document.getElementById('cfgModel').textContent = st.config.geminiModel + ' / ' + st.config.geminiVoice;
        document.getElementById('cfgGemini').innerHTML = st.config.geminiConfigured
          ? '<span class="badge ok">' + esc(st.config.geminiAuthMode) + ' ready</span>'
          : '<span class="badge warn">Add GEMINI_API_KEY to test-phases/.env.local</span>';

        const trEl = document.getElementById('transcript');
        if (st.liveTranscript.length) {
          trEl.innerHTML = st.liveTranscript.map((t) =>
            '<div class="turn ' + esc(t.speaker) + '"><div class="turn-meta">' + (t.speaker === 'agent' ? 'KopiChat AI' : 'Senior (You)') + ' · ' + esc(t.at) + '</div><div>' + esc(t.text) + '</div></div>'
          ).join('');
          trEl.scrollTop = trEl.scrollHeight;
        }

        const sfEl = document.getElementById('safety');
        if (st.safetyEvents.length) {
          sfEl.innerHTML = st.safetyEvents.map((s) =>
            '<div class="event"><span class="badge err">' + esc(s.kind) + '</span> <span class="ts">' + esc(s.at) + '</span><div>' + esc(s.quote || s.pattern || '') + (s.symptom ? ' (' + esc(s.symptom) + ')' : '') + '</div></div>'
          ).join('');
        }

        const evEl = document.getElementById('events');
        if (st.events.length) {
          evEl.innerHTML = st.events.map((e) =>
            '<div class="event"><div class="ts">' + esc(e.at) + ' · <strong>' + esc(e.type) + '</strong></div><div>' + esc(e.summary) + '</div></div>'
          ).join('');
        }

        const artEl = document.getElementById('artifacts');
        if (st.artifacts.length) {
          artEl.innerHTML = st.artifacts.map((a) => {
            const url = '/recordings/' + encodeURIComponent(a.name);
            const kb = Math.max(1, Math.round(a.sizeBytes / 1024));
            if (a.kind === 'audio') {
              return '<div class="artifact"><strong>' + esc(a.name) + '</strong> (' + kb + ' KB) · <a href="' + url + '" download>Download WAV</a><audio controls src="' + url + '"></audio></div>';
            }
            return '<div class="artifact"><strong>' + esc(a.name) + '</strong> (' + kb + ' KB) · <a href="' + url + '" target="_blank">View Transcript JSON</a></div>';
          }).join('');
        }
      } catch {}
    }

    setInterval(poll, 1200);
    poll();
  </script>
</body>
</html>`;
}

const startupCfg = loadConfig();
await app.listen({ port: PORT, host: HOST });

console.log('=== KopiChat Phase 3: Live Two-Way AI Voice Server ===');
console.log(`Local Console : http://${HOST}:${PORT}`);
console.log(`Health Check  : http://${HOST}:${PORT}/health`);
console.log(`From -> To    : ${maskPhone(startupCfg.from)} -> ${maskPhone(startupCfg.to)}`);
console.log(
  `Gemini Auth   : ${startupCfg.geminiAuthMode} (${
    startupCfg.geminiAuthMode === 'vertex'
      ? startupCfg.geminiProject || 'MISSING GOOGLE_CLOUD_PROJECT'
      : startupCfg.geminiApiKey
        ? 'GEMINI_API_KEY configured'
        : 'MISSING GEMINI_API_KEY — add to test-phases/.env.local'
  })`,
);
console.log(`Default Model : ${startupCfg.geminiModel} (voice: ${startupCfg.geminiVoice})`);
console.log(`Recordings    : test-phases/recordings/`);
console.log('\nExpose with Cloudflare Quick Tunnel (same command as Phase 2):');
console.log(`  cloudflared tunnel --url http://${HOST}:${PORT}`);
