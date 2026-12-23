import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readGatewayConfig } from '../../services/voice-gateway/src/config.js';
import { REPO, envObject, flagValue, isMutating, makeSandbox, type Call } from './stubs.js';

// Nothing here reaches gcloud, curl or any service: the scripts run under `env -i` with stub executables first on PATH.

const PN = '123456789012';
const GATEWAY_URL = `wss://kopichat-voice-gateway-${PN}.us-central1.run.app/twilio/stream`;
const BASE = {
  PROJECT_ID: 'demo-project',
  RECORDINGS_BUCKET: 'demo-recordings',
  TWILIO_VOICE_FROM: '+6500000000',
  STREAM_SIGNATURE_MODE: 'enforce',
  STREAM_SIGNATURE_FORMS: 'wss+wss_slash',
  TWILIO_AUTH_TOKEN_SECRET_VERSION: '3',
};
const GATEWAY = 'infra/deploy-voice-gateway.sh';
const TELEPHONY = 'infra/deploy-telephony.sh';

const deployCall = (calls: Call[], service: string) =>
  calls.find((c) => c.argv[0] === 'run' && c.argv[1] === 'deploy' && c.argv[2] === service);
const telephonyUpdate = (calls: Call[]) =>
  calls.find((c) => c.argv[0] === 'run' && c.argv[1] === 'services' && c.argv[2] === 'update' && c.argv[3] === 'kopichat-telephony');
const queueCall = (calls: Call[]) =>
  calls.find((c) => c.argv[0] === 'tasks' && c.argv[1] === 'queues' && ['create', 'update'].includes(c.argv[2]!) && c.argv[3] === 'outbound-calls');

describe('deploy-voice-gateway.sh: Gate A runs before any change', () => {
  const refused: Array<[string, Record<string, string | undefined>, RegExp]> = [
    ['no mode', { STREAM_SIGNATURE_MODE: undefined }, /STREAM_SIGNATURE_MODE/],
    ['empty mode', { STREAM_SIGNATURE_MODE: '' }, /STREAM_SIGNATURE_MODE/],
    ['mode off', { STREAM_SIGNATURE_MODE: 'off' }, /enforce/],
    ['mode report', { STREAM_SIGNATURE_MODE: 'report' }, /enforce/],
    ['no forms', { STREAM_SIGNATURE_FORMS: undefined }, /STREAM_SIGNATURE_FORMS/],
    ['comma forms', { STREAM_SIGNATURE_FORMS: 'wss,wss_slash' }, /comma/],
    ['unknown label', { STREAM_SIGNATURE_FORMS: 'wss+nope' }, /unknown/],
    ['no token version', { TWILIO_AUTH_TOKEN_SECRET_VERSION: undefined }, /TWILIO_AUTH_TOKEN_SECRET_VERSION/],
    ['latest token', { TWILIO_AUTH_TOKEN_SECRET_VERSION: 'latest' }, /pinned/],
    ['latest next token', { TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: 'latest' }, /pinned/],
    ['forced drop', { FORCE_LIVE_DROP: 'resident:30' }, /FORCE_LIVE_DROP/],
  ];
  it.each(refused)('refuses %s with no gcloud call at all', (_n, over, why) => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, ...over });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(why);
    expect(sb.gcloudCalls()).toEqual([]);
    expect(sb.curlCalls()).toEqual([]);
  });

  it('refuses a URL override that differs from the shared definition before any change (A3)', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, PUBLIC_STREAM_URL: 'wss://other.example/twilio/stream' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/A3/);
    expect(sb.gcloudCalls().filter(isMutating)).toEqual([]);
  });

  it('refuses when the project number cannot be read, before any change', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, STUB_FAIL_PROJECT: '1' });
    expect(r.status).not.toBe(0);
    expect(sb.gcloudCalls().filter(isMutating)).toEqual([]);
  });
});

