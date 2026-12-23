// How each test-phases script turns its own loaded config into the arguments of its guarded dial entry
// point (test-phases/lib/dial.mjs). Import-safe: no environment, file or credential is read here, and
// nothing is dialled. The scripts call these with their own config, and the tests call the same
// functions, so what a test drives is what the script runs (plan 8.2 items 6 and 7).
//
// `allowlist` is the raw TEST_DESTINATION_ALLOWLIST text exactly as the script loaded it. It is never
// defaulted here: a missing or malformed list makes the dial refuse.

const DEMO_URL = 'https://demo.twilio.com/docs/voice.xml';
const PHASE_TIMEOUT_MS = 15_000;

/** @param {{ apiKeySid: string, apiKeySecret: string }} c */
function authHeader(c) {
  return `Basic ${Buffer.from(`${c.apiKeySid}:${c.apiKeySecret}`).toString('base64')}`;
}

/** phase1-ring-test.mjs `--minimal` and `--demo-url` (no abort signal, as before). */
export function phase1MinimalDialArgs({ fetch, config, demoUrl, twiml }) {
  return {
    fetch,
    apiBaseUrl: config.apiBaseUrl,
    accountSid: config.accountSid,
    authHeader: authHeader(config),
    to: config.to,
    from: config.from,
    ...(demoUrl ? { url: DEMO_URL } : { twiml }),
    allowlist: config.allowlist,
  };
}

/** phase1-ring-test.mjs default branch. */
export function phase1ClientDialArgs({ client, config, twiml }) {
  return { client, to: config.to, from: config.from, twiml, allowlist: config.allowlist, ringTimeoutSec: 30, maxCallSec: 120 };
}

/** phase2-webhook-test.mjs `placePhase2Call`. `statusUrl` undefined means no status callback. */
export function phase2DialArgs({ fetch, cfg, twimlUrl, statusUrl }) {
  return {
    fetch,
    apiBaseUrl: cfg.apiBaseUrl,
    accountSid: cfg.accountSid,
    authHeader: authHeader(cfg),
    to: cfg.to,
    from: cfg.from,
    url: twimlUrl,
    ...(statusUrl ? { statusCallback: statusUrl } : {}),
    timeoutMs: PHASE_TIMEOUT_MS,
    allowlist: cfg.allowlist,
  };
}

/** phase3-voice-test.mjs `POST /api/dial`. */
export function phase3DialArgs({ fetch, cfg, twimlUrl }) {
  return {
    fetch,
    apiBaseUrl: cfg.apiBaseUrl,
    accountSid: cfg.accountSid,
    authHeader: authHeader(cfg),
    to: cfg.to,
    from: cfg.from,
    url: twimlUrl,
    timeoutMs: PHASE_TIMEOUT_MS,
    allowlist: cfg.allowlist,
  };
}
