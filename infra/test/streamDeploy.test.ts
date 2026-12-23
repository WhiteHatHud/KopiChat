import { describe, expect, it } from 'vitest';
import { STREAM_FORM_LABELS } from '../../services/voice-gateway/src/streamSignature.js';
import {
  FORM_LABELS,
  STREAM_PATH,
  checkQueueKnobs,
  checkStreamUrl,
  gateAStatic,
  gateAUrl,
  parseForms,
  renderGatewayEnv,
  renderGatewaySecrets,
  renderTelephonyAttach,
  renderTelephonyEnv,
  renderTelephonySecrets,
  streamUrl,
  validateRenderedList,
  validatePinnedVersion,
} from '../streamDeploy.mjs';

const PN = '123456789012';
const GOOD = {
  STREAM_SIGNATURE_MODE: 'enforce',
  STREAM_SIGNATURE_FORMS: 'wss+wss_slash',
  TWILIO_AUTH_TOKEN_SECRET_VERSION: '3',
};

describe('shared stream URL definition (plan 3.1, A2, A3)', () => {
  it('has the gateway label set, in the gateway order (parity)', () => {
    expect([...FORM_LABELS]).toEqual([...STREAM_FORM_LABELS]);
    expect(STREAM_PATH).toBe('/twilio/stream');
  });

  it('derives one wss URL from the project number and region', () => {
    expect(streamUrl(PN, 'us-central1')).toBe(`wss://kopichat-voice-gateway-${PN}.us-central1.run.app/twilio/stream`);
    expect(streamUrl(PN, undefined)).toBe(streamUrl(PN, 'us-central1'));
  });

  it.each([
    ['', 'us-central1'],
    ['12ab', 'us-central1'],
    ['123456789012', 'us central'],
    ['123456789012', 'us-central1/../x'],
    ['123456789012', 'https://evil'],
  ])('refuses a malformed project number or region (%s, %s)', (pn, region) => {
    expect(() => streamUrl(pn, region)).toThrow();
  });

  it.each([
    ['https://h.run.app/twilio/stream', /wss/],
    ['wss://h.run.app/twilio/stream/', /path/],
    ['wss://h.run.app/twilio/stream?x=1', /query/],
    ['wss://h.run.app/twilio/stream#f', /fragment/],
    ['wss://u:p@h.run.app/twilio/stream', /userinfo/],
    ['wss://h.run.app:443/twilio/stream', /port/],
    ['wss://h.run.app/twilio/other', /path/],
    ['not a url', /valid/],
  ])('A2 refuses %s', (url, why) => {
    expect(checkStreamUrl(url).join(' ')).toMatch(why);
  });

  it('A2 accepts the derived URL', () => {
    expect(checkStreamUrl(streamUrl(PN, 'us-central1'))).toEqual([]);
  });
});

describe('forms (A5)', () => {
  it('renders one, two and eight labels joined by + with no comma', () => {
    for (const raw of ['wss', 'wss+wss_slash', FORM_LABELS.join('+')]) {
      const r = parseForms(raw);
      expect(r.errors).toEqual([]);
      expect(r.rendered).toBe(raw);
      expect(r.rendered).not.toContain(',');
    }
  });

  it.each([
    ['', /empty|required/],
    ['wss,wss_slash', /comma/],
    ['wss+', /empty/],
    ['wss+nope', /unknown/],
    [' wss', /whitespace/],
    ['wss+wss', /duplicate/],
    ['WSS', /unknown/],
  ])('refuses %j', (raw, why) => {
    const r = parseForms(raw);
    expect(r.errors.join(' ')).toMatch(why);
  });

  it('never echoes a refused value', () => {
    expect(parseForms('SECRETVALUE+wss').errors.join(' ')).not.toContain('SECRETVALUE');
  });
});

