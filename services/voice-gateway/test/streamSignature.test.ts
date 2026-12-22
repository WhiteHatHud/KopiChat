import { signTwilioWebhook } from '@kopichat/cloud';
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readGatewayConfig } from '../src/config.js';
import {
  STREAM_FORM_LABELS,
  readStreamSignatureConfig,
  streamSignatureForms,
  verifyStreamHandshake,
  type StreamFormLabel,
  type StreamSignatureConfig,
} from '../src/streamSignature.js';

const URL_ = 'wss://gw.example.test/twilio/stream';
const TOKEN = 'tok-primary-synthetic';
const NEXT = 'tok-next-synthetic';

const enforceEnv = {
  STREAM_SIGNATURE_MODE: 'enforce',
  TWILIO_AUTH_TOKEN: TOKEN,
  PUBLIC_STREAM_URL: URL_,
  STREAM_SIGNATURE_FORMS: 'wss+wss_slash',
};

const gatewayBase = {
  GOOGLE_CLOUD_PROJECT: 'kopichat-test',
  RECORDINGS_BUCKET: 'kopichat-recordings',
  TELEPHONY_BASE_URL: 'https://telephony.example.run.app/',
  TASKS_INVOKER_SA: 'kopichat-tasks@kopichat-test.iam.gserviceaccount.com',
};

const sign = (token: string, url: string) => signTwilioWebhook(token, url, {});
const headersFor = (signature: string) => ['Host', 'gw.example.test', 'X-Twilio-Signature', signature];

