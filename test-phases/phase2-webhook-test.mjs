#!/usr/bin/env node
/**
 * Phase 2: Local TwiML + Webhook Server (Twilio Trial-compatible via `Url`)
 *
 * Serves KopiChat's real renderCheckInTwiml() at POST /twiml and verifies Twilio's
 * X-Twilio-Signature at POST /twilio/status using KopiChat's real verifyTwilioWebhook().
 *
 * Also serves a localhost-only Test Console UI at http://127.0.0.1:8787/
 * (blocked on forwarded/tunneled requests so only Twilio webhooks are reachable publicly).
 *
 * Usage:
 *   # 1. Start the local server (default http://127.0.0.1:8787)
 *   node test-phases/phase2-webhook-test.mjs
 *
 *   # 2. In another terminal, open a Cloudflare Quick Tunnel
 *   cloudflared tunnel --url http://127.0.0.1:8787
 *
 *   # 3. Trigger a test call (either from http://127.0.0.1:8787 or via CLI)
 *   node test-phases/phase2-webhook-test.mjs --dial https://<your-tunnel>.trycloudflare.com
 *   node test-phases/phase2-webhook-test.mjs --dial https://<your-tunnel>.trycloudflare.com --url-only
 */

import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const envFile = resolve(__dirname, '.env.local');
const telephonyModulePath = resolve(repoRoot, 'services/telephony/dist/twilio.js');

if (existsSync(envFile)) {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envFile);
  } else {
    console.error('Node.js >= 22.12 is required.');
    process.exit(1);
  }
}

if (!existsSync(telephonyModulePath)) {
  console.error('Missing built telephony service at services/telephony/dist/twilio.js');
  console.error('Run `npm ci && npm run build` from the repo root first.');
  process.exit(1);
}

const { escapeTwimlText, renderCheckInTwiml, verifyTwilioWebhook } = await import(pathToFileURL(telephonyModulePath).href);

const E164 = /^\+[1-9]\d{7,14}$/;
const PORT = Number(process.env.PHASE2_PORT || 8787);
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

function requireEnv(env, name) {
  const value = env[name]?.trim();
  if (!value || value.includes('xxxx') || value.includes('your_')) {
    throw new Error(`Missing or placeholder value for ${name}. Check test-phases/.env.local.`);
  }
  return value;
}

function maskPhone(phone) {
  return phone.length > 6 ? `${phone.slice(0, 4)}****${phone.slice(-2)}` : '****';
}

