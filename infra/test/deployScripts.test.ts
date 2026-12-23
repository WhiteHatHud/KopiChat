import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readGatewayConfig } from '../../services/voice-gateway/src/config.js';
import { REPO, envObject, flagValue, isMutating, makeSandbox, type Call } from './stubs.js';
import { writeDescribeDir } from './fixtures.js';
const resolveScript = (p: string) => resolve(REPO, p);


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
  const EXTRA: Record<string, Record<string, string>> = { [GATEWAY]: { ...BASE, TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '4' }, [TELEPHONY]: { PROJECT_ID: BASE.PROJECT_ID, TWILIO_VOICE_FROM: BASE.TWILIO_VOICE_FROM, TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: BASE.STREAM_SIGNATURE_FORMS } };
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
  const TBASE = { PROJECT_ID: 'demo-project', TWILIO_VOICE_FROM: '+6500000000', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: 'wss+wss_slash' };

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
    expect(b.run(TELEPHONY, { PROJECT_ID: BASE.PROJECT_ID, TWILIO_VOICE_FROM: BASE.TWILIO_VOICE_FROM, TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: BASE.STREAM_SIGNATURE_FORMS }).status).toBe(0);
    const g = envObject(flagValue(deployCall(a.gcloudCalls(), 'kopichat-voice-gateway')!.argv, '--set-env-vars')!).PUBLIC_STREAM_URL;
    const t = envObject(flagValue(deployCall(b.gcloudCalls(), 'kopichat-telephony')!.argv, '--set-env-vars')!).VOICE_STREAM_URL;
    expect(g).toBeDefined();
    expect(t).toBe(g);
  });
});

// ---------------------------------------------------------------------------------------------
// Review round 1.

/** Every call that changes anything except pointing the local gcloud at the project. */
const changes = (calls: Call[]) => calls.filter((c) => isMutating(c) && !(c.argv[0] === 'config' && c.argv[1] === 'set'));
const idx = (calls: Call[], pred: (c: Call) => boolean) => calls.findIndex(pred);
const isScheduler = (verb: string) => (c: Call) => c.argv[0] === 'scheduler' && c.argv[1] === 'jobs' && (verb === '*' || c.argv.includes(verb) || c.argv[2] === verb);
const schedulerVerbs = (calls: Call[]) => calls.filter(isScheduler('*')).map((c) => `${c.argv[2]}`);
const isQueueVerb = (verb: string, queue = 'outbound-calls') => (c: Call) => c.argv[0] === 'tasks' && c.argv[1] === 'queues' && c.argv[2] === verb && c.argv[3] === queue;
const isGatewayReadBack = (c: Call) => c.argv.join(' ').startsWith('run services describe kopichat-voice-gateway') && c.argv.includes('--format=json');
const isTelephonyReadBack = (c: Call) => c.argv.join(' ').startsWith('run services describe kopichat-telephony') && c.argv.includes('--format=json');