describe('readStreamSignatureConfig (T-C)', () => {
  it('treats unset as off and ignores token and URL when off', () => {
    expect(readStreamSignatureConfig({}).mode).toBe('off');
    expect(readStreamSignatureConfig({ STREAM_SIGNATURE_MODE: 'off', TWILIO_AUTH_TOKEN: TOKEN, PUBLIC_STREAM_URL: 'not a url' }).mode).toBe('off');
  });

  it('rejects an unknown mode', () => {
    expect(() => readStreamSignatureConfig({ STREAM_SIGNATURE_MODE: 'strict' })).toThrow(/STREAM_SIGNATURE_MODE/);
  });

  it('on Cloud Run (K_SERVICE set) only enforce may start', () => {
    const run = { K_SERVICE: 'voice-gateway' };
    expect(() => readStreamSignatureConfig({ ...run })).toThrow(/enforce/);
    expect(() => readStreamSignatureConfig({ ...run, STREAM_SIGNATURE_MODE: 'off' })).toThrow(/enforce/);
    expect(() => readStreamSignatureConfig({ ...run, ...enforceEnv, STREAM_SIGNATURE_MODE: 'report' })).toThrow(/enforce/);
    expect(readStreamSignatureConfig({ ...run, ...enforceEnv }).mode).toBe('enforce');
  });

  it('report and enforce need a token and a URL', () => {
    for (const mode of ['report', 'enforce']) {
      const env = { ...enforceEnv, STREAM_SIGNATURE_MODE: mode };
      expect(() => readStreamSignatureConfig({ ...env, TWILIO_AUTH_TOKEN: undefined })).toThrow(/TWILIO_AUTH_TOKEN/);
      expect(() => readStreamSignatureConfig({ ...env, TWILIO_AUTH_TOKEN: '  ' })).toThrow(/TWILIO_AUTH_TOKEN/);
      expect(() => readStreamSignatureConfig({ ...env, PUBLIC_STREAM_URL: undefined })).toThrow(/PUBLIC_STREAM_URL/);
    }
  });

  it('enforce needs a named, known forms list; report defaults to all eight and a set list limits it', () => {
    expect(() => readStreamSignatureConfig({ ...enforceEnv, STREAM_SIGNATURE_FORMS: undefined })).toThrow(/STREAM_SIGNATURE_FORMS/);
    expect(() => readStreamSignatureConfig({ ...enforceEnv, STREAM_SIGNATURE_FORMS: '' })).toThrow(/STREAM_SIGNATURE_FORMS/);
    expect(() => readStreamSignatureConfig({ ...enforceEnv, STREAM_SIGNATURE_FORMS: 'wss+nope' })).toThrow(/unknown/);
    const report = { ...enforceEnv, STREAM_SIGNATURE_MODE: 'report' };
    expect(readStreamSignatureConfig({ ...report, STREAM_SIGNATURE_FORMS: undefined }).forms).toEqual([...STREAM_FORM_LABELS]);
    expect(readStreamSignatureConfig({ ...report, STREAM_SIGNATURE_FORMS: 'https_slash' }).forms).toEqual(['https_slash']);
  });

  it('parses + separated labels and rejects commas and empty entries', () => {
    expect(readStreamSignatureConfig({ ...enforceEnv, STREAM_SIGNATURE_FORMS: ' wss + https_443 ' }).forms).toEqual(['wss', 'https_443']);
    for (const bad of ['wss,wss_slash', 'wss++https', '+wss', 'wss+', '+', ' ']) {
      expect(() => readStreamSignatureConfig({ ...enforceEnv, STREAM_SIGNATURE_FORMS: bad })).toThrow(/STREAM_SIGNATURE_FORMS/);
    }
  });

  it('validates PUBLIC_STREAM_URL and strips trailing slashes as telephony does', () => {
    expect(readStreamSignatureConfig({ ...enforceEnv, PUBLIC_STREAM_URL: `${URL_}//` }).url).toBe(URL_);
    for (const bad of [
      'https://gw.example.test/twilio/stream',
      'ws://gw.example.test/twilio/stream',
      'wss://gw.example.test/other',
      'wss://gw.example.test/twilio/stream/extra',
      'wss://gw.example.test/twilio/stream?x=1',
      'wss://gw.example.test/twilio/stream?',
      'wss://gw.example.test/twilio/stream#f',
      'wss://user:pw@gw.example.test/twilio/stream',
      'wss://gw.example.test:8443/twilio/stream',
      'wss://gw.example.test:443/twilio/stream',
      'wss://gw.example.test',
      'nonsense',
    ]) {
      expect(() => readStreamSignatureConfig({ ...enforceEnv, PUBLIC_STREAM_URL: bad }), bad).toThrow(/PUBLIC_STREAM_URL/);
    }
  });

  it('reads the optional second token and never echoes a token in an error', () => {
    const c = readStreamSignatureConfig({ ...enforceEnv, TWILIO_AUTH_TOKEN_NEXT: NEXT });
    expect(c.tokens).toEqual({ primary: TOKEN, next: NEXT });
    let message = '';
    try {
      readStreamSignatureConfig({ ...enforceEnv, TWILIO_AUTH_TOKEN_NEXT: NEXT, STREAM_SIGNATURE_MODE: 'bogus' });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(TOKEN);
    expect(message).not.toContain(NEXT);
  });

  it('is part of the gateway config', () => {
    expect(readGatewayConfig(gatewayBase).streamSignature.mode).toBe('off');
    expect(readGatewayConfig({ ...gatewayBase, ...enforceEnv }).streamSignature.mode).toBe('enforce');
    expect(() => readGatewayConfig({ ...gatewayBase, K_SERVICE: 'voice-gateway' })).toThrow(/STREAM_SIGNATURE_MODE/);
  });
});

describe('streamSignatureForms', () => {
  it('lists the eight signed strings', () => {
    expect(streamSignatureForms(URL_)).toEqual({
      wss: 'wss://gw.example.test/twilio/stream',
      wss_slash: 'wss://gw.example.test/twilio/stream/',
      https: 'https://gw.example.test/twilio/stream',
      https_slash: 'https://gw.example.test/twilio/stream/',
      wss_443: 'wss://gw.example.test:443/twilio/stream',
      wss_slash_443: 'wss://gw.example.test:443/twilio/stream/',
      https_443: 'https://gw.example.test:443/twilio/stream',
      https_slash_443: 'https://gw.example.test:443/twilio/stream/',
    });
  });
});

function config(over: Partial<StreamSignatureConfig> = {}): StreamSignatureConfig {
  return { ...readStreamSignatureConfig({ ...enforceEnv, STREAM_SIGNATURE_FORMS: STREAM_FORM_LABELS.join('+') }), ...over };
}

describe('verifyStreamHandshake', () => {
  it.each(STREAM_FORM_LABELS)('accepts a header signed over form %s when it is listed (T-P)', (label) => {
    const signed = streamSignatureForms(URL_)[label];
    const only = config({ forms: [label] });
    const v = verifyStreamHandshake(only, { target: '/twilio/stream', rawHeaders: headersFor(sign(TOKEN, signed)) });
    expect(v).toMatchObject({ ok: true, reason: 'match', label, tokenSlot: 'primary' });
  });

  it('refuses a valid signature over an unlisted form, naming it only as a diagnostic', () => {
    const c = config({ forms: ['wss'] });
    const v = verifyStreamHandshake(c, { target: '/twilio/stream', rawHeaders: headersFor(sign(TOKEN, streamSignatureForms(URL_).wss_slash)) });
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('mismatch');
    expect(v.diagnostic).toEqual(['wss_slash']);
  });

  it('accepts the next token with tokenSlot next', () => {
    const c = config({ tokens: { primary: TOKEN, next: NEXT } });
    const v = verifyStreamHandshake(c, { target: '/twilio/stream', rawHeaders: headersFor(sign(NEXT, URL_)) });
    expect(v).toMatchObject({ ok: true, label: 'wss', tokenSlot: 'next' });
  });

  it('after the cutover, the old token is rejected, and so is any token that is neither primary nor next (T-K)', () => {
    const OLD = 'tok-old-synthetic';
    const both = config({ tokens: { primary: OLD, next: NEXT } });
    expect(verifyStreamHandshake(both, { target: '/twilio/stream', rawHeaders: headersFor(sign(OLD, URL_)) }).ok).toBe(true);
    expect(verifyStreamHandshake(both, { target: '/twilio/stream', rawHeaders: headersFor(sign(NEXT, URL_)) }).ok).toBe(true);
    const cutover = config({ tokens: { primary: NEXT } });
    expect(verifyStreamHandshake(cutover, { target: '/twilio/stream', rawHeaders: headersFor(sign(NEXT, URL_)) }).ok).toBe(true);
    expect(verifyStreamHandshake(cutover, { target: '/twilio/stream', rawHeaders: headersFor(sign(OLD, URL_)) })).toMatchObject({ ok: false, reason: 'mismatch' });
    expect(verifyStreamHandshake(cutover, { target: '/twilio/stream', rawHeaders: headersFor(sign('tok-third', URL_)) }).ok).toBe(false);
  });

  it('refuses when there is no token at runtime (fail closed)', () => {
    const v = verifyStreamHandshake(config({ tokens: {} }), { target: '/twilio/stream', rawHeaders: headersFor(sign(TOKEN, URL_)) });
    expect(v).toMatchObject({ ok: false, reason: 'error' });
  });

  it.each([
    ['missing', [] as string[]],
    ['empty', ['X-Twilio-Signature', '']],
    ['too long', ['X-Twilio-Signature', 'A'.repeat(64)]],
    ['not base64 sha1', ['X-Twilio-Signature', 'SIG_SECRET']],
  ])('refuses a %s signature header (T-N)', (_n, rawHeaders) => {
    const v = verifyStreamHandshake(config(), { target: '/twilio/stream', rawHeaders });
    expect(v.ok).toBe(false);
    expect(['missing', 'malformed']).toContain(v.reason);
  });

  it('refuses a wrong signature, wrong host and wrong path', () => {
    const t = '/twilio/stream';
    expect(verifyStreamHandshake(config(), { target: t, rawHeaders: headersFor(sign('wrong-token', URL_)) }).reason).toBe('mismatch');
    expect(verifyStreamHandshake(config(), { target: t, rawHeaders: headersFor(sign(TOKEN, 'wss://evil.example.test/twilio/stream')) }).reason).toBe('mismatch');
    expect(verifyStreamHandshake(config(), { target: t, rawHeaders: headersFor(sign(TOKEN, 'wss://gw.example.test/other')) }).reason).toBe('mismatch');
  });

  it('refuses duplicate signature headers, as two lines and as one joined value, even when one is valid', () => {
    const good = sign(TOKEN, URL_);
    const lines = verifyStreamHandshake(config(), { target: '/twilio/stream', rawHeaders: ['X-Twilio-Signature', good, 'x-twilio-signature', good] });
    expect(lines).toMatchObject({ ok: false, reason: 'malformed' });
    const joined = verifyStreamHandshake(config(), { target: '/twilio/stream', rawHeaders: headersFor(`${good}, ${good}`) });
    expect(joined).toMatchObject({ ok: false, reason: 'malformed' });
    const mixed = verifyStreamHandshake(config(), { target: '/twilio/stream', rawHeaders: ['X-Twilio-Signature', 'junk', 'X-Twilio-Signature', good] });
    expect(mixed.ok).toBe(false);
  });

  it('refuses a query on the request target even with a signature valid for the bare URL', () => {
    const good = sign(TOKEN, URL_);
    expect(verifyStreamHandshake(config(), { target: '/twilio/stream?x=1', rawHeaders: headersFor(good) })).toMatchObject({ ok: false, reason: 'bad_target' });
    expect(verifyStreamHandshake(config(), { target: '/twilio/stream?x=1', rawHeaders: headersFor(sign(TOKEN, `${URL_}?x=1`)) }).ok).toBe(false);
    expect(verifyStreamHandshake(config(), { target: '/twilio/stream/', rawHeaders: headersFor(good) }).reason).toBe('bad_target');
    expect(verifyStreamHandshake(config(), { target: '/twilio/stream?', rawHeaders: headersFor(good) }).reason).toBe('bad_target');
  });

  it('refuses the signature-settings header and a SHA-256 signature', () => {
    const good = sign(TOKEN, URL_);
    const withSettings = verifyStreamHandshake(config(), {
      target: '/twilio/stream',
      rawHeaders: [...headersFor(good), 'X-Twilio-Webhooks-Signature-Settings', 'key=abc,algorithm=HMAC_SHA256'],
    });
    expect(withSettings).toMatchObject({ ok: false, reason: 'settings_header' });
    const sha256 = createHmac('sha256', TOKEN).update(URL_).digest('base64'); // 44 characters, not a SHA-1 value
    expect(verifyStreamHandshake(config(), { target: '/twilio/stream', rawHeaders: headersFor(sha256) })).toMatchObject({ ok: false, reason: 'malformed' });
    const wrongValue = 'AAAAAAAAAAAAAAAAAAAAAAAAAAA='; // right shape, wrong value
    expect(verifyStreamHandshake(config(), { target: '/twilio/stream', rawHeaders: headersFor(wrongValue) }).reason).toBe('mismatch');
  });

  it('never carries a signature, token or URL in a verdict', () => {
    const good = sign(TOKEN, URL_);
    const v = JSON.stringify(verifyStreamHandshake(config(), { target: '/twilio/stream?q=SECRET_Q', rawHeaders: headersFor(good) }));
    for (const secret of [good, TOKEN, 'SECRET_Q', 'gw.example.test']) expect(v).not.toContain(secret);
  });

  it('reports the matching label, not the order of the list', () => {
    const labels: StreamFormLabel[] = ['wss_slash', 'wss'];
    const v = verifyStreamHandshake(config({ forms: labels }), { target: '/twilio/stream', rawHeaders: headersFor(sign(TOKEN, URL_)) });
    expect(v.label).toBe('wss');
  });
});