function loadConfig() {
  const env = readEnvMap();
  const accountSid = requireEnv(env, 'TWILIO_ACCOUNT_SID');
  if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid)) {
    throw new Error('TWILIO_ACCOUNT_SID must start with AC followed by 32 hex characters.');
  }
  const apiKeySid = requireEnv(env, 'TWILIO_API_KEY_SID');
  if (!/^SK[0-9a-fA-F]{32}$/.test(apiKeySid)) {
    throw new Error('TWILIO_API_KEY_SID must start with SK followed by 32 hex characters.');
  }
  const apiKeySecret = requireEnv(env, 'TWILIO_API_KEY_SECRET');
  const from = requireEnv(env, 'TWILIO_VOICE_FROM');
  const to = requireEnv(env, 'TEST_CALL_TO');
  if (!E164.test(from)) throw new Error('TWILIO_VOICE_FROM must be in E.164 format.');
  if (!E164.test(to)) throw new Error('TEST_CALL_TO must be in E.164 format.');
  if (from === to) throw new Error('TEST_CALL_TO cannot be the same as TWILIO_VOICE_FROM.');

  const authToken = env.TWILIO_AUTH_TOKEN?.trim() || '';
  return {
    accountSid,
    apiKeySid,
    apiKeySecret,
    authToken: authToken && !authToken.includes('your_') ? authToken : undefined,
    from,
    to,
    preferredName: env.TEST_PREFERRED_NAME?.trim() || 'Friend',
    sayVoice: env.SAY_VOICE?.trim() || 'Google.en-SG-Standard-A',
    publicBaseUrl: env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '') || undefined,
    apiBaseUrl: (env.TWILIO_API_BASE_URL?.trim() || 'https://api.twilio.com').replace(/\/+$/, ''),
  };
}

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Configuration error: ${err.message}`);
  process.exit(1);
}

function normalizeHttpsOrigin(raw) {
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('Public tunnel URL must be a valid https:// URL (e.g. https://xxxx.trycloudflare.com).');
  }
  if (u.protocol !== 'https:') {
    throw new Error('Public tunnel URL must use https://.');
  }
  return u.origin;
}

const customMessagesByCallId = new Map();

function defaultGreetingText(cfg) {
  return (
    `Hello ${cfg.preferredName}. This is KopiChat, an AI assistant, calling to check in on you. ` +
    'This is a test call, so there is nothing you need to do. Have a lovely day. Goodbye.'
  );
}

function buildGreetingTwiml({ residentId, callId, voiceMode = 'default', cfg = loadConfig(), customMessage }) {
  if (voiceMode === 'kopichat' && !customMessage) {
    return renderCheckInTwiml({
      residentId,
      callId,
      preferredName: cfg.preferredName,
      sayVoice: cfg.sayVoice,
    });
  }
  const text = (customMessage?.trim() || customMessagesByCallId.get(callId) || defaultGreetingText(cfg)).slice(0, 1000);
  if (voiceMode === 'polly') {
    return `<Response><Say voice="Polly.Joanna">${escapeTwimlText(text)}</Say></Response>`;
  }
  if (voiceMode === 'kopichat') {
    return `<Response><Say voice="${escapeTwimlText(cfg.sayVoice)}" language="en-SG">${escapeTwimlText(text)}</Say></Response>`;
  }
  // Default Twilio <Say> with no voice/language attributes — works on all Twilio Trial accounts.
  return `<Response><Say>${escapeTwimlText(text)}</Say></Response>`;
}

async function placePhase2Call(publicUrl, { includeStatusCallback = true, voiceMode = 'default', customMessage = '' } = {}) {
  const cfg = loadConfig();
  const origin = normalizeHttpsOrigin(publicUrl);
  const callId = `phase2-${Date.now()}`;
  if (customMessage.trim()) {
    customMessagesByCallId.set(callId, customMessage.trim());
    if (customMessagesByCallId.size > 50) {
      const oldest = customMessagesByCallId.keys().next().value;
      customMessagesByCallId.delete(oldest);
    }
  }
  const twimlUrl = `${origin}/twiml?residentId=phase2-local-test&callId=${encodeURIComponent(callId)}&voiceMode=${encodeURIComponent(voiceMode)}`;
  const statusUrl = `${origin}/twilio/status?residentId=phase2-local-test&callId=${encodeURIComponent(callId)}`;

  const body = new URLSearchParams({
    To: cfg.to,
    From: cfg.from,
    Url: twimlUrl,
  });
  if (includeStatusCallback) {
    body.set('StatusCallback', statusUrl);
    body.set('StatusCallbackMethod', 'POST');
    for (const ev of ['initiated', 'ringing', 'answered', 'completed']) {
      body.append('StatusCallbackEvent', ev);
    }
  }

  const url = `${cfg.apiBaseUrl}/2010-04-01/Accounts/${cfg.accountSid}/Calls.json`;
  const auth = Buffer.from(`${cfg.apiKeySid}:${cfg.apiKeySecret}`).toString('base64');
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.sid) {
    const err = new Error(`Twilio ${res.status}: ${json.message ?? 'unknown error'}`);
    err.status = res.status;
    err.code = json.code;
    err.trialParamBlocked = Boolean(
      includeStatusCallback &&
        res.status === 400 &&
        String(json.message ?? '').includes('trial accounts have limited parameter access'),
    );
    throw err;
  }
  return { callId, toMasked: maskPhone(cfg.to), providerCallId: json.sid, twimlUrl, statusUrl: includeStatusCallback ? statusUrl : null };
}

// --- CLI dial mode: `node test-phases/phase2-webhook-test.mjs --dial https://...` ---
const dialIdx = process.argv.indexOf('--dial');
if (dialIdx !== -1) {
  const rawUrl = process.argv[dialIdx + 1];
  if (!rawUrl || rawUrl.startsWith('--')) {
    console.error('Usage: node test-phases/phase2-webhook-test.mjs --dial https://<tunnel>.trycloudflare.com [--url-only]');
    process.exit(1);
  }
  const urlOnly = process.argv.includes('--url-only');
  console.log('=== KopiChat Phase 2: Dial via Local TwiML & Webhook Server ===');
  console.log(`From            : ${maskPhone(config.from)}`);
  console.log(`To              : ${maskPhone(config.to)}`);
  console.log(`Tunnel          : ${rawUrl}`);
  console.log(`StatusCallback  : ${urlOnly ? 'disabled (--url-only)' : 'enabled'}`);
  try {
    const res = await placePhase2Call(rawUrl, { includeStatusCallback: !urlOnly });
    console.log('\nSUCCESS! Twilio accepted the call.');
    console.log(`Twilio Call SID : ${res.providerCallId}`);
    console.log(`TwiML URL       : ${res.twimlUrl}`);
    if (res.statusUrl) console.log(`Status URL      : ${res.statusUrl}`);
    console.log('Watch your Phase 2 server terminal or http://127.0.0.1:' + PORT + ' for live Twilio callbacks.');
    process.exit(0);
  } catch (err) {
    console.error(`\nCall failed: ${err.message}`);
    if (err.trialParamBlocked) {
      console.error('Hint: Your Twilio Trial account blocked StatusCallback too. Retry with `--url-only` to test KopiChat /twiml greeting:');
      console.error(`  node test-phases/phase2-webhook-test.mjs --dial ${rawUrl} --url-only`);
    }
    process.exit(1);
  }
}

