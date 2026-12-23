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
  streamUrl,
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