describe('pinned secret versions', () => {
  it.each(['1', '3', '42'])('accepts %s', (v) => expect(validatePinnedVersion(v)).toBe(true));
  it.each(['', 'latest', 'LATEST', '0', '03', '-1', '1.5', ' 3', '3 ', '1e3', '$(id)', undefined])('refuses %j', (v) =>
    expect(validatePinnedVersion(v as string)).toBe(false));
});

describe('Gate A static (A1, A5)', () => {
  it('passes the approved configuration', () => {
    const r = gateAStatic(GOOD);
    expect(r.errors).toEqual([]);
    expect(r.rendered).toEqual({ mode: 'enforce', forms: 'wss+wss_slash', tokenVersion: '3', nextVersion: undefined });
  });

  it.each([
    [{ STREAM_SIGNATURE_MODE: undefined }, /A1.*STREAM_SIGNATURE_MODE/],
    [{ STREAM_SIGNATURE_MODE: '' }, /A1.*STREAM_SIGNATURE_MODE/],
    [{ STREAM_SIGNATURE_MODE: 'off' }, /enforce/],
    [{ STREAM_SIGNATURE_MODE: 'report' }, /enforce/],
    [{ STREAM_SIGNATURE_FORMS: undefined }, /STREAM_SIGNATURE_FORMS/],
    [{ STREAM_SIGNATURE_FORMS: 'wss,wss_slash' }, /comma/],
    [{ STREAM_SIGNATURE_FORMS: 'bogus' }, /unknown/],
    [{ TWILIO_AUTH_TOKEN_SECRET_VERSION: undefined }, /TWILIO_AUTH_TOKEN_SECRET_VERSION/],
    [{ TWILIO_AUTH_TOKEN_SECRET_VERSION: 'latest' }, /pinned/],
    [{ TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: 'latest' }, /TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION.*pinned/],
    [{ TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '3' }, /differ/],
    [{ FORCE_LIVE_DROP: 'resident:30' }, /FORCE_LIVE_DROP/],
  ])('refuses %j', (over, why) => {
    const r = gateAStatic({ ...GOOD, ...over });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors.join(' ')).toMatch(why);
  });

  it('accepts a distinct pinned NEXT version', () => {
    const r = gateAStatic({ ...GOOD, TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '4' });
    expect(r.errors).toEqual([]);
    expect(r.rendered.nextVersion).toBe('4');
  });

  it('never prints a refused value', () => {
    const r = gateAStatic({ ...GOOD, STREAM_SIGNATURE_MODE: 'SECRETMODE', TWILIO_AUTH_TOKEN_SECRET_VERSION: 'SECRETVER' });
    expect(r.errors.join(' ')).not.toMatch(/SECRET(MODE|VER)/);
  });
});

describe('Gate A URL (A2, A3)', () => {
  it('derives one URL', () => {
    const r = gateAUrl({}, PN, 'us-central1');
    expect(r.errors).toEqual([]);
    expect(r.url).toBe(streamUrl(PN, 'us-central1'));
  });

  it('refuses a PUBLIC_STREAM_URL or VOICE_STREAM_URL in the environment that differs from the definition', () => {
    expect(gateAUrl({ PUBLIC_STREAM_URL: 'wss://other.example/twilio/stream' }, PN, 'us-central1').errors.join(' ')).toMatch(/A3/);
    expect(gateAUrl({ VOICE_STREAM_URL: 'wss://other.example/twilio/stream' }, PN, 'us-central1').errors.join(' ')).toMatch(/A3/);
  });

  it('accepts an environment value that is byte for byte the definition', () => {
    const url = streamUrl(PN, 'us-central1');
    expect(gateAUrl({ PUBLIC_STREAM_URL: url, VOICE_STREAM_URL: url }, PN, 'us-central1').errors).toEqual([]);
  });

  it('refuses a bad region or project number', () => {
    expect(gateAUrl({}, 'abc', 'us-central1').errors.length).toBeGreaterThan(0);
    expect(gateAUrl({}, PN, 'a b').errors.length).toBeGreaterThan(0);
  });
});

