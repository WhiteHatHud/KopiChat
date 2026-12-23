#!/usr/bin/env node
// Command-line face of infra/streamDeploy.mjs for the deploy scripts. Read-only: it prints and exits.
//
//   gate-a-static                      A1, A5 from the environment (gateway script)
//   gate-a-telephony                   pin and call-queue knobs from the environment (telephony script)
//   url <projectNumber> [region]       A2, A3: prints the one stream URL, or refuses
//   gate-b <gateway.json> <telephony.json> [queue.json]
//                                      B1 to B4 over saved `describe` output; expected values come from
//                                      STREAM_SIGNATURE_FORMS, TWILIO_AUTH_TOKEN_SECRET_VERSION,
//                                      TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION, GATE_B_DRILL=1 and, when set,
//                                      EXPECTED_STREAM_URL (both services must carry exactly that URL)
//   gate-b-gateway <gateway.json>      the gateway-side part of B1 to B3, read before telephony is attached; needs
//                                      EXPECTED_STREAM_URL (the derived URL) and requires PUBLIC_STREAM_URL to equal it exactly
//   serving-revisions <gateway.json> <telephony.json>
//                                      prints `<gateway revision>:<telephony revision>` (the one revision serving all
//                                      traffic on each), or refuses when either is not a single 100% serving revision
//   render <kind> [NAME=value ...]     the complete, validated --set-env-vars / --set-secrets string, on stdout:
//                                      gateway-env | gateway-secrets | telephony-env | telephony-secrets,
//                                      and `render telephony-attach <streamUrl>`. Refuses, naming variables only.
//
// Output is written and the exit code set with `process.exitCode`; nothing here calls the exit function, which on Node 26
// can drop output that was just written to a pipe.
import { readFileSync } from 'node:fs';
import {
  evaluateGateB,
  formatGateB,
  gateAStatic,
  gateATelephony,
  gateAUrl,
  renderGatewayEnv,
  renderGatewaySecrets,
  renderTelephonyAttach,
  renderTelephonyEnv,
  renderTelephonySecrets,
  servingRevisions,
} from './streamDeploy.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const env = process.env;

/** Thrown to end the run with an exit code once the message is written; caught once, at the bottom. */
class Stop extends Error {
  constructor(code) {
    super('stop');
    this.code = code;
  }
}

function refuse(errors) {
  process.stderr.write(`Gate A failed, nothing was changed:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`);
  throw new Stop(1);
}

function main() {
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
        throw new Stop(2);
      }
    };
    const [g, t, q] = rest;
    if (!g || !t) {
      process.stderr.write('usage: gate-b <gateway.json> <telephony.json> [queue.json]\n');
      throw new Stop(2);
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
        ...(env.EXPECTED_STREAM_URL ? { streamUrl: env.EXPECTED_STREAM_URL } : {}),
      },
    });
    process.stdout.write(formatGateB(result));
    if (!result.ok) throw new Stop(1);
    break;
  }
  case 'gate-b-gateway': {
    const [g] = rest;
    if (!g) {
      process.stderr.write('usage: gate-b-gateway <gateway.json>\n');
      throw new Stop(2);
    }
    if (!env.EXPECTED_STREAM_URL) {
      process.stderr.write('Gate B (gateway side) not evaluated: EXPECTED_STREAM_URL (the derived stream URL) is required\n');
      throw new Stop(2);
    }
    let gateway;
    try {
      gateway = JSON.parse(readFileSync(g, 'utf8'));
    } catch {
      process.stderr.write('Gate B (gateway side) not evaluated: the describe document could not be read\n');
      throw new Stop(2);
    }
    const result = evaluateGateB({
      gateway,
      expected: {
        forms: env.STREAM_SIGNATURE_FORMS ?? '',
        tokenVersion: env.TWILIO_AUTH_TOKEN_SECRET_VERSION ?? '',
        ...(env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION ? { nextVersion: env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION } : {}),
        gatewayOnly: true,
        streamUrl: env.EXPECTED_STREAM_URL,
      },
    });
    process.stdout.write(formatGateB(result));
    if (!result.ok) throw new Stop(1);
    break;
  }
  case 'serving-revisions': {
    const read = (p) => {
      try {
        return JSON.parse(readFileSync(p, 'utf8'));
      } catch {
        process.stderr.write('Serving revisions not read: a describe document could not be read\n');
        throw new Stop(2);
      }
    };
    const [g, t] = rest;
    if (!g || !t) {
      process.stderr.write('usage: serving-revisions <gateway.json> <telephony.json>\n');
      throw new Stop(2);
    }
    const { errors, gateway, telephony } = servingRevisions(read(g), read(t));
    if (errors.length) {
      process.stderr.write(`No single serving revision (${errors.join(', ')}); nothing was enabled\n`);
      throw new Stop(1);
    }
    process.stdout.write(`${gateway}:${telephony}`);
    break;
  }
  case 'render': {
    const [kind, ...items] = rest;
    const refuseRender = (errors) => {
      process.stderr.write(`Deploy refused, nothing was changed:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`);
      throw new Stop(1);
    };
    let result;
    if (kind === 'telephony-attach') {
      result = renderTelephonyAttach(items[0]);
    } else {
      // Items the script derived, as NAME=value arguments (no shell parsing of the value, one argument each).
      const derived = Object.create(null);
      const dup = [];
      for (const item of items) {
        const eq = item.indexOf('=');
        if (eq < 1) refuseRender(['a derived item is not of the form NAME=value']);
        const name = item.slice(0, eq);
        if (name in derived) dup.push(`${name} was given twice`);
        derived[name] = item.slice(eq + 1);
      }
      if (dup.length) refuseRender(dup);
      if (kind === 'gateway-env') result = renderGatewayEnv(env, derived);
      else if (kind === 'gateway-secrets') result = renderGatewaySecrets(env);
      else if (kind === 'telephony-env') result = renderTelephonyEnv(env, derived);
      else if (kind === 'telephony-secrets') result = renderTelephonySecrets(env);
      else refuseRender(['unknown render kind']);
    }
    if (result.errors.length) refuseRender(result.errors);
    process.stdout.write(result.rendered);
    break;
  }
  default:
    process.stderr.write('usage: stream-config.mjs gate-a-static | gate-a-telephony | url <projectNumber> [region] | gate-b ... | gate-b-gateway <gateway.json> | serving-revisions <gateway.json> <telephony.json> | render <kind> ...\n');
    throw new Stop(2);
}
}

try {
  main();
} catch (e) {
  if (!(e instanceof Stop)) throw e;
  process.exitCode = e.code;
}