// --- Local Server Mode ---
const events = [];
function pushEvent(event) {
  const entry = { at: new Date().toISOString(), ...event };
  events.unshift(entry);
  if (events.length > 100) events.length = 100;
  console.log(`[${entry.at}] [${entry.type}] ${entry.summary}`);
  return entry;
}

function isDirectLocalhost(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) {
    return false;
  }
  const host = (req.headers.host || '').toLowerCase();
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

function readBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function resolveExternalUrl(req) {
  const path = req.url || '/';
  if (config.publicBaseUrl) return `${config.publicBaseUrl}${path}`;
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = typeof protoHeader === 'string' && protoHeader.length > 0 ? protoHeader.split(',')[0].trim() : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`;
  return `${proto}://${host}${path}`;
}

function verifyRequestSignature(req, params) {
  if (!config.authToken) {
    return { status: 'skipped', reason: 'TWILIO_AUTH_TOKEN not set in test-phases/.env.local' };
  }
  const sigHeader = req.headers['x-twilio-signature'];
  const signature = typeof sigHeader === 'string' ? sigHeader : undefined;
  const fullUrl = resolveExternalUrl(req);
  const ok = verifyTwilioWebhook(config.authToken, fullUrl, params, signature);
  return { status: ok ? 'valid' : 'invalid', urlChecked: fullUrl };
}

function sampleTwiml() {
  return buildGreetingTwiml({ residentId: 'phase2-local-test', callId: 'preview', voiceMode: 'default' });
}