describe('deploy-voice-gateway.sh: nothing reaches the call path before the gateway is verified', () => {
  it('a failed health check is fatal: dispatch and the call queue are already paused, nothing is resumed, telephony is not touched, exit non-zero', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, STUB_HEALTH_FAIL: '1' });
    expect(r.status).not.toBe(0);
    const calls = sb.gcloudCalls();
    const deploy = idx(calls, (c) => c.argv[0] === 'run' && c.argv[1] === 'deploy');
    expect(deploy).toBeGreaterThanOrEqual(0);
    expect(idx(calls, isScheduler('pause'))).toBeGreaterThanOrEqual(0);
    expect(idx(calls, isQueueVerb('pause'))).toBeGreaterThanOrEqual(0);
    expect(schedulerVerbs(calls)).not.toContain('resume');
    expect(calls.filter(isQueueVerb('resume'))).toEqual([]);
    expect(telephonyUpdate(calls)).toBeUndefined();
    expect(calls.filter((c) => isGatewayReadBack(c) || isTelephonyReadBack(c))).toEqual([]);
    expect(r.stdout + r.stderr).not.toMatch(/Deployed:/);
    // a redeploy may already be live on this URL: the message must not claim telephony was never pointed at it
    expect(r.stderr).toMatch(/did not change VOICE_STREAM_URL/);
    expect(r.stderr).toMatch(/paused/);
  });

  it('pauses dispatch and the call queue, confirmed, BEFORE the new revision is deployed (a redeploy is already on the live call path)', () => {
    const sb = makeSandbox();
    expect(sb.run(GATEWAY, BASE).status).toBe(0);
    const calls = sb.gcloudCalls();
    const deploy = idx(calls, (c) => c.argv[0] === 'run' && c.argv[1] === 'deploy');
    const build = idx(calls, (c) => c.argv[0] === 'builds');
    for (const pause of [idx(calls, isScheduler('pause')), idx(calls, isQueueVerb('pause'))]) {
      expect(pause).toBeGreaterThanOrEqual(0);
      expect(pause).toBeLessThan(build);
      expect(pause).toBeLessThan(deploy);
    }
    expect(calls.slice(0, deploy).some((c) => c.argv.join(' ').startsWith('tasks queues describe outbound-calls') && c.argv.includes('value(state)'))).toBe(true);
    expect(calls.slice(0, deploy).some((c) => isScheduler('describe')(c) && c.argv.includes('value(state)'))).toBe(true);
  });

  it('never touches the emergency queue state', () => {
    const sb = makeSandbox();
    expect(sb.run(GATEWAY, BASE).status).toBe(0);
    const calls = sb.gcloudCalls();
    expect(calls.filter((c) => c.argv[0] === 'tasks' && c.argv[1] === 'queues' && ['pause', 'resume', 'purge'].includes(c.argv[2]!) && c.argv[3] !== 'outbound-calls')).toEqual([]);
  });

  it('stops before the build and the deploy when the call queue cannot be confirmed paused', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, STUB_QUEUE_STUCK: '1' });
    expect(r.status).not.toBe(0);
    const calls = sb.gcloudCalls();
    expect(calls.filter((c) => c.argv[0] === 'builds' || (c.argv[0] === 'run' && c.argv[1] === 'deploy'))).toEqual([]);
    expect(telephonyUpdate(calls)).toBeUndefined();
  });

  it.each([[undefined], ['europe-west1']])('reads each service back in its own region (gateway region %s)', (gatewayRegion) => {
    const sb = makeSandbox();
    expect(sb.run(GATEWAY, { ...BASE, GATEWAY_REGION: gatewayRegion }).status).toBe(0);
    const calls = sb.gcloudCalls();
    const gw = calls.filter(isGatewayReadBack);
    const tel = calls.filter(isTelephonyReadBack);
    expect(gw.length).toBeGreaterThanOrEqual(2);
    expect(tel.length).toBeGreaterThanOrEqual(1);
    for (const c of gw) expect(flagValue(c.argv, '--region')).toBe(gatewayRegion ?? 'us-central1');
    for (const c of tel) expect(flagValue(c.argv, '--region')).toBe('asia-southeast1');
  });

  it('reads the new gateway revision back BEFORE telephony is attached', () => {
    const sb = makeSandbox();
    expect(sb.run(GATEWAY, BASE).status).toBe(0);
    const calls = sb.gcloudCalls();
    const deploy = idx(calls, (c) => c.argv[0] === 'run' && c.argv[1] === 'deploy');
    const pause = idx(calls, isScheduler('pause'));
    const readBack = idx(calls, isGatewayReadBack);
    const attach = idx(calls, (c) => c.argv[0] === 'run' && c.argv[2] === 'update' && c.argv[3] === 'kopichat-telephony');
    expect(deploy).toBeGreaterThanOrEqual(0);
    expect(pause).toBeLessThan(deploy);
    expect(readBack).toBeGreaterThan(deploy);
    expect(attach).toBeGreaterThan(readBack);
  });

  it.each([
    ['mode off', { mode: 'off' }],
    ['other forms', { forms: 'wss' }],
    ['a plaintext NEXT token', { gatewayEnv: { TWILIO_AUTH_TOKEN_NEXT: 'plaintext' } }],
    ['FORCE_LIVE_DROP present', { gatewayEnv: { FORCE_LIVE_DROP: 'resident:30' } }],
    ['another token pin', { tokenVersion: '9' }],
  ])('a gateway read-back that shows %s stops before any telephony change', (_n, over) => {
    const sb = makeSandbox();
    sb.describe(over);
    const r = sb.run(GATEWAY, BASE);
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/Gate B/);
    expect(telephonyUpdate(sb.gcloudCalls())).toBeUndefined();
  });

  it('does not take a failed scheduler read for "no job": it stops before the deploy', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, STUB_SCHEDULER_UNREADABLE: '1' });
    expect(r.status).not.toBe(0);
    const calls = sb.gcloudCalls();
    expect(deployCall(calls, 'kopichat-voice-gateway')).toBeUndefined();
    expect(telephonyUpdate(calls)).toBeUndefined();
  });

  it('does not take a job that reports no state for "no job": it stops before the deploy', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, STUB_JOB_STATE_EMPTY: '1' });
    expect(r.status).not.toBe(0);
    expect(deployCall(sb.gcloudCalls(), 'kopichat-voice-gateway')).toBeUndefined();
  });

  it('stops before the deploy when the scheduler job cannot be confirmed paused', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, STUB_JOB_STATE: 'ENABLED', STUB_PAUSE_STUCK: '1' });
    expect(r.status).not.toBe(0);
    const calls = sb.gcloudCalls();
    expect(deployCall(calls, 'kopichat-voice-gateway')).toBeUndefined();
    expect(telephonyUpdate(calls)).toBeUndefined();
  });

  it('completes the cross-service Gate B after the attach, while dispatch stays paused, and says so', () => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, BASE);
    expect(r.status).toBe(0);
    const calls = sb.gcloudCalls();
    const attach = idx(calls, (c) => c.argv[0] === 'run' && c.argv[2] === 'update' && c.argv[3] === 'kopichat-telephony');
    expect(calls.slice(attach).some(isGatewayReadBack)).toBe(true);
    expect(calls.slice(attach).some(isTelephonyReadBack)).toBe(true);
    expect(r.stdout).toMatch(/GATE B pass/);
    expect(r.stdout).toMatch(/paused/i);
    expect(r.stdout).toMatch(/infra\/enable-dispatch\.sh/);
    expect(r.stdout).toMatch(/Gate C/);
  });

  it('a cross-service Gate B failure after the attach fails the deploy and tells the operator dispatch is still paused', () => {
    const sb = makeSandbox();
    sb.describe({ voiceUrl: null }); // telephony does not carry the URL as read back
    const r = sb.run(GATEWAY, BASE);
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toMatch(/GATE B fail/);
    expect(r.stdout + r.stderr).toMatch(/paused/i);
    expect(schedulerVerbs(sb.gcloudCalls())).not.toContain('resume');
  });

  it('never enables the scheduler: no resume, no create, and nothing but describe and pause', () => {
    const sb = makeSandbox();
    expect(sb.run(GATEWAY, BASE).status).toBe(0);
    expect(new Set(schedulerVerbs(sb.gcloudCalls()))).toEqual(new Set(['describe', 'pause']));
  });
});