describe('Gate A reads name the project explicitly (before `config set project` the active project is the owner\'s)', () => {
  const EXTRA: Record<string, Record<string, string>> = { [GATEWAY]: { ...BASE, TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '4' }, [TELEPHONY]: { PROJECT_ID: BASE.PROJECT_ID, TWILIO_VOICE_FROM: BASE.TWILIO_VOICE_FROM, TWILIO_AUTH_TOKEN_SECRET_VERSION: '3' } };
  it.each([GATEWAY, TELEPHONY])('%s: every gcloud call before config set project carries --project or the project id', (script) => {
    const sb = makeSandbox();
    expect(sb.run(script, EXTRA[script]!).status).toBe(0);
    const calls = sb.gcloudCalls();
    const cut = calls.findIndex((c) => c.argv[0] === 'config' && c.argv[1] === 'set' && c.argv[2] === 'project');
    expect(cut).toBeGreaterThan(0);
    for (const c of calls.slice(0, cut)) {
      const named = flagValue(c.argv, '--project') === 'demo-project' || (c.argv[0] === 'projects' && c.argv[2] === 'demo-project');
      expect(named, c.argv.slice(0, 3).join(' ')).toBe(true);
    }
  });

  it.each([GATEWAY, TELEPHONY])('%s: a pinned version that does not exist stops it before any change', (script) => {
    const sb = makeSandbox();
    const r = sb.run(script, { ...EXTRA[script]!, STUB_FAIL_SECRET: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/has no version/);
    expect(sb.gcloudCalls().filter(isMutating)).toEqual([]);
  });
});

describe('deploy-voice-gateway.sh: a valid configuration', () => {
  const secretsOf = (v: string | undefined) => (v ? envObject(v) : {});
  function deployed(over: Record<string, string | undefined> = {}) {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, ...over });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const calls = sb.gcloudCalls();
    const deploy = deployCall(calls, 'kopichat-voice-gateway')!;
    expect(deploy).toBeDefined();
    return { sb, calls, deploy, env: envObject(flagValue(deploy.argv, '--set-env-vars')!), secrets: secretsOf(flagValue(deploy.argv, '--set-secrets')) };
  }

  it('reads before it changes: the first change comes after the project number read', () => {
    const { calls } = deployed();
    const firstMutation = calls.findIndex(isMutating);
    const projectRead = calls.findIndex((c) => c.argv.join(' ').startsWith('projects describe'));
    expect(projectRead).toBeGreaterThanOrEqual(0);
    expect(firstMutation).toBeGreaterThan(projectRead);
  });

  it('sets enforce, the + separated forms and the exact shared URL', () => {
    const { env } = deployed();
    expect(env.STREAM_SIGNATURE_MODE).toBe('enforce');
    expect(env.STREAM_SIGNATURE_FORMS).toBe('wss+wss_slash');
    expect(env.PUBLIC_STREAM_URL).toBe(GATEWAY_URL);
    expect(env).not.toHaveProperty('FORCE_LIVE_DROP');
    expect(env).not.toHaveProperty('TWILIO_AUTH_TOKEN');
  });

  it('mounts the token at the pinned version and never at latest', () => {
    const { secrets, deploy } = deployed();
    expect(secrets).toEqual({ TWILIO_AUTH_TOKEN: 'twilio-auth-token:3' });
    expect(deploy.argv.join(' ')).not.toMatch(/latest/);
  });

  it('mounts a pinned NEXT token as another version of the same secret', () => {
    const { secrets } = deployed({ TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '4' });
    expect(secrets).toEqual({ TWILIO_AUTH_TOKEN: 'twilio-auth-token:3', TWILIO_AUTH_TOKEN_NEXT: 'twilio-auth-token:4' });
  });

  it('grants the runtime account access to that one secret, not the project', () => {
    const { calls } = deployed();
    const grant = calls.find((c) => c.argv[0] === 'secrets' && c.argv[1] === 'add-iam-policy-binding');
    expect(grant?.argv[2]).toBe('twilio-auth-token');
    expect(flagValue(grant!.argv, '--member')).toBe('serviceAccount:kopichat-voice@demo-project.iam.gserviceaccount.com');
    expect(flagValue(grant!.argv, '--role')).toBe('roles/secretmanager.secretAccessor');
  });

  it('checks the pinned version exists with a read before deploying', () => {
    const { calls } = deployed();
    expect(calls.some((c) => c.argv.join(' ').startsWith('secrets versions describe 3 --secret twilio-auth-token'))).toBe(true);
  });

  it.each([['wss'], ['wss+wss_slash'], ['wss+wss_slash+https+https_slash+wss_443+wss_slash_443+https_443+https_slash_443']])(
    'keeps %s intact through --set-env-vars (A5: no comma inside a value)',
    (forms) => {
      const { env } = deployed({ STREAM_SIGNATURE_FORMS: forms });
      expect(env.STREAM_SIGNATURE_FORMS).toBe(forms);
      for (const v of Object.values(env)) expect(v).not.toMatch(/[,\n]/);
    },
  );

  it('points telephony at the same URL by the shared definition (A3)', () => {
    const { calls, env } = deployed();
    const update = telephonyUpdate(calls)!;
    expect(envObject(flagValue(update.argv, '--update-env-vars')!).VOICE_STREAM_URL).toBe(env.PUBLIC_STREAM_URL);
  });

  it('honours GATEWAY_REGION in both places', () => {
    const { calls, env } = deployed({ GATEWAY_REGION: 'europe-west1' });
    expect(env.PUBLIC_STREAM_URL).toBe(`wss://kopichat-voice-gateway-${PN}.europe-west1.run.app/twilio/stream`);
    expect(envObject(flagValue(telephonyUpdate(calls)!.argv, '--update-env-vars')!).VOICE_STREAM_URL).toBe(env.PUBLIC_STREAM_URL);
  });

  it('contract: the gateway accepts exactly what the script sets, as Cloud Run would run it', () => {
    const { env, secrets } = deployed({ TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '4' });
    const cfg = readGatewayConfig({
      ...env,
      K_SERVICE: 'kopichat-voice-gateway',
      TWILIO_AUTH_TOKEN: 'synthetic-primary',
      ...(secrets.TWILIO_AUTH_TOKEN_NEXT ? { TWILIO_AUTH_TOKEN_NEXT: 'synthetic-next' } : {}),
    });
    expect(cfg.streamSignature.mode).toBe('enforce');
    expect(cfg.streamSignature.url).toBe(GATEWAY_URL);
    expect(cfg.streamSignature.forms).toEqual(['wss', 'wss_slash']);
    expect(cfg.streamSignature.tokens).toEqual({ primary: 'synthetic-primary', next: 'synthetic-next' });
  });

  it('contract: every variable the script sets is one the gateway or the shared breaker reads', () => {
    const { env, secrets } = deployed({ TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '4' });
    const text = ['services/voice-gateway/src', 'packages/core/src']
      .flatMap((d) =>
        (readdirSync(join(REPO, d), { recursive: true }) as string[])
          .filter((f) => f.endsWith('.ts'))
          .map((f) => readFileSync(join(REPO, d, f), 'utf8')),
      )
      .join('\n');
    for (const name of [...Object.keys(env), ...Object.keys(secrets)]) {
      expect(text, `${name} is not read by the gateway`).toMatch(new RegExp(`['"]${name}['"]|env\\.${name}\\b`));
    }
  });

  it('contract: a Cloud Run revision without any one required name does not start', () => {
    const { env } = deployed();
    for (const drop of ['STREAM_SIGNATURE_MODE', 'PUBLIC_STREAM_URL', 'STREAM_SIGNATURE_FORMS'] as const) {
      const partial = { ...env, K_SERVICE: 'x', TWILIO_AUTH_TOKEN: 'synthetic' } as Record<string, string | undefined>;
      delete partial[drop];
      expect(() => readGatewayConfig(partial), drop).toThrow();
    }
  });
});