describe('queue knobs', () => {
  it('defaults leave today\'s behaviour: 10 attempts, no duration flag', () => {
    expect(checkQueueKnobs({})).toEqual({ errors: [], maxAttempts: '10', maxRetryDuration: undefined });
  });
  it('accepts the drill values', () => {
    expect(checkQueueKnobs({ CALL_QUEUE_MAX_ATTEMPTS: '1', CALL_QUEUE_MAX_RETRY_DURATION: '0s' })).toEqual({
      errors: [],
      maxAttempts: '1',
      maxRetryDuration: '0s',
    });
  });
  it.each([
    [{ CALL_QUEUE_MAX_ATTEMPTS: '0' }, /CALL_QUEUE_MAX_ATTEMPTS/],
    [{ CALL_QUEUE_MAX_ATTEMPTS: 'many' }, /CALL_QUEUE_MAX_ATTEMPTS/],
    [{ CALL_QUEUE_MAX_ATTEMPTS: '1001' }, /CALL_QUEUE_MAX_ATTEMPTS/],
    [{ CALL_QUEUE_MAX_RETRY_DURATION: '10' }, /CALL_QUEUE_MAX_RETRY_DURATION/],
    [{ CALL_QUEUE_MAX_RETRY_DURATION: '-1s' }, /CALL_QUEUE_MAX_RETRY_DURATION/],
    [{ CALL_QUEUE_MAX_RETRY_DURATION: '1s; rm' }, /CALL_QUEUE_MAX_RETRY_DURATION/],
  ])('refuses %j', (env, why) => {
    expect(checkQueueKnobs(env).errors.join(' ')).toMatch(why);
  });
});

// ---------------------------------------------------------------------------------------------
// Rendered --set-env-vars / --set-secrets strings (review round 1, finding 3). gcloud treats every comma in
// the value as an item separator, so the COMPLETE string is built here and checked as a whole: parsed back the
// way gcloud parses it, compared with what was meant, and refused on any extra, duplicate or forbidden key.

const URL_ = streamUrl(PN, 'us-central1');
const GW_DERIVED = {
  GOOGLE_CLOUD_PROJECT: 'demo-project',
  GEMINI_LOCATION: 'us-central1',
  GEMINI_MODEL: 'gemini-3.8-live',
  RECORDINGS_BUCKET: 'demo-recordings',
  TELEPHONY_BASE_URL: `https://kopichat-telephony-${PN}.asia-southeast1.run.app`,
  TASKS_LOCATION: 'asia-southeast1',
  EMERGENCY_QUEUE: 'emergency-calls',
  TASKS_INVOKER_SA: 'kopichat-tasks@demo-project.iam.gserviceaccount.com',
  APP_BASE_URL: 'https://kopichat.web.app',
  PUBLIC_STREAM_URL: URL_,
};
const TEL_DERIVED = {
  PUBLIC_BASE_URL: `https://kopichat-telephony-${PN}.asia-southeast1.run.app`,
  TWILIO_VOICE_FROM: '+6500000000',
  GOOGLE_CLOUD_PROJECT: 'demo-project',
  TASKS_LOCATION: 'asia-southeast1',
  CALL_QUEUE: 'outbound-calls',
  TASKS_INVOKER_SA: 'kopichat-tasks@demo-project.iam.gserviceaccount.com',
  TASK_CALLER_EMAILS: 'kopichat-tasks@demo-project.iam.gserviceaccount.com',
};
const parse = (rendered: string) => Object.fromEntries(rendered.split(',').map((i) => [i.slice(0, i.indexOf('=')), i.slice(i.indexOf('=') + 1)]));

