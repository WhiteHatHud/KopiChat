#!/usr/bin/env node
// Command-line face of infra/streamDeploy.mjs for the deploy scripts. Read-only: it prints and exits.
//
//   gate-a-static                      A1, A5 from the environment (gateway script)
//   gate-a-telephony                   pin and call-queue knobs from the environment (telephony script)
//   url <projectNumber> [region]       A2, A3: prints the one stream URL, or refuses
//   gate-b <gateway.json> <telephony.json> [queue.json]
//                                      B1 to B4 over saved `describe` output; expected values come from
//                                      STREAM_SIGNATURE_FORMS, TWILIO_AUTH_TOKEN_SECRET_VERSION,
//                                      TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION and GATE_B_DRILL=1
import { readFileSync } from 'node:fs';
import { evaluateGateB, formatGateB, gateAStatic, gateATelephony, gateAUrl } from './streamDeploy.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const env = process.env;

function refuse(errors) {
  process.stderr.write(`Gate A failed, nothing was changed:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`);
  process.exit(1);
}

switch (cmd) {
  case 'gate-a-static': {
    const { errors } = gateAStatic(env);
    if (errors.length) refuse(errors);
    break;
  }
  case 'gate-a-telephony': {
    const { errors } = gateATelephony(env);
    if (errors.length) refuse(errors);
    break;
  }
  case 'url': {
    const { errors, url } = gateAUrl(env, rest[0], rest[1]);
    if (errors.length) refuse(errors);
    process.stdout.write(url);
    break;
  }
  case 'gate-b': {
    // A parse error can quote the text it failed on, and these documents hold a phone number: say nothing of it.
    const read = (p) => {
      try {
        return JSON.parse(readFileSync(p, 'utf8'));
      } catch {
        process.stderr.write('Gate B not evaluated: a describe document could not be read\n');
        process.exit(2);
      }
    };
    const [g, t, q] = rest;
    if (!g || !t) {
      process.stderr.write('usage: gate-b <gateway.json> <telephony.json> [queue.json]\n');
      process.exit(2);
    }
    const result = evaluateGateB({
      gateway: read(g),
      telephony: read(t),
      ...(q ? { callQueue: read(q) } : {}),
      expected: {
        forms: env.STREAM_SIGNATURE_FORMS ?? '',
        tokenVersion: env.TWILIO_AUTH_TOKEN_SECRET_VERSION ?? '',
        ...(env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION ? { nextVersion: env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION } : {}),
        drill: env.GATE_B_DRILL === '1',
      },
    });
    process.stdout.write(formatGateB(result));
    process.exit(result.ok ? 0 : 1);
    break;
  }
  default:
    process.stderr.write('usage: stream-config.mjs gate-a-static | gate-a-telephony | url <projectNumber> [region] | gate-b ...\n');
    process.exit(2);
}
