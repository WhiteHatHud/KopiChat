import { describe, expect, it } from 'vitest';
import { loadTelephonyConfig } from '../src/config.js';
import { renderCheckInTwiml, renderMediaStreamTwiml } from '../src/twilio.js';

/** A8: characterisation of the telephony configuration bounds and the TwiML the call starts with. */
describe('telephony configuration bounds (characterisation)', () => {
  const env = {
    PUBLIC_BASE_URL: 'https://telephony.example.run.app',
    TWILIO_ACCOUNT_SID: `AC${'a'.repeat(32)}`,
    TWILIO_API_KEY_SID: `SK${'b'.repeat(32)}`,
    TWILIO_API_KEY_SECRET: 'key-secret-value',
    TWILIO_AUTH_TOKEN: 'auth-token-value',
    TWILIO_VOICE_FROM: '+6531580000',
    GOOGLE_CLOUD_PROJECT: 'kopichat-prod',
    TASKS_INVOKER_SA: 'tasks@kopichat-prod.iam.gserviceaccount.com',
    TASK_CALLER_EMAILS: 'tasks@kopichat-prod.iam.gserviceaccount.com',
  };

  it.each([
    ['PORT', 1, 65535],
    ['RING_TIMEOUT_SEC', 10, 60],
    ['MAX_CALL_SEC', 60, 14400],
    ['MAX_CALL_ATTEMPTS', 1, 5],
    ['RETRY_DELAY_SEC', 30, 3600],
    ['DISPATCH_LOOKBACK_MIN', 1, 50],
    ['MAX_CONVERSATION_SEC', 90, 900],
  ])('%s accepts %i and %i and refuses one step outside', (name, min, max) => {
    expect(() => loadTelephonyConfig({ ...env, [name]: String(min) })).not.toThrow();
    expect(() => loadTelephonyConfig({ ...env, [name]: String(max) })).not.toThrow();
    expect(() => loadTelephonyConfig({ ...env, [name]: String(min - 1) })).toThrow(new RegExp(name));
    expect(() => loadTelephonyConfig({ ...env, [name]: String(max + 1) })).toThrow(new RegExp(name));
    expect(() => loadTelephonyConfig({ ...env, [name]: '1.5' })).toThrow(new RegExp(name));
  });

  it('accepts only secure URL schemes', () => {
    expect(() => loadTelephonyConfig({ ...env, VOICE_STREAM_URL: 'ws://gw.example/twilio/stream' })).toThrow(/must use wss/);
    expect(() => loadTelephonyConfig({ ...env, VOICE_STREAM_URL: 'https://gw.example/twilio/stream' })).toThrow(/must use wss/);
    expect(() => loadTelephonyConfig({ ...env, TWILIO_API_BASE_URL: 'http://api.twilio.test' })).toThrow(/must use https/);
    expect(loadTelephonyConfig({ ...env, VOICE_STREAM_URL: 'wss://gw.example/twilio/stream/' }).voiceStreamUrl).toBe('wss://gw.example/twilio/stream');
  });
});

describe('check-in TwiML (characterisation)', () => {
  const base = { residentId: 'res-1', callId: '2026-10-02-0', preferredName: 'Auntie Mei', sayVoice: 'Google.en-SG-Standard-A' };
  const stream = { streamUrl: 'wss://gw.example/twilio/stream', afterStreamUrl: 'https://t.example/twilio/after-stream?a=1&b=2' };

  it('bridges to the gateway only when the stream URL, token and return URL are all present', () => {
    const xml = renderCheckInTwiml({ ...base, ...stream, streamToken: 'tok' });
    expect(xml).toContain('<Connect><Stream url="wss://gw.example/twilio/stream">');
    expect(xml).toContain('<Redirect method="POST">https://t.example/twilio/after-stream?a=1&amp;b=2</Redirect>');
  });

  it.each([
    ['no stream token', { ...stream, streamToken: undefined }],
    ['no return URL', { streamUrl: stream.streamUrl, streamToken: 'tok' }],
    ['no stream URL', { afterStreamUrl: stream.afterStreamUrl, streamToken: 'tok' }],
    ['nothing configured', {}],
  ])('falls back to the spoken AI disclosure with %s, and never opens a stream', (_label, extra) => {
    const xml = renderCheckInTwiml({ ...base, ...extra });
    expect(xml).toContain('<Say voice="Google.en-SG-Standard-A" language="en-SG">');
    expect(xml).toContain('an AI assistant');
    expect(xml).not.toContain('<Stream');
    expect(xml).not.toContain('<Connect');
  });

  it('escapes markup in the values it puts into attributes', () => {
    const xml = renderMediaStreamTwiml({ residentId: 'r"<1>', callId: "c'&2", streamUrl: 'wss://gw.example/s?x="1"', streamToken: 'a<b', afterStreamUrl: 'https://t.example/a?b=1&c=2' });
    expect(xml).not.toMatch(/value="[^"]*[<>][^"]*"/);
    expect(xml).toContain('value="r&quot;&lt;1&gt;"');
    expect(xml).toContain('value="c&apos;&amp;2"');
    expect(xml).toContain('url="wss://gw.example/s?x=&quot;1&quot;"');
  });
});