describe('renderGatewayEnv', () => {
  it('renders every item once, with the signature settings last, and nothing else', () => {
    const r = renderGatewayEnv(GOOD, GW_DERIVED);
    expect(r.errors).toEqual([]);
    const env = parse(r.rendered);
    expect(env.STREAM_SIGNATURE_MODE).toBe('enforce');
    expect(env.STREAM_SIGNATURE_FORMS).toBe('wss+wss_slash');
    expect(env.PUBLIC_STREAM_URL).toBe(URL_);
    expect(env).not.toHaveProperty('FORCE_LIVE_DROP');
    expect(Object.keys(env).length).toBe(Object.keys(GW_DERIVED).length + 2);
  });

  it('adds the optional breaker and turn-detection settings only when they are set', () => {
    const r = renderGatewayEnv(
      { ...GOOD, GATEWAY_COOLDOWN_SEC: '30', GATEWAY_TRANSIENT_FAILURES: '3', LIVE_SILENCE_MS: '800', SILENCE_PROMPT_INTERVALS_SEC: '10:20:30' },
      { ...GW_DERIVED, NOTIFIER_BASE_URL: 'https://kopichat-notifier-1.asia-southeast1.run.app', NOTIFY_QUEUE: 'notifications' },
    );
    expect(r.errors).toEqual([]);
    const env = parse(r.rendered);
    expect(env).toMatchObject({ GATEWAY_COOLDOWN_SEC: '30', GATEWAY_TRANSIENT_FAILURES: '3', LIVE_SILENCE_MS: '800', SILENCE_PROMPT_INTERVALS_SEC: '10:20:30', NOTIFY_QUEUE: 'notifications' });
    expect(env).not.toHaveProperty('SILENCE_PROMPTS');
  });

  const injections: Array<[string, Record<string, string>, string]> = [
    ['a comma that starts a forbidden key (GEMINI_MODEL)', { GEMINI_MODEL: 'x,FORCE_LIVE_DROP=resident:30' }, 'GEMINI_MODEL'],
    ['a comma that starts a forbidden key (breaker value)', { GATEWAY_COOLDOWN_SEC: '5,FORCE_LIVE_DROP=resident:30' }, 'GATEWAY_COOLDOWN_SEC'],
    ['a comma that smuggles an allowed key', { GATEWAY_TRANSIENT_FAILURES: '1,STREAM_SIGNATURE_MODE=off' }, 'GATEWAY_TRANSIENT_FAILURES'],
    ['a comma that duplicates a key', { LIVE_SILENCE_MS: '1,GEMINI_MODEL=evil' }, 'LIVE_SILENCE_MS'],
    ['a comma that starts an unknown key', { SILENCE_PROMPTS: '1,EXTRA=1' }, 'SILENCE_PROMPTS'],
    ['gcloud alternate delimiter syntax', { LIVE_END_OF_SPEECH_SENSITIVITY: '^@^A=1@FORCE_LIVE_DROP=1' }, 'LIVE_END_OF_SPEECH_SENSITIVITY'],
    ['a newline', { SILENCE_PROMPT_SEC: '1\nFORCE_LIVE_DROP=1' }, 'SILENCE_PROMPT_SEC'],
    ['an equals sign', { SILENCE_PROMPT_INTERVALS_SEC: 'a=b' }, 'SILENCE_PROMPT_INTERVALS_SEC'],
    ['a space', { SILENCE_PROMPT_INTERVALS_SEC: '1 2' }, 'SILENCE_PROMPT_INTERVALS_SEC'],
    ['a shell metacharacter', { SILENCE_PROMPTS: '$(id)' }, 'SILENCE_PROMPTS'],
    ['an empty value is not a setting', { GATEWAY_COOLDOWN_SEC: '' }, ''],
  ];
  it.each(injections)('refuses %s', (_n, extra, key) => {
    const r = renderGatewayEnv({ ...GOOD, ...extra }, GW_DERIVED);
    if (key === '') {
      expect(r.errors).toEqual([]); // an empty optional input is simply not set
      expect(r.rendered).not.toMatch(/GATEWAY_COOLDOWN_SEC/);
      return;
    }
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.rendered).toBe('');
    expect(r.errors.join(' ')).toContain(key);
    expect(r.errors.join(' ')).not.toMatch(/FORCE_LIVE_DROP=|resident:30|evil|\$\(id\)/);
  });

  it('refuses an injection through a value the script derives, not only through the operator inputs', () => {
    for (const key of Object.keys(GW_DERIVED)) {
      const r = renderGatewayEnv(GOOD, { ...GW_DERIVED, [key]: 'ok,FORCE_LIVE_DROP=1' });
      expect(r.errors.length, key).toBeGreaterThan(0);
      expect(r.rendered, key).toBe('');
    }
  });

  it('refuses a derived key that is not allowed, FORCE_LIVE_DROP first of all', () => {
    expect(renderGatewayEnv(GOOD, { ...GW_DERIVED, FORCE_LIVE_DROP: 'resident:30' }).errors.join(' ')).toMatch(/FORCE_LIVE_DROP/);
    expect(renderGatewayEnv(GOOD, { ...GW_DERIVED, SOMETHING_ELSE: '1' }).errors.join(' ')).toMatch(/SOMETHING_ELSE/);
  });

  it('refuses when the operator sets FORCE_LIVE_DROP in the environment, whatever else is valid', () => {
    expect(renderGatewayEnv({ ...GOOD, FORCE_LIVE_DROP: 'resident:30' }, GW_DERIVED).errors.join(' ')).toMatch(/FORCE_LIVE_DROP/);
  });

  it('refuses when a required item is missing', () => {
    const { PUBLIC_STREAM_URL: _omit, ...rest } = GW_DERIVED;
    expect(renderGatewayEnv(GOOD, rest).errors.join(' ')).toMatch(/PUBLIC_STREAM_URL/);
    expect(renderGatewayEnv({ ...GOOD, STREAM_SIGNATURE_MODE: undefined }, GW_DERIVED).errors.join(' ')).toMatch(/STREAM_SIGNATURE_MODE/);
  });

  it('refuses a mode other than enforce and an invalid forms list at the render too', () => {
    expect(renderGatewayEnv({ ...GOOD, STREAM_SIGNATURE_MODE: 'report' }, GW_DERIVED).errors.length).toBeGreaterThan(0);
    expect(renderGatewayEnv({ ...GOOD, STREAM_SIGNATURE_FORMS: 'wss,wss_slash' }, GW_DERIVED).errors.length).toBeGreaterThan(0);
  });
});