describe('deploy-telephony.sh', () => {
  const TBASE = { PROJECT_ID: 'demo-project', TWILIO_VOICE_FROM: '+6500000000', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3' };

  it.each([
    ['no token version', { TWILIO_AUTH_TOKEN_SECRET_VERSION: undefined }, /TWILIO_AUTH_TOKEN_SECRET_VERSION/],
    ['latest token', { TWILIO_AUTH_TOKEN_SECRET_VERSION: 'latest' }, /pinned/],
    ['bad attempts', { CALL_QUEUE_MAX_ATTEMPTS: '0' }, /CALL_QUEUE_MAX_ATTEMPTS/],
    ['bad duration', { CALL_QUEUE_MAX_RETRY_DURATION: 'soon' }, /CALL_QUEUE_MAX_RETRY_DURATION/],
  ])('refuses %s with no gcloud call at all', (_n, over, why) => {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, { ...TBASE, ...over });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(why);
    expect(sb.gcloudCalls()).toEqual([]);
  });

  it('refuses a mismatching URL override before any change (A3)', () => {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, { ...TBASE, VOICE_STREAM_URL: 'wss://other.example/twilio/stream' });
    expect(r.status).not.toBe(0);
    expect(sb.gcloudCalls().filter(isMutating)).toEqual([]);
  });

  function deployed(over: Record<string, string | undefined> = {}) {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, { ...TBASE, ...over });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    const calls = sb.gcloudCalls();
    const deploy = deployCall(calls, 'kopichat-telephony')!;
    return { calls, deploy, env: envObject(flagValue(deploy.argv, '--set-env-vars')!), secrets: envObject(flagValue(deploy.argv, '--set-secrets')!) };
  }

  it('pins the token and leaves the other secrets as they were', () => {
    expect(deployed().secrets).toEqual({
      TWILIO_ACCOUNT_SID: 'twilio-account-sid:latest',
      TWILIO_AUTH_TOKEN: 'twilio-auth-token:3',
      TWILIO_API_KEY_SID: 'twilio-api-key-sid:latest',
      TWILIO_API_KEY_SECRET: 'twilio-api-key-secret:latest',
    });
  });

  it('derives the same stream URL as the gateway script', () => {
    expect(deployed().env.VOICE_STREAM_URL).toBe(GATEWAY_URL);
  });

  it('honours GATEWAY_REGION', () => {
    expect(deployed({ GATEWAY_REGION: 'europe-west1' }).env.VOICE_STREAM_URL).toBe(
      `wss://kopichat-voice-gateway-${PN}.europe-west1.run.app/twilio/stream`,
    );
  });

  it('sets no stream URL while the gateway does not exist (unchanged behaviour)', () => {
    expect(deployed({ STUB_NO_GATEWAY: '1' }).env).not.toHaveProperty('VOICE_STREAM_URL');
  });

  it("keeps today's queue limits by default: 10 attempts and no retry-duration flag", () => {
    const queue = queueCall(deployed().calls)!;
    expect(flagValue(queue.argv, '--max-attempts')).toBe('10');
    expect(queue.argv).not.toContain('--max-retry-duration');
  });

  it('passes the drill limits when asked', () => {
    const queue = queueCall(deployed({ CALL_QUEUE_MAX_ATTEMPTS: '1', CALL_QUEUE_MAX_RETRY_DURATION: '0s' }).calls)!;
    expect(flagValue(queue.argv, '--max-attempts')).toBe('1');
    expect(flagValue(queue.argv, '--max-retry-duration')).toBe('0s');
  });
});

describe('both scripts agree (A3)', () => {
  it('render the identical stream URL for the same project and region', () => {
    const a = makeSandbox();
    expect(a.run(GATEWAY, BASE).status).toBe(0);
    const b = makeSandbox();
    expect(b.run(TELEPHONY, { PROJECT_ID: BASE.PROJECT_ID, TWILIO_VOICE_FROM: BASE.TWILIO_VOICE_FROM, TWILIO_AUTH_TOKEN_SECRET_VERSION: '3' }).status).toBe(0);
    const g = envObject(flagValue(deployCall(a.gcloudCalls(), 'kopichat-voice-gateway')!.argv, '--set-env-vars')!).PUBLIC_STREAM_URL;
    const t = envObject(flagValue(deployCall(b.gcloudCalls(), 'kopichat-telephony')!.argv, '--set-env-vars')!).VOICE_STREAM_URL;
    expect(g).toBeDefined();
    expect(t).toBe(g);
  });
});
