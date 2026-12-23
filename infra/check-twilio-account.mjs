#!/usr/bin/env node
// OWNER-RUN, REAL CREDENTIALS, REAL TWILIO REST READS (plan 3.7 A4). Needs separate owner approval;
// nothing in the repository runs it. Reads three values (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN,
// TWILIO_API_KEY_SID, one KEY=value per line) from a mode-600 file or from stdin, never from the
// command line, and prints only HTTP status codes and match booleans.
//
//   node infra/check-twilio-account.mjs --file ~/kopichat-a4.env     (mode 600)
//   node infra/check-twilio-account.mjs --stdin < ~/kopichat-a4.env
//   add --keys-via=iam to check key membership in the account's key list instead
//
// A pass says nothing about the pinned secret version unless the token IS that version. Build the input
// from Secret Manager at the versions being deployed, straight into the pipe (nothing on disk or argv):
//   { printf 'TWILIO_ACCOUNT_SID=';  gcloud secrets versions access <K> --secret twilio-account-sid  --project <P>
//     printf '\nTWILIO_AUTH_TOKEN='; gcloud secrets versions access <N> --secret twilio-auth-token   --project <P>
//     printf '\nTWILIO_API_KEY_SID='; gcloud secrets versions access <K> --secret twilio-api-key-sid  --project <P>
//     printf '\n'; } | node infra/check-twilio-account.mjs --stdin
// where <N> is TWILIO_AUTH_TOKEN_SECRET_VERSION and <K> the version those other two secrets mount.
import { readFileSync } from 'node:fs';
import { formatAccountReport, parseCredentials, readCredentialFile, runAccountCheck } from './twilioAccountCheck.mjs';

// No explicit exit call: on Node 26 it can drop output just written to a pipe. `fail` throws, and the one catch at the bottom
// sets process.exitCode.
class Stop extends Error {
  constructor(code) {
    super('stop');
    this.code = code;
  }
}
function fail(message) {
  process.stderr.write(`A4 not run: ${message}\n`);
  throw new Stop(2);
}

async function main() {
const args = process.argv.slice(2);
let file;
let useStdin = false;
let keysVia = 'v2010';
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--stdin') useStdin = true;
  else if (a === '--file' && i + 1 < args.length) file = args[++i];
  else if (a === '--keys-via=iam') keysVia = 'iam';
  else if (a === '--keys-via=v2010') keysVia = 'v2010';
  // Anything else is refused without being echoed: an argument could be a credential someone put on the command line.
  else fail('usage: --file <mode-600 file> | --stdin, optionally --keys-via=iam. Credentials are never arguments.');
}
if (Boolean(file) === useStdin) fail('give exactly one of --file and --stdin');

let creds;
try {
  creds = file ? readCredentialFile(file) : parseCredentials(readFileSync(0, 'utf8'));
} catch (e) {
  fail(e instanceof Error ? e.message : 'unreadable credentials');
}
let report;
try {
  report = await runAccountCheck({ fetch, ...creds, keysVia });
} catch (e) {
  fail(e instanceof Error ? e.message : 'check failed');
}
process.stdout.write(formatAccountReport(report));
// A negative report is a result (exit 1), not a failure to run (exit 2).
if (!report.ok) throw new Stop(1);
}

try {
  await main();
} catch (e) {
  if (!(e instanceof Stop)) throw e;
  process.exitCode = e.code;
}