function renderConsoleHtml() {
  const cfg = loadConfig();
  const defaultMsg = defaultGreetingText(cfg);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>KopiChat — Phase 2 Local Test Console</title>
  <style>
    :root { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color-scheme: dark; }
    body { margin: 0; padding: 24px; background: #0f172a; color: #e2e8f0; max-width: 900px; margin-inline: auto; }
    h1 { margin: 0 0 4px; font-size: 1.5rem; }
    .sub { color: #94a3b8; margin: 0 0 20px; font-size: 0.95rem; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; }
    .kv { font-size: 0.9rem; }
    .kv span { display: block; color: #94a3b8; font-size: 0.78rem; }
    code, pre { background: #0b1220; border: 1px solid #334155; border-radius: 6px; padding: 2px 6px; font-size: 0.85rem; }
    pre { padding: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
    label { display: block; font-size: 0.85rem; color: #cbd5e1; margin-bottom: 6px; }
    input[type="url"], textarea { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; font-family: inherit; }
    textarea { min-height: 76px; resize: vertical; margin-top: 4px; }
    .row { display: flex; gap: 10px; align-items: center; margin-top: 12px; flex-wrap: wrap; }
    button { background: #2563eb; color: white; border: none; border-radius: 8px; padding: 10px 16px; font-size: 0.95rem; font-weight: 600; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; }
    .ok { background: #14532d; color: #86efac; }
    .warn { background: #713f12; color: #fde047; }
    .err { background: #7f1d1d; color: #fca5a5; }
    #dialStatus { margin-top: 10px; font-size: 0.9rem; }
    .event { border-top: 1px solid #334155; padding: 10px 0; font-size: 0.88rem; }
    .event:first-child { border-top: none; }
    .ts { color: #94a3b8; font-family: monospace; font-size: 0.8rem; }
  </style>
</head>
<body>
  <h1>KopiChat — Phase 2 Local Test Console</h1>
  <p class="sub">Hot-reloads <code>test-phases/.env.local</code> on every call (no server restart needed).</p>

  <div class="card">
    <div class="grid">
      <div class="kv"><span>From (Twilio)</span><strong>${maskPhone(cfg.from)}</strong></div>
      <div class="kv"><span>To (from .env.local)</span><strong>${maskPhone(cfg.to)}</strong></div>
      <div class="kv"><span>Greeting Name</span><strong>${escapeTwimlText(cfg.preferredName)}</strong></div>
      <div class="kv"><span>Webhook Signature Check</span>${
        cfg.authToken
          ? '<span class="badge ok">Enabled (TWILIO_AUTH_TOKEN set)</span>'
          : '<span class="badge warn">Skipped (add TWILIO_AUTH_TOKEN)</span>'
      }</div>
    </div>
  </div>

  <div class="card">
    <label for="tunnelUrl">1. Tunnel URL (from <code>cloudflared tunnel --url http://127.0.0.1:${PORT}</code>):</label>
    <input id="tunnelUrl" type="url" placeholder="https://example-words.trycloudflare.com" value="${cfg.publicBaseUrl ?? ''}" />
    <div style="margin-top: 12px;">
      <label for="customMessage">2. Message for KopiChat to say:</label>
      <textarea id="customMessage">${escapeTwimlText(defaultMsg)}</textarea>
    </div>
    <div class="row">
      <label for="voiceMode" style="margin:0;">TTS Voice:</label>
      <select id="voiceMode" style="padding:6px 10px; border-radius:6px; border:1px solid #475569; background:#0f172a; color:#f8fafc;">
        <option value="default" selected>Default Twilio &lt;Say&gt; (Trial-safe)</option>
        <option value="polly">Amazon Polly (Polly.Joanna)</option>
        <option value="kopichat">KopiChat Prod (Google.en-SG-Standard-A — needs paid Twilio)</option>
      </select>
    </div>
    <div class="row">
      <label style="margin:0; display:flex; align-items:center; gap:6px; cursor:pointer;">
        <input id="includeStatus" type="checkbox" />
        Request StatusCallback events (leave unchecked on Twilio Trial)
      </label>
    </div>
    <div class="row">
      <button id="dialBtn" onclick="dial()">Place Phase 2 Test Call</button>
    </div>
    <div id="dialStatus"></div>
  </div>

  <div class="card">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
      <strong>Live Webhook Events</strong>
      <span class="ts" id="pollNote">auto-refreshing every 1.5s</span>
    </div>
    <div id="events">No events yet. Place a test call above!</div>
  </div>

  <script>
    async function dial() {
      const btn = document.getElementById('dialBtn');
      const status = document.getElementById('dialStatus');
      const publicUrl = document.getElementById('tunnelUrl').value.trim();
      const customMessage = document.getElementById('customMessage').value.trim();
      const includeStatusCallback = document.getElementById('includeStatus').checked;
      const voiceMode = document.getElementById('voiceMode').value;
      if (!publicUrl) {
        status.innerHTML = '<span class="badge err">Enter your https://*.trycloudflare.com URL first.</span>';
        return;
      }
      btn.disabled = true;
      status.textContent = 'Placing call via Twilio...';
      try {
        const res = await fetch('/api/dial', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ publicUrl, includeStatusCallback, voiceMode, customMessage }),
        });
        const data = await res.json();
        if (!res.ok) {
          let extra = '';
          if (data.trialParamBlocked) {
            extra = ' — Uncheck "Request StatusCallback events" above and try again.';
          }
          status.innerHTML = '<span class="badge err">Failed</span> ' + (data.error || 'Unknown error') + extra;
        } else {
          status.innerHTML = '<span class="badge ok">Dialing ' + data.toMasked + '</span> Call SID: <code>' + data.providerCallId + '</code>';
        }
      } catch (e) {
        status.innerHTML = '<span class="badge err">Error</span> ' + e.message;
      } finally {
        btn.disabled = false;
        refreshEvents();
      }
    }

    async function refreshEvents() {
      try {
        const res = await fetch('/events');
        const list = await res.json();
        const el = document.getElementById('events');
        if (!list.length) return;
        el.innerHTML = list.map((e) => {
          const badge = e.signature === 'valid'
            ? '<span class="badge ok">sig valid</span>'
            : e.signature === 'invalid'
              ? '<span class="badge err">sig invalid</span>'
              : e.signature === 'skipped'
                ? '<span class="badge warn">sig skipped</span>'
                : '';
          return '<div class="event"><div class="ts">' + e.at + ' · <strong>' + e.type + '</strong> ' + badge + '</div><div>' + e.summary + '</div></div>';
        }).join('');
      } catch {}
    }
    setInterval(refreshEvents, 1500);
    refreshEvents();
  </script>
</body>
</html>`;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  const sendJson = (status, data) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };

  try {
    if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
      return sendJson(200, { ok: true, phase: 2, authTokenConfigured: Boolean(config.authToken) });
    }

    // Twilio TwiML endpoint (publicly reachable via tunnel)
    if ((method === 'POST' || method === 'GET') && pathname === '/twiml') {
      const raw = method === 'POST' ? await readBody(req) : '';
      const params = method === 'POST' ? Object.fromEntries(new URLSearchParams(raw)) : {};
      const sig = method === 'POST' ? verifyRequestSignature(req, params) : { status: 'skipped' };

      if (sig.status === 'invalid') {
        pushEvent({ type: 'twiml', signature: 'invalid', summary: `Rejected /twiml (invalid signature for ${sig.urlChecked})` });
        return sendJson(403, { error: 'Invalid Twilio signature' });
      }

      const residentId = url.searchParams.get('residentId') || 'phase2-local-test';
      const callId = url.searchParams.get('callId') || `phase2-${Date.now()}`;
      const voiceMode = url.searchParams.get('voiceMode') || 'default';
      const xml = buildGreetingTwiml({ residentId, callId, voiceMode });

      pushEvent({
        type: 'twiml',
        signature: sig.status,
        callSid: params.CallSid || null,
        summary: `Twilio fetched /twiml (CallSid=${params.CallSid || 'n/a'}, voiceMode=${voiceMode}) -> returned KopiChat greeting`,
      });
      res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8' });
      return res.end(xml);
    }

    // Twilio call status callback endpoint (publicly reachable via tunnel)
    if (method === 'POST' && pathname === '/twilio/status') {
      const raw = await readBody(req);
      const params = Object.fromEntries(new URLSearchParams(raw));
      const sig = verifyRequestSignature(req, params);

      if (sig.status === 'invalid') {
        pushEvent({ type: 'status', signature: 'invalid', summary: `Rejected /twilio/status (invalid signature for ${sig.urlChecked})` });
        return sendJson(403, { error: 'Invalid Twilio signature' });
      }

      const duration = params.CallDuration ? `, duration=${params.CallDuration}s` : '';
      pushEvent({
        type: 'status',
        signature: sig.status,
        callSid: params.CallSid || null,
        callStatus: params.CallStatus || 'unknown',
        summary: `CallSid=${params.CallSid || 'n/a'} status=${params.CallStatus || 'unknown'}${duration}`,
      });
      res.writeHead(204);
      return res.end();
    }

    // Localhost-only routes (blocked over public tunnel)
    if (!isDirectLocalhost(req)) {
      return sendJson(404, { error: 'Not found' });
    }

    if (method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(renderConsoleHtml());
    }

    if (method === 'GET' && pathname === '/events') {
      return sendJson(200, events);
    }

    if (method === 'POST' && pathname === '/api/dial') {
      const raw = await readBody(req);
      const body = JSON.parse(raw || '{}');
      try {
        const result = await placePhase2Call(body.publicUrl, {
          includeStatusCallback: body.includeStatusCallback !== false,
          voiceMode: body.voiceMode || 'default',
          customMessage: typeof body.customMessage === 'string' ? body.customMessage : '',
        });
        pushEvent({
          type: 'dial',
          summary: `Placed outbound call to ${result.toMasked} CallSid=${result.providerCallId} (StatusCallback=${result.statusUrl ? 'on' : 'off'})`,
        });
        return sendJson(200, result);
      } catch (err) {
        pushEvent({ type: 'dial-error', summary: err.message });
        return sendJson(err.status || 400, { error: err.message, trialParamBlocked: Boolean(err.trialParamBlocked) });
      }
    }

    return sendJson(404, { error: 'Not found' });
  } catch (err) {
    console.error('Request error:', err);
    return sendJson(500, { error: 'Internal server error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log('=== KopiChat Phase 2: Local TwiML & Webhook Server ===');
  console.log(`Local Console : http://${HOST}:${PORT}`);
  console.log(`Health Check  : http://${HOST}:${PORT}/health`);
  console.log(`From -> To    : ${maskPhone(config.from)} -> ${maskPhone(config.to)}`);
  console.log(
    `Signature chk : ${config.authToken ? 'ENABLED (TWILIO_AUTH_TOKEN set)' : 'SKIPPED (add TWILIO_AUTH_TOKEN to test-phases/.env.local to verify)'}`,
  );
  console.log('\nNext step — expose this server with Cloudflare Quick Tunnel:');
  console.log(`  cloudflared tunnel --url http://${HOST}:${PORT}`);
});
