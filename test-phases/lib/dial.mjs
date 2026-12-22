// The four places the test-phases scripts place a real call, as import-safe entry points (plan 8.2
// items 2 and 6). Each takes everything as an argument, reads no environment, file or credential,
// and sends the destination it checked: `to` goes through `guardedDial` and the request or
// `placeCall` argument is built from the checked value only.

import { guardedDial } from './destinationGuard.mjs';

const DEFAULT_API_BASE = 'https://api.twilio.com';
const DEFAULT_STATUS_EVENTS = ['initiated', 'ringing', 'answered', 'completed'];

/**
 * @param {{ fetch: typeof fetch, apiBaseUrl?: string, accountSid: string, authHeader: string, to: string, from: string,
 *   url?: string, twiml?: string, statusCallback?: string, statusCallbackEvents?: string[], timeoutMs?: number, allowlist: unknown }} a
 */
async function postCall(a) {
  // Copy once: nothing the caller does to its object after this point can change the request.
  const { fetch: doFetch, apiBaseUrl, accountSid, authHeader, from, url, twiml, statusCallback, statusCallbackEvents, timeoutMs } = a;
  const { to, allowlist } = a;
  if (Boolean(url) === Boolean(twiml)) throw new TypeError('give exactly one of url and twiml');
  return guardedDial(to, allowlist, async (checkedTo) => {
    const body = new URLSearchParams({ To: checkedTo, From: from });
    if (url) body.set('Url', url);
    else body.set('Twiml', /** @type {string} */ (twiml));
    if (statusCallback) {
      body.set('StatusCallback', statusCallback);
      body.set('StatusCallbackMethod', 'POST');
      for (const ev of statusCallbackEvents ?? DEFAULT_STATUS_EVENTS) body.append('StatusCallbackEvent', ev);
    }
    const res = await doFetch(`${apiBaseUrl ?? DEFAULT_API_BASE}/2010-04-01/Accounts/${accountSid}/Calls.json`, {
      method: 'POST',
      headers: { authorization: authHeader, 'content-type': 'application/x-www-form-urlencoded' },
      body,
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  });
}

/** phase1-ring-test.mjs `--minimal` and `--demo-url`. */
export function dialPhase1Minimal(args) {
  return postCall(args);
}

/** phase1-ring-test.mjs default branch, through the real `TwilioVoiceClient`. */
export function dialPhase1Client(args) {
  const { client, to, from, twiml, allowlist, ringTimeoutSec, maxCallSec } = args;
  return guardedDial(to, allowlist, (checkedTo) =>
    client.placeCall({ to: checkedTo, from, twiml, ringTimeoutSec: ringTimeoutSec ?? 30, maxCallSec: maxCallSec ?? 120 }),
  );
}

/** phase2-webhook-test.mjs `placePhase2Call`. */
export function dialPhase2(args) {
  return postCall(args);
}

/** phase3-voice-test.mjs `POST /api/dial`. */
export function dialPhase3(args) {
  return postCall(args);
}