describe('deploy-telephony.sh: dispatch is never left enabled', () => {
  const TB = { PROJECT_ID: 'demo-project', TWILIO_VOICE_FROM: '+6500000000', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: 'wss+wss_slash' };

  it('pauses an existing job before the new revision rolls out and updates it only while paused', () => {
    const sb = makeSandbox();
    expect(sb.run(TELEPHONY, TB).status).toBe(0);
    const calls = sb.gcloudCalls();
    const pause = idx(calls, isScheduler('pause'));
    const deploy = idx(calls, (c) => c.argv[0] === 'run' && c.argv[1] === 'deploy');
    const update = idx(calls, (c) => c.argv[0] === 'scheduler' && c.argv[2] === 'update');
    expect(pause).toBeGreaterThanOrEqual(0);
    expect(pause).toBeLessThan(deploy);
    expect(update).toBeGreaterThan(pause);
    expect(schedulerVerbs(calls)).not.toContain('resume');
    expect(schedulerVerbs(calls)).not.toContain('create');
  });

  it('enables the scheduler API before the first scheduler call, and pauses dispatch and the call queue before the build and the rollout', () => {
    const sb = makeSandbox();
    expect(sb.run(TELEPHONY, TB).status).toBe(0);
    const calls = sb.gcloudCalls();
    const enable = idx(calls, (c) => c.argv[0] === 'services' && c.argv[1] === 'enable');
    const firstScheduler = idx(calls, isScheduler('*'));
    const build = idx(calls, (c) => c.argv[0] === 'builds');
    const deploy = idx(calls, (c) => c.argv[0] === 'run' && c.argv[1] === 'deploy');
    expect(enable).toBeGreaterThanOrEqual(0);
    expect(firstScheduler).toBeGreaterThan(enable);
    const queuePause = idx(calls, isQueueVerb('pause'));
    expect(queuePause).toBeGreaterThanOrEqual(0);
    expect(queuePause).toBeLessThan(build);
    expect(idx(calls, isScheduler('pause'))).toBeLessThan(build);
    expect(deploy).toBeGreaterThan(build);
    expect(calls.filter(isQueueVerb('resume'))).toEqual([]);
  });

  it('fails when the call queue cannot be confirmed paused, before the build', () => {
    const sb = makeSandbox();
    expect(sb.run(TELEPHONY, { ...TB, STUB_QUEUE_STUCK: '1' }).status).not.toBe(0);
    expect(sb.gcloudCalls().filter((c) => c.argv[0] === 'builds')).toEqual([]);
  });

  it('does not take a job that reports no state for "no job"', () => {
    const sb = makeSandbox();
    expect(sb.run(TELEPHONY, { ...TB, STUB_JOB_STATE_EMPTY: '1' }).status).not.toBe(0);
    expect(sb.gcloudCalls().filter((c) => c.argv[0] === 'builds')).toEqual([]);
  });

  it('does not create the job on a fresh install (a created job is enabled)', () => {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, { ...TB, STUB_NO_JOB: '1' });
    expect(r.status).toBe(0);
    expect(schedulerVerbs(sb.gcloudCalls())).not.toContain('create');
    expect(r.stdout).toMatch(/infra\/enable-dispatch\.sh/);
  });

  it('fails when the job cannot be confirmed paused', () => {
    const sb = makeSandbox();
    expect(sb.run(TELEPHONY, { ...TB, STUB_JOB_STATE: 'ENABLED', STUB_PAUSE_STUCK: '1' }).status).not.toBe(0);
  });

  it('a failed health check is fatal', () => {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, { ...TB, STUB_HEALTH_FAIL: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toMatch(/Deployed:/);
  });

  it('refuses to attach an existing gateway it cannot read back: no change at all', () => {
    const sb = makeSandbox();
    sb.describe({ mode: 'off' });
    const r = sb.run(TELEPHONY, TB);
    expect(r.status).not.toBe(0);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('needs STREAM_SIGNATURE_FORMS to read an existing gateway back, and refuses without it before any change', () => {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, { ...TB, STREAM_SIGNATURE_FORMS: undefined });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/STREAM_SIGNATURE_FORMS/);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('needs no forms while there is no gateway', () => {
    const sb = makeSandbox();
    expect(sb.run(TELEPHONY, { ...TB, STREAM_SIGNATURE_FORMS: undefined, STUB_NO_GATEWAY: '1' }).status).toBe(0);
  });
});

describe('the deploy scripts never enable dispatch (source scan)', () => {
  // The notifier and analyzer scripts own their own sweep jobs (outbox, retention purge); they do not place calls.
  it.each(['infra/deploy-voice-gateway.sh', 'infra/deploy-telephony.sh', 'infra/deploy-code.sh', 'infra/deploy-api.sh'])(
    '%s has no scheduler resume or create',
    (script) => {
      const text = readFileSync(join(REPO, script), 'utf8');
      expect(text).not.toMatch(/scheduler\s+jobs\s+(resume|create)/);
    },
  );
});

describe('infra/enable-dispatch.sh: the separate, confirmed step', () => {
  const EBASE = { PROJECT_ID: 'demo-project', STREAM_SIGNATURE_FORMS: 'wss+wss_slash', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3' };
  const CONFIRM = { GATE_C_CONFIRMED: 'demo-project:r1:r1' };
  const ENABLE = 'infra/enable-dispatch.sh';

  it.each([
    ['no confirmation', {}],
    ['an empty confirmation', { GATE_C_CONFIRMED: '' }],
    ['a casual confirmation', { GATE_C_CONFIRMED: '1' }],
    ['yes', { GATE_C_CONFIRMED: 'yes' }],
    ['the old fixed phrase', { GATE_C_CONFIRMED: 'gate-c-passed-owner-approved' }],
    ['another project', { GATE_C_CONFIRMED: 'other-project:r1:r1' }],
    ['a missing revision', { GATE_C_CONFIRMED: 'demo-project:r1' }],
    ['an extra part', { GATE_C_CONFIRMED: 'demo-project:r1:r1:r1' }],
  ])('refuses with %s, before any gcloud call', (_n, over) => {
    const sb = makeSandbox();
    const r = sb.run(ENABLE, { ...EBASE, ...over });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/Gate C/);
    expect(r.stderr).toMatch(/owner approval/i);
    expect(sb.gcloudCalls()).toEqual([]);
  });

  it('reads Gate B back first, then resumes the existing job, and only that', () => {
    const sb = makeSandbox();
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM });
    expect(r.status).toBe(0);
    const calls = sb.gcloudCalls();
    const resume = idx(calls, isScheduler('resume'));
    expect(resume).toBeGreaterThan(idx(calls, isGatewayReadBack));
    expect(resume).toBeGreaterThan(idx(calls, isTelephonyReadBack));
    expect(changes(calls).map((c) => c.argv.slice(0, 3).join(' '))).toEqual(['scheduler jobs resume']);
  });

  it.each([
    ['the gateway revision moved', { gatewayRevision: 'r2' }],
    ['the telephony revision moved', { telephonyRevision: 'r9' }],
  ])('refuses a stale attestation when %s, before any change', (_n, doc) => {
    const sb = makeSandbox();
    sb.describe(doc);
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/revision/i);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('accepts the attestation bound to the revisions that serve now', () => {
    const sb = makeSandbox();
    sb.describe({ gatewayRevision: 'kopichat-voice-gateway-00007-abc', telephonyRevision: 'kopichat-telephony-00012-xyz' });
    const r = sb.run(ENABLE, { ...EBASE, GATE_C_CONFIRMED: 'demo-project:kopichat-voice-gateway-00007-abc:kopichat-telephony-00012-xyz' });
    expect(r.status).toBe(0);
  });

  it.each([['PAUSED'], ['DISABLED'], ['']])('refuses while the call queue reads %j, before any change: resume it deliberately first', (state) => {
    const sb = makeSandbox();
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM, STUB_QUEUE_STATE: state || 'UNKNOWN' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/call queue/i);
    expect(r.stderr).toMatch(/tasks queues resume/);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it.each([[undefined, undefined], ['europe-west1', 'asia-east1']])('reads each service and the queue in its own region (gateway %s, telephony %s)', (gatewayRegion, region) => {
    const sb = makeSandbox();
    expect(sb.run(ENABLE, { ...EBASE, ...CONFIRM, GATEWAY_REGION: gatewayRegion, REGION: region }).status).toBe(0);
    const calls = sb.gcloudCalls();
    for (const c of calls.filter(isGatewayReadBack)) expect(flagValue(c.argv, '--region')).toBe(gatewayRegion ?? 'us-central1');
    for (const c of calls.filter(isTelephonyReadBack)) expect(flagValue(c.argv, '--region')).toBe(region ?? 'asia-southeast1');
    expect(calls.filter(isScheduler('resume')).every((c) => flagValue(c.argv, '--location') === (region ?? 'asia-southeast1'))).toBe(true);
  });

  it('creates the job, enabled, when it does not exist yet', () => {
    const sb = makeSandbox();
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM, STUB_NO_JOB: '1' });
    expect(r.status).toBe(0);
    const calls = sb.gcloudCalls();
    expect(changes(calls).map((c) => c.argv.slice(0, 4).join(' '))).toEqual(['scheduler jobs create http']);
    const create = calls.find(isScheduler('create'))!;
    expect(flagValue(create.argv, '--uri')).toBe(`https://kopichat-telephony-${PN}.asia-southeast1.run.app/tasks/dispatch`);
    expect(flagValue(create.argv, '--schedule')).toBe('* * * * *');
  });

  it.each([['resume', {}], ['create', { STUB_NO_JOB: '1' }]])(
    'pauses the job again and fails when the serving revisions change after the %s (a concurrent rollout)',
    (_n, over) => {
      const sb = makeSandbox();
      const after = writeDescribeDir(join(sb.dir, 'after'), { gatewayRevision: 'r2' });
      const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM, ...over, STUB_JSON_DIR_AFTER_DISPATCH: after });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/revisions changed/i);
      expect(r.stdout).not.toMatch(/is enabled/);
      const calls = sb.gcloudCalls();
      const enable = calls.findIndex((c) => c.argv[0] === 'scheduler' && (c.argv[2] === 'resume' || c.argv[2] === 'create'));
      const pause = calls.findIndex(isScheduler('pause'));
      expect(enable).toBeGreaterThanOrEqual(0);
      expect(pause).toBeGreaterThan(enable);
      // Read back after the enable, before the pause.
      expect(calls.slice(enable + 1, pause).some(isGatewayReadBack)).toBe(true);
      expect(calls.slice(enable + 1, pause).some(isTelephonyReadBack)).toBe(true);
    },
  );

  it('the undo reads PAUSED back: after a rollout the job reads PAUSED and the script says so', () => {
    const sb = makeSandbox();
    const after = writeDescribeDir(join(sb.dir, 'after'), { gatewayRevision: 'r2' });
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM, STUB_JSON_DIR_AFTER_DISPATCH: after });
    expect(r.status).not.toBe(0);
    expect(readFileSync(`${join(sb.dir, 'gcloud.log')}.job`, 'utf8')).toBe('PAUSED');
    expect(r.stderr).toMatch(/paused again; kopichat-dispatch reads PAUSED/);
  });

  it('when the pause does not take (the job still reads ENABLED), it fails loudly with the manual pause command', () => {
    const sb = makeSandbox();
    const after = writeDescribeDir(join(sb.dir, 'after'), { gatewayRevision: 'r2' });
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM, STUB_JSON_DIR_AFTER_DISPATCH: after, STUB_PAUSE_STUCK: '1' });
    expect(r.status).not.toBe(0);
    expect(readFileSync(`${join(sb.dir, 'gcloud.log')}.job`, 'utf8')).toBe('ENABLED');
    expect(r.stderr).toMatch(/Pausing kopichat-dispatch again FAILED/);
    expect(r.stderr).toMatch(/gcloud scheduler jobs pause kopichat-dispatch --project demo-project --location asia-southeast1/);
    expect(r.stderr).not.toMatch(/reads PAUSED/);
  });

  it('re-reads both services after enabling dispatch, and leaves it enabled when nothing moved', () => {
    const sb = makeSandbox();
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM });
    expect(r.status).toBe(0);
    const calls = sb.gcloudCalls();
    const resume = idx(calls, isScheduler('resume'));
    expect(calls.slice(resume + 1).some(isGatewayReadBack)).toBe(true);
    expect(calls.slice(resume + 1).some(isTelephonyReadBack)).toBe(true);
    expect(calls.filter(isScheduler('pause'))).toEqual([]);
  });

  it('under GATE_B_DRILL=1 reads the call queue retry config into Gate B (B4): passes at 1 and 0s, refuses at 10 attempts', () => {
    const ok = makeSandbox();
    ok.describe({}, { queue: { retryConfig: { maxAttempts: 1, maxRetryDuration: '0s' } } });
    const good = ok.run(ENABLE, { ...EBASE, ...CONFIRM, GATE_B_DRILL: '1' });
    expect(good.stderr).not.toMatch(/no_queue_read_back/);
    expect(good.status).toBe(0);
    const bad = makeSandbox();
    bad.describe({}, { queue: { retryConfig: { maxAttempts: 10, maxRetryDuration: '0s' } } });
    const r = bad.run(ENABLE, { ...EBASE, ...CONFIRM, GATE_B_DRILL: '1' });
    expect(r.status).not.toBe(0);
    expect(changes(bad.gcloudCalls())).toEqual([]);
  });

  it('does nothing when Gate B does not pass', () => {
    const sb = makeSandbox();
    sb.describe({ voiceUrl: null });
    const r = sb.run(ENABLE, { ...EBASE, ...CONFIRM });
    expect(r.status).not.toBe(0);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('does nothing when the Gate B inputs are missing', () => {
    const sb = makeSandbox();
    const r = sb.run(ENABLE, { ...CONFIRM, PROJECT_ID: 'demo-project' });
    expect(r.status).not.toBe(0);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });
});

