// A4 of plan 3.7: do the signing token and the dialling API key belong to the same Twilio account?
// Two read-only GETs, both authenticated with the Account SID and Auth Token (never with the API key,
// and a Standard key could not read these resources anyway). The owner runs this from their own shell
// (infra/check-twilio-account.mjs); nothing here runs on its own. It prints only HTTP status codes
// and match booleans: response bodies are compared in memory and dropped.

import { fstatSync, openSync, closeSync, readFileSync } from 'node:fs';

const ACCOUNT_SID = /^AC[0-9a-fA-F]{32}$/;
const KEY_SID = /^SK[0-9a-fA-F]{32}$/;
const API = 'https://api.twilio.com';
const IAM = 'https://iam.twilio.com';
const NAMES = { TWILIO_ACCOUNT_SID: 'accountSid', TWILIO_AUTH_TOKEN: 'authToken', TWILIO_API_KEY_SID: 'keySid' };

/** `KEY=value` lines for exactly the three names. No error carries a line or a value. */
export function parseCredentials(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) throw new Error('the credentials input has a malformed line');
    const field = NAMES[line.slice(0, eq).trim()];
    if (!field) throw new Error('the credentials input has an unknown name');
    const value = line.slice(eq + 1).trim();
    if (value === '') throw new Error('the credentials input has an empty value');
    out[field] = value;
  }
  for (const field of Object.values(NAMES)) if (!out[field]) throw new Error('the credentials input is missing a required name');
  return out;
}

/** Reads a credentials file only when it is mode 600 and owned by the caller. Checked on the open descriptor. */
export function readCredentialFile(path) {
  const fd = openSync(path, 'r');
  try {
    const st = fstatSync(fd);
    if ((st.mode & 0o777) !== 0o600) throw new Error('the credentials file must be mode 600');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error('the credentials file must be owned by the caller');
    return parseCredentials(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

async function get(fetchFn, url, authorization) {
  try {
    const res = await fetchFn(url, { method: 'GET', headers: { authorization, accept: 'application/json' } });
    let body;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  } catch {
    // The error text can carry the request; none of it is kept.
    return { status: 0, body: undefined };
  }
}

/**
 * @param {{ fetch: typeof fetch, accountSid: string, authToken: string, keySid: string, keysVia?: 'v2010' | 'iam' }} a
 * @returns {Promise<{ a4a: { status: number, match: boolean }, a4b: { status: number, match: boolean }, ok: boolean }>}
 */
export async function runAccountCheck(a) {
  const { fetch: fetchFn, accountSid, authToken, keySid, keysVia = 'v2010' } = a;
  if (!ACCOUNT_SID.test(accountSid ?? '')) throw new Error('TWILIO_ACCOUNT_SID is not an Account SID');
  if (!KEY_SID.test(keySid ?? '')) throw new Error('TWILIO_API_KEY_SID is not an API key SID');
  if (!authToken) throw new Error('TWILIO_AUTH_TOKEN is empty');
  const authorization = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;

  // A4a: the token belongs to the account.
  const account = await get(fetchFn, `${API}/2010-04-01/Accounts/${accountSid}.json`, authorization);
  const a4a = { status: account.status, match: account.status === 200 && account.body?.sid === accountSid };

  // A4b: the dialling key belongs to that account. Membership only; the key's secret is proved by the dial.
  let a4b;
  if (keysVia === 'iam') {
    let url = `${IAM}/v1/Keys?AccountSid=${accountSid}`;
    let status = 0;
    let found = false;
    for (let page = 0; page < 50 && url && !found; page++) {
      const r = await get(fetchFn, url, authorization);
      status = r.status;
      if (r.status !== 200) break;
      found = Array.isArray(r.body?.keys) && r.body.keys.some((k) => k?.sid === keySid);
      const next = r.body?.meta?.next_page_url;
      // The credentials are never sent anywhere but the one host the first request went to.
      url = typeof next === 'string' && next.startsWith(`${IAM}/`) ? next : '';
    }
    a4b = { status, match: found };
  } else {
    const key = await get(fetchFn, `${API}/2010-04-01/Accounts/${accountSid}/Keys/${keySid}.json`, authorization);
    a4b = { status: key.status, match: key.status === 200 && key.body?.sid === keySid };
  }
  return { a4a, a4b, ok: a4a.match && a4b.match };
}

export function formatAccountReport(r) {
  return `A4a status=${r.a4a.status} match=${r.a4a.match}\nA4b status=${r.a4b.status} match=${r.a4b.match}\nA4 ${r.ok ? 'pass' : 'fail'}\n`;
}
