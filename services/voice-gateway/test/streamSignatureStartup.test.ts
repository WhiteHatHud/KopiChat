import { describe, expect, it } from 'vitest';
import { readStreamSignatureConfig } from '../src/streamSignature.js';

// Startup validation as a deploy script exercises it (Phase 3F): a misconfigured Cloud Run revision
// must fail with a clear message that never carries a configured value.
const SECRET = 'synthetic-secret-sentinel-8841';
const cloudRun = {
  K_SERVICE: 'kopichat-voice-gateway',
  STREAM_SIGNATURE_MODE: 'enforce',
  TWILIO_AUTH_TOKEN: SECRET,
  TWILIO_AUTH_TOKEN_NEXT: `${SECRET}-next`,
  PUBLIC_STREAM_URL: 'wss://gateway.example.test/twilio/stream',
  STREAM_SIGNATURE_FORMS: 'wss+wss_slash',
};

function message(env: Record<string, string | undefined>): string {
  try {
    readStreamSignatureConfig(env);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('did not throw');
}

describe('readStreamSignatureConfig on Cloud Run, as the deploy scripts configure it', () => {
  it('starts with exactly the script-rendered values', () => {
    const c = readStreamSignatureConfig(cloudRun);
    expect(c.mode).toBe('enforce');
    expect(c.forms).toEqual(['wss', 'wss_slash']);
  });

  it('tells the operator a comma is the problem, since gcloud treats it as an item separator', () => {
    expect(message({ ...cloudRun, STREAM_SIGNATURE_FORMS: 'wss,wss_slash' })).toMatch(/comma.*\+|\+.*comma/i);
  });

  it.each([
    ['no mode', { STREAM_SIGNATURE_MODE: undefined }],
    ['report', { STREAM_SIGNATURE_MODE: 'report' }],
    ['a bogus mode', { STREAM_SIGNATURE_MODE: SECRET }],
    ['no forms', { STREAM_SIGNATURE_FORMS: undefined }],
    ['a bogus label', { STREAM_SIGNATURE_FORMS: `wss+${SECRET}` }],
    ['a comma list', { STREAM_SIGNATURE_FORMS: `wss,${SECRET}` }],
    ['no token', { TWILIO_AUTH_TOKEN: undefined }],
    ['no URL', { PUBLIC_STREAM_URL: undefined }],
    ['a URL with a port', { PUBLIC_STREAM_URL: `wss://gateway.example.test:443/twilio/stream?${SECRET}` }],
    ['an https URL', { PUBLIC_STREAM_URL: `https://gateway.example.test/twilio/stream/${SECRET}` }],
  ])('refuses %s with a message that carries no configured value', (_n, over) => {
    const m = message({ ...cloudRun, ...over });
    expect(m.length).toBeGreaterThan(10);
    expect(m).not.toContain(SECRET);
    expect(m).not.toContain('gateway.example.test');
  });
});