describe('infra/deploy-code.sh: the voice gateway goes through Gate A, not around it', () => {
  const CODE = 'infra/deploy-code.sh';
  it.each([['voice-gateway'], ['analyzer', 'voice-gateway'], ['voice-gateway', 'web']])('rejects %j before any call', (...targets) => {
    const sb = makeSandbox();
    const r2 = sb.exec([resolveScript(CODE), ...targets], { PROJECT_ID: 'demo-project', LOGS: join(sb.dir, 'logs') });
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toMatch(/infra\/deploy-voice-gateway\.sh/);
    expect(sb.gcloudCalls().filter(isMutating)).toEqual([]);
    expect(sb.curlCalls()).toEqual([]);
  });

  it('documents the removal in its usage line', () => {
    const text = readFileSync(join(REPO, CODE), 'utf8');
    expect(text).not.toMatch(/targets: .*voice-gateway/);
  });
});

describe('rendered environment: an injected value is refused before any change', () => {
  const evil = 'x,FORCE_LIVE_DROP=resident:30';
  it.each([
    ['GEMINI_MODEL', { GEMINI_MODEL: evil }],
    ['GEMINI_LOCATION', { GEMINI_LOCATION: evil }],
    ['RECORDINGS_BUCKET', { RECORDINGS_BUCKET: evil }],
    ['APP_BASE_URL', { APP_BASE_URL: evil }],
    ['GATEWAY_COOLDOWN_SEC', { GATEWAY_COOLDOWN_SEC: evil }],
    ['GATEWAY_TRANSIENT_FAILURES', { GATEWAY_TRANSIENT_FAILURES: evil }],
    ['LIVE_SILENCE_MS', { LIVE_SILENCE_MS: evil }],
    ['SILENCE_PROMPT_INTERVALS_SEC', { SILENCE_PROMPT_INTERVALS_SEC: evil }],
  ])('gateway: %s', (name, over) => {
    const sb = makeSandbox();
    const r = sb.run(GATEWAY, { ...BASE, ...over });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(name);
    expect(r.stderr).not.toContain('resident:30');
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it.each([
    ['GATEWAY_COOLDOWN_SEC', { GATEWAY_COOLDOWN_SEC: evil }],
    ['GATEWAY_TRANSIENT_FAILURES', { GATEWAY_TRANSIENT_FAILURES: evil }],
    ['TWILIO_VOICE_FROM', { TWILIO_VOICE_FROM: '+6500000000,FORCE_LIVE_DROP=resident:30' }],
  ])('telephony: %s', (name, over) => {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, { PROJECT_ID: 'demo-project', TWILIO_VOICE_FROM: '+6500000000', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: 'wss+wss_slash', ...over });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(name);
    expect(r.stderr).not.toContain('resident:30');
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('telephony: a hostile value already deployed on the service is refused by the rendered-string check too', () => {
    const sb = makeSandbox();
    sb.describe({ telephonyVoiceFrom: '+6500000000,FORCE_LIVE_DROP=resident:30' });
    const r = sb.run(TELEPHONY, { PROJECT_ID: 'demo-project', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: 'wss+wss_slash' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).not.toContain('resident:30');
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('what is sent to gcloud is exactly the validated string, with no FORCE_LIVE_DROP and no unexpected key', () => {
    const sb = makeSandbox();
    expect(sb.run(GATEWAY, { ...BASE, GATEWAY_COOLDOWN_SEC: '30', LIVE_SILENCE_MS: '800' }).status).toBe(0);
    const env = envObject(flagValue(deployCall(sb.gcloudCalls(), 'kopichat-voice-gateway')!.argv, '--set-env-vars')!);
    expect(env).not.toHaveProperty('FORCE_LIVE_DROP');
    expect(env.GATEWAY_COOLDOWN_SEC).toBe('30');
    expect(env.LIVE_SILENCE_MS).toBe('800');
  });
});


describe('infra/run-gate-c-call.sh: the one confirmation call, the queue stays PAUSED', () => {
  const GC = 'infra/run-gate-c-call.sh';
  const TASK = 'gate-c-task-1';
  const NAMES = (...ids: string[]) => ids.map((i) => `projects/demo-project/locations/asia-southeast1/queues/outbound-calls/tasks/${i}`).join('\n');
  const GBASE = {
    PROJECT_ID: 'demo-project',
    STREAM_SIGNATURE_FORMS: 'wss+wss_slash',
    TWILIO_AUTH_TOKEN_SECRET_VERSION: '3',
    GATE_C_TASK: TASK,
    STUB_QUEUE_STATE: 'PAUSED',
    STUB_TASKS: NAMES(TASK, 'queued-scheduled-1', 'queued-retry-2'),
  };
  const runs = (calls: Call[]) => calls.filter((c) => c.argv[0] === 'tasks' && c.argv[1] === 'run');

  it('runs exactly the one named task, in the outbound queue and region, and changes nothing else', () => {
    const sb = makeSandbox();
    const r = sb.run(GC, GBASE);
    expect(r.status).toBe(0);
    const calls = sb.gcloudCalls();
    expect(changes(calls).map((c) => c.argv)).toEqual([['tasks', 'run', TASK, '--queue', 'outbound-calls', '--location', 'asia-southeast1', '--project', 'demo-project']]);
  });

  it('never resumes the queue or touches the scheduler (source scan too)', () => {
    const sb = makeSandbox();
    sb.run(GC, GBASE);
    expect(sb.gcloudCalls().filter((c) => c.argv.includes('resume'))).toEqual([]);
    expect(readFileSync(join(REPO, GC), 'utf8')).not.toMatch(/queues\s+resume|jobs\s+resume/);
  });

  it('reads the queue before the run and again after it', () => {
    const sb = makeSandbox();
    sb.run(GC, GBASE);
    const calls = sb.gcloudCalls();
    const run = idx(calls, (c) => c.argv[1] === 'run' && c.argv[0] === 'tasks');
    const isState = (c: Call) => c.argv.join(' ').startsWith('tasks queues describe');
    expect(calls.slice(0, run).some(isState)).toBe(true);
    expect(calls.slice(run + 1).some(isState)).toBe(true);
  });

  it.each([['RUNNING'], ['DISABLED'], ['UNKNOWN']])('refuses when the queue reads %s, before any change', (state) => {
    const sb = makeSandbox();
    const r = sb.run(GC, { ...GBASE, STUB_QUEUE_STATE: state });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/PAUSED/);
    expect(runs(sb.gcloudCalls())).toEqual([]);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('refuses without GATE_C_TASK, before any gcloud call', () => {
    const sb = makeSandbox();
    const r = sb.run(GC, { ...GBASE, GATE_C_TASK: undefined });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/GATE_C_TASK/);
    expect(sb.gcloudCalls()).toEqual([]);
  });

  it.each([[''], ['two ids'], ['a,b'], ['a/b'], ['--queue=x'], ['t\nu'], ['../x']])('refuses the task value %j before any gcloud call', (value) => {
    const sb = makeSandbox();
    const r = sb.run(GC, { ...GBASE, GATE_C_TASK: value });
    expect(r.status).not.toBe(0);
    expect(sb.gcloudCalls()).toEqual([]);
  });

  it('refuses a task that is not in the queue (and one that is only a prefix of a queued task)', () => {
    for (const task of ['not-there', 'queued-sched']) {
      const sb = makeSandbox();
      const r = sb.run(GC, { ...GBASE, GATE_C_TASK: task });
      expect(r.status).not.toBe(0);
      expect(runs(sb.gcloudCalls())).toEqual([]);
    }
  });

  it('refuses when the task list is empty or cannot be read', () => {
    const sb = makeSandbox();
    expect(sb.run(GC, { ...GBASE, STUB_TASKS: '' }).status).not.toBe(0);
    expect(runs(sb.gcloudCalls())).toEqual([]);
  });

  it('does not run when Gate B does not pass', () => {
    const sb = makeSandbox();
    sb.describe({ voiceUrl: null });
    const r = sb.run(GC, GBASE);
    expect(r.status).not.toBe(0);
    expect(runs(sb.gcloudCalls())).toEqual([]);
  });

  it('fails loudly if the queue no longer reads PAUSED afterwards', () => {
    const sb = makeSandbox();
    const r = sb.run(GC, { ...GBASE, STUB_RUN_RESUMES: '1' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/PAUSED/);
  });

  it('fails when the run itself fails, and says nothing was resumed', () => {
    const sb = makeSandbox();
    const r = sb.run(GC, { ...GBASE, STUB_RUN_FAIL: '1' });
    expect(r.status).not.toBe(0);
    expect(sb.gcloudCalls().filter((c) => c.argv.includes('resume'))).toEqual([]);
  });

  it('does not hand out a ready attestation: Gate C is confirmed by the operator after observing accepted:<label>', () => {
    const sb = makeSandbox();
    const r = sb.run(GC, GBASE);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toMatch(/GATE_C_CONFIRMED=\S/);
    expect(r.stdout).toMatch(/NOT confirmed/);
    expect(r.stdout).toMatch(/accepted:<label>/);
    expect(r.stdout).toContain('r1:r1'); // the revisions that served the run, to compare with what was observed
    expect(r.stdout).toMatch(/not retried|no automatic retry/i);
  });

  it('under GATE_B_DRILL=1 reads the call queue retry config into Gate B (B4): passes at 1 and 0s, refuses at 10 attempts', () => {
    const ok = makeSandbox();
    ok.describe({}, { queue: { retryConfig: { maxAttempts: 1, maxRetryDuration: '0s' } } });
    const good = ok.run(GC, { ...GBASE, GATE_B_DRILL: '1' });
    expect(good.stderr).not.toMatch(/no_queue_read_back/);
    expect(good.status).toBe(0);
    const bad = makeSandbox();
    bad.describe({}, { queue: { retryConfig: { maxAttempts: 10, maxRetryDuration: '0s' } } });
    const r = bad.run(GC, { ...GBASE, GATE_B_DRILL: '1' });
    expect(r.status).not.toBe(0);
    expect(runs(bad.gcloudCalls())).toEqual([]);
  });
});

describe('the exact stream URL is read back before and after the attach (item 3)', () => {
  const OTHER = `wss://kopichat-voice-gateway-other.us-central1.run.app/twilio/stream`;
  const OTHER_HTTPS = 'https://kopichat-voice-gateway-other.us-central1.run.app';
  const TB = { PROJECT_ID: 'demo-project', TWILIO_VOICE_FROM: '+6500000000', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: 'wss+wss_slash' };

  it('gateway script: a gateway whose PUBLIC_STREAM_URL is another host of its own inventory is not attached', () => {
    const sb = makeSandbox();
    sb.describe({ gatewayPublicUrl: OTHER, gatewayExtraUrls: [OTHER_HTTPS] });
    const r = sb.run(GATEWAY, BASE);
    expect(r.status).not.toBe(0);
    expect(telephonyUpdate(sb.gcloudCalls())).toBeUndefined();
  });

  it('telephony script: refuses to attach such a gateway, before any change', () => {
    const sb = makeSandbox();
    sb.describe({ gatewayPublicUrl: OTHER, gatewayExtraUrls: [OTHER_HTTPS] });
    const r = sb.run(TELEPHONY, TB);
    expect(r.status).not.toBe(0);
    expect(changes(sb.gcloudCalls())).toEqual([]);
  });

  it('telephony script: reads both services back with the exact URL before finishing, and fails if telephony carries another one', () => {
    const sb = makeSandbox();
    sb.describe({ voiceUrl: OTHER });
    const r = sb.run(TELEPHONY, TB);
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toMatch(/^Deployed:/m);
  });

  it('telephony script: finishes when both read back the derived URL', () => {
    const sb = makeSandbox();
    const r = sb.run(TELEPHONY, TB);
    expect(r.status).toBe(0);
    const reads = sb.gcloudCalls().filter(isTelephonyReadBack);
    expect(reads.length).toBeGreaterThanOrEqual(1);
  });
});

describe('deploy-telephony.sh: validates before it changes the local gcloud configuration (item 4)', () => {
  const configSets = (calls: Call[]) => calls.filter((c) => c.argv[0] === 'config' && c.argv[1] === 'set');
  it('a hostile caller ID read from the deployed service is refused with no `config set project`', () => {
    const sb = makeSandbox();
    sb.describe({ telephonyVoiceFrom: '+6500000000,FORCE_LIVE_DROP=resident:30' });
    const r = sb.run(TELEPHONY, { PROJECT_ID: 'demo-project', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: 'wss+wss_slash' });
    expect(r.status).not.toBe(0);
    expect(configSets(sb.gcloudCalls())).toEqual([]);
  });

  it('the read of the deployed caller ID names the project', () => {
    const sb = makeSandbox();
    sb.run(TELEPHONY, { PROJECT_ID: 'demo-project', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3', STREAM_SIGNATURE_FORMS: 'wss+wss_slash' });
    const reads = sb.gcloudCalls().filter(isTelephonyReadBack);
    expect(reads.length).toBeGreaterThan(0);
    for (const c of reads) expect(flagValue(c.argv, '--project')).toBe('demo-project');
  });
});

describe('helper CLIs flush their output (item 5, Node 26 loses stdout on process.exit after a write)', () => {
  it.each(['infra/stream-config.mjs', 'infra/check-twilio-account.mjs'])('%s never calls process.exit()', (file) => {
    expect(readFileSync(join(REPO, file), 'utf8')).not.toMatch(/process\.exit\(/);
  });

  it('gate-b-readback.sh prints its complete stdout every time, over repeated runs', () => {
    const sb = makeSandbox();
    for (let i = 0; i < 25; i++) {
      const r = sb.run('infra/gate-b-readback.sh', { PROJECT_ID: 'demo-project', STREAM_SIGNATURE_FORMS: 'wss+wss_slash', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3' });
      expect(r.stdout).toBe('B1 pass\nB2 pass\nB3 pass\nB4 skipped\nGATE B pass\n');
    }
  });
});