describe('renderGatewaySecrets', () => {
  it('pins the token and, when asked, a NEXT token', () => {
    expect(renderGatewaySecrets(GOOD)).toEqual({ errors: [], rendered: 'TWILIO_AUTH_TOKEN=twilio-auth-token:3' });
    expect(renderGatewaySecrets({ ...GOOD, TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION: '4' }).rendered).toBe(
      'TWILIO_AUTH_TOKEN=twilio-auth-token:3,TWILIO_AUTH_TOKEN_NEXT=twilio-auth-token:4',
    );
  });
  it.each(['latest', '3,TWILIO_AUTH_TOKEN_NEXT=twilio-auth-token:latest', '3,X=y', '$(id)', ''])('refuses the version %j', (v) => {
    const r = renderGatewaySecrets({ ...GOOD, TWILIO_AUTH_TOKEN_SECRET_VERSION: v });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.rendered).toBe('');
  });
});

describe('renderTelephonyEnv / renderTelephonySecrets / renderTelephonyAttach', () => {
  it('renders the telephony environment, with the stream URL only when it is passed', () => {
    const without = renderTelephonyEnv({}, TEL_DERIVED);
    expect(without.errors).toEqual([]);
    expect(parse(without.rendered)).not.toHaveProperty('VOICE_STREAM_URL');
    const withUrl = renderTelephonyEnv({ GATEWAY_COOLDOWN_SEC: '30' }, { ...TEL_DERIVED, VOICE_STREAM_URL: URL_ });
    expect(parse(withUrl.rendered)).toMatchObject({ VOICE_STREAM_URL: URL_, GATEWAY_COOLDOWN_SEC: '30' });
  });

  it.each([
    ['a breaker value', { GATEWAY_COOLDOWN_SEC: '1,FORCE_LIVE_DROP=resident:30' }, {}],
    ['a failure count', { GATEWAY_TRANSIENT_FAILURES: '1,VOICE_STREAM_URL=wss://evil.example/twilio/stream' }, {}],
    ['the voice number', {}, { TWILIO_VOICE_FROM: '+6500000000,FORCE_LIVE_DROP=1' }],
    ['the stream URL', {}, { VOICE_STREAM_URL: `${URL_},FORCE_LIVE_DROP=1` }],
  ])('refuses an injection through %s', (_n, env, derived) => {
    const r = renderTelephonyEnv(env, { ...TEL_DERIVED, ...derived });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.rendered).toBe('');
    expect(r.errors.join(' ')).not.toMatch(/FORCE_LIVE_DROP=|evil/);
  });

  it('refuses a derived key that is not allowed', () => {
    expect(renderTelephonyEnv({}, { ...TEL_DERIVED, FORCE_LIVE_DROP: '1' }).errors.join(' ')).toMatch(/FORCE_LIVE_DROP/);
  });

  it('pins the token and leaves the other three secrets at latest, nothing more', () => {
    const r = renderTelephonySecrets(GOOD);
    expect(r.errors).toEqual([]);
    expect(parse(r.rendered)).toEqual({
      TWILIO_ACCOUNT_SID: 'twilio-account-sid:latest',
      TWILIO_AUTH_TOKEN: 'twilio-auth-token:3',
      TWILIO_API_KEY_SID: 'twilio-api-key-sid:latest',
      TWILIO_API_KEY_SECRET: 'twilio-api-key-secret:latest',
    });
    expect(renderTelephonySecrets({ ...GOOD, TWILIO_AUTH_TOKEN_SECRET_VERSION: 'latest' }).errors.length).toBeGreaterThan(0);
  });

  it('renders the attach update as exactly one item, the shared URL', () => {
    expect(renderTelephonyAttach(URL_)).toEqual({ errors: [], rendered: `VOICE_STREAM_URL=${URL_}` });
    expect(renderTelephonyAttach(`${URL_},FORCE_LIVE_DROP=1`).errors.length).toBeGreaterThan(0);
    expect(renderTelephonyAttach(`${URL_}/`).errors.length).toBeGreaterThan(0);
    expect(renderTelephonyAttach('https://x.example/twilio/stream').errors.length).toBeGreaterThan(0);
  });
});

describe('validateRenderedList (the whole string, as gcloud would parse it)', () => {
  const opts = { allowedKeys: ['A', 'B'], requiredKeys: ['A'] };
  it('accepts a clean list', () => expect(validateRenderedList('A=1,B=two', opts).errors).toEqual([]));
  it.each([
    ['an unknown key', 'A=1,C=2', /C/],
    ['a duplicate key', 'A=1,A=2', /duplicate/],
    ['a missing required key', 'B=1', /A/],
    ['an item without a value', 'A=1,B=', /B/],
    ['an item without an equals sign', 'A=1,B', /item/],
    ['the alternate delimiter prefix', '^@^A=1@B=2', /delimiter/],
    ['a newline', 'A=1\nB=2', /A|B|item/],
    ['an empty string', '', /A/],
    ['a trailing comma', 'A=1,', /item/],
    ['a lowercase key', 'a=1', /a/],
  ])('refuses %s', (_n, text, why) => {
    const r = validateRenderedList(text, opts);
    expect(r.errors.join(' ')).toMatch(why);
  });
  it('never echoes a value', () => {
    expect(validateRenderedList('A=SECRETVALUE,Z=2', opts).errors.join(' ')).not.toContain('SECRETVALUE');
  });
});
