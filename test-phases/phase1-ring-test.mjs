#!/usr/bin/env node
/**
 * Phase 1: Outbound Ring & Greeting Test
 *
 * Uses KopiChat's real TwilioVoiceClient and renderCheckInTwiml (from services/telephony)
 * to dial a phone number and play the built-in Singapore English check-in test greeting.
 *
 * Usage:
 *   node test-phases/phase1-ring-test.mjs --dry-run
 *   node test-phases/phase1-ring-test.mjs
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const envFile = resolve(__dirname, '.env.local');
const telephonyModulePath = resolve(repoRoot, 'services/telephony/dist/twilio.js');

const dryRun = process.argv.includes('--dry-run');
const minimal = process.argv.includes('--minimal');
const demoUrl = process.argv.includes('--demo-url');

// Load test-phases/.env.local if present (does not overwrite already-exported shell vars).
if (existsSync(envFile)) {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envFile);
  } else {
    console.error('Node.js >= 22.12 is required (or pass --env-file=test-phases/.env.local).');
    process.exit(1);
  }
}

if (!existsSync(telephonyModulePath)) {
  console.error('Missing built telephony service at services/telephony/dist/twilio.js');
  console.error('Run `npm ci && npm run build` from the repo root first.');
  process.exit(1);
}

const { TwilioVoiceClient, TelephonyError, renderCheckInTwiml } = await import(
  pathToFileURL(telephonyModulePath).href
);

// The dial itself goes through the destination guard (plan 8.2): TEST_DESTINATION_ALLOWLIST must list
// TEST_CALL_TO or the call is refused before any request leaves this machine.
const { DestinationGuardError } = await import('./lib/destinationGuard.mjs');
const { dialPhase1Client, dialPhase1Minimal } = await import('./lib/dial.mjs');
const { phase1ClientDialArgs, phase1MinimalDialArgs } = await import('./lib/dialArgs.mjs');

const E164 = /^\+[1-9]\d{7,14}$/;

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value || value.includes('xxxx') || value.includes('your_')) {
    throw new Error(`Missing or placeholder value for ${name}. Check test-phases/.env.local.`);
  }
  return value;
}

function maskPhone(phone) {
  return phone.length > 6 ? `${phone.slice(0, 4)}****${phone.slice(-2)}` : '****';
}

let config;
try {
  const accountSid = requireEnv('TWILIO_ACCOUNT_SID');
  if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid)) {
    throw new Error('TWILIO_ACCOUNT_SID must start with AC followed by 32 hex characters.');
  }

  const apiKeySid = requireEnv('TWILIO_API_KEY_SID');
  if (!/^SK[0-9a-fA-F]{32}$/.test(apiKeySid)) {
    throw new Error('TWILIO_API_KEY_SID must start with SK followed by 32 hex characters.');
  }

  const apiKeySecret = requireEnv('TWILIO_API_KEY_SECRET');
  const from = requireEnv('TWILIO_VOICE_FROM');
  if (!E164.test(from)) {
    throw new Error('TWILIO_VOICE_FROM must be in E.164 format (e.g. +17372508034 or +65XXXXXXXX).');
  }

  const to = requireEnv('TEST_CALL_TO');
  if (!E164.test(to)) {
    throw new Error('TEST_CALL_TO must be in E.164 format (e.g. +6591234567).');
  }
  if (to === from) {
    throw new Error(
      'TEST_CALL_TO is the same as TWILIO_VOICE_FROM. Set TEST_CALL_TO to your personal phone number (verified in Twilio Verified Caller IDs for trial accounts).',
    );
  }

  config = {
    accountSid,
    apiKeySid,
    apiKeySecret,
    from,
    to,
    preferredName: process.env.TEST_PREFERRED_NAME?.trim() || 'Friend',
    sayVoice: process.env.SAY_VOICE?.trim() || 'Google.en-SG-Standard-A',
    apiBaseUrl: (process.env.TWILIO_API_BASE_URL?.trim() || 'https://api.twilio.com').replace(/\/+$/, ''),
    // Raw text; the guard parses it at the dial and refuses when it is missing or malformed.
    allowlist: process.env.TEST_DESTINATION_ALLOWLIST?.trim() || undefined,
  };
} catch (err) {
  console.error(`Configuration error: ${err.message}`);
  console.error('\nSetup:');
  console.error('  cp test-phases/phase1.env.example test-phases/.env.local');
  console.error('  # Fill in your Twilio credentials & TEST_CALL_TO, then re-run.');
  process.exit(1);
}

const twiml = renderCheckInTwiml({
  residentId: 'phase1-local-test',
  callId: `phase1-${Date.now()}`,
  preferredName: config.preferredName,
  sayVoice: config.sayVoice,
});

console.log('=== KopiChat Phase 1: Outbound Ring & Greeting Test ===');
console.log(`Account SID : ${config.accountSid}`);
console.log(`API Key SID : ${config.apiKeySid}`);
console.log(`From        : ${maskPhone(config.from)}`);
console.log(`To          : ${maskPhone(config.to)}`);
console.log(`Voice       : ${config.sayVoice}`);
console.log(`TwiML       : ${twiml}`);

if (dryRun) {
  console.log('\n[DRY RUN] Config and TwiML look valid. Remove --dry-run to place the real call.');
  process.exit(0);
}

console.log('\nPlacing outbound call via Twilio...');

if (minimal || demoUrl) {
  const mode = demoUrl ? 'demo-url (To, From, Url)' : 'minimal (To, From, Twiml — no Timeout/TimeLimit)';
  console.log(`Mode        : ${mode}`);
  let res;
  try {
    res = await dialPhase1Minimal(phase1MinimalDialArgs({ fetch, config, demoUrl, twiml }));
  } catch (err) {
    if (err instanceof DestinationGuardError) {
      console.error(`\nRefused, no request was sent: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
  const json = res.json;
  if (res.ok && json.sid) {
    console.log('\nSUCCESS! Twilio accepted the call.');
    console.log(`Twilio Call SID: ${json.sid}`);
    console.log('Your phone should ring shortly.');
    process.exit(0);
  }
  console.error(`\nCall failed: Twilio ${res.status}: ${json.message ?? 'unknown error'}`);
  if (json.code !== undefined) console.error(`Twilio error code: ${json.code}`);
  if (!demoUrl && res.status === 400) {
    console.error('Hint: Try `node test-phases/phase1-ring-test.mjs --demo-url` to check if your trial account blocks inline Twiml.');
  }
  process.exit(1);
}

const client = new TwilioVoiceClient({
  accountSid: config.accountSid,
  apiKeySid: config.apiKeySid,
  apiKeySecret: config.apiKeySecret,
  apiBaseUrl: config.apiBaseUrl,
});

try {
  const { providerCallId } = await dialPhase1Client(phase1ClientDialArgs({ client, config, twiml }));
  console.log(`\nSUCCESS! Twilio accepted the call.`);
  console.log(`Twilio Call SID: ${providerCallId}`);
  console.log('Your phone should ring shortly. Answer to hear KopiChat speak its test greeting.');
} catch (err) {
  console.error(`\nCall failed: ${err.message}`);
  if (err instanceof TelephonyError && err.code) {
    console.error(`Twilio error code: ${err.code}`);
    if (err.code === '21215') {
      console.error('Hint: Enable Singapore (+65) in Twilio Console -> Voice -> Settings -> Geo Permissions.');
    } else if (err.code === '21219') {
      console.error('Hint: On a Twilio Trial account, verify TEST_CALL_TO under Phone Numbers -> Verified Caller IDs.');
    } else if (err.code === '20003') {
      console.error('Hint: Check TWILIO_ACCOUNT_SID, TWILIO_API_KEY_SID, and TWILIO_API_KEY_SECRET.');
    } else if (err.code === '21212' || err.code === '21606') {
      console.error('Hint: Verify TWILIO_VOICE_FROM is a voice-capable number owned by your Twilio account.');
    } else if (err.message.includes('trial accounts have limited parameter access')) {
      console.error('Hint: Your Twilio Trial account rejected one of the call parameters (likely Timeout/TimeLimit or inline Twiml).');
      console.error('  1) Test without Timeout/TimeLimit: node test-phases/phase1-ring-test.mjs --minimal');
      console.error('  2) Test with Twilio demo URL:      node test-phases/phase1-ring-test.mjs --demo-url');
    }
  }
  process.exit(1);
}
