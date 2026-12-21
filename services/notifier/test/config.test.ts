import { describe, expect, it } from 'vitest';
import { parseNotifierConfig } from '../src/config.js';

const base = {
  PUBLIC_BASE_URL: 'https://kopichat-notifier.example.run.app/',
  TWILIO_ACCOUNT_SID: 'AC123',
  TWILIO_API_KEY_SID: 'SK123',
  TWILIO_API_KEY_SECRET: 'test-secret',
  TWILIO_SMS_FROM: '+6591230007',
  TWILIO_VOICE_FROM: '+6591230006',
  GOOGLE_CLOUD_PROJECT: 'kopichat-test',
  TASKS_INVOKER_SA: 'kopichat-tasks@kopichat-test.iam.gserviceaccount.com',
};

describe('parseNotifierConfig', () => {
  it('applies Singapore defaults and leaves email off without SendGrid settings', () => {
    const c = parseNotifierConfig(base);
    expect(c).toMatchObject({
      port: 8080,
      publicBaseUrl: 'https://kopichat-notifier.example.run.app',
      twilio: { smsFrom: '+6591230007', voiceFrom: '+6591230006', apiBaseUrl: 'https://api.twilio.com' },
      smsAllowedPrefixes: ['+65'],
      tasks: { project: 'kopichat-test', location: 'asia-southeast1', queue: 'notifications' },
      allowedCallers: [base.TASKS_INVOKER_SA],
      maxAttempts: 8,
      leaseSec: 60,
      sweepAgeSec: 120,
    });
    expect(c.email).toBeUndefined();
    expect(c.twilio.statusCallbackBaseUrl).toBeUndefined();
  });

  it('sends delivery reports to the telephony service when configured', () => {
    const c = parseNotifierConfig({ ...base, STATUS_CALLBACK_BASE_URL: 'https://kopichat-telephony.example.run.app/' });
    expect(c.twilio.statusCallbackBaseUrl).toBe('https://kopichat-telephony.example.run.app');
    expect(() => parseNotifierConfig({ ...base, STATUS_CALLBACK_BASE_URL: 'http://plain.example' })).toThrow(/STATUS_CALLBACK_BASE_URL must use https/);
  });

  it('enables email when both the key and the sender are set', () => {
    expect(parseNotifierConfig({ ...base, SENDGRID_API_KEY: 'k' }).email).toBeUndefined();
    expect(parseNotifierConfig({ ...base, EMAIL_FROM: 'alerts@example.sg' }).email).toBeUndefined();
    expect(parseNotifierConfig({ ...base, SENDGRID_API_KEY: 'k', EMAIL_FROM: 'alerts@example.sg' }).email).toEqual({
      apiKey: 'k',
      from: 'alerts@example.sg',
      fromName: 'KopiChat',
    });
  });

  it('reads overrides', () => {
    const c = parseNotifierConfig({
      ...base,
      SMS_ALLOWED_PREFIXES: '+65, +60',
      TASK_CALLER_EMAILS: 'a@x.iam.gserviceaccount.com,b@x.iam.gserviceaccount.com',
      NOTIFY_QUEUE: 'n2',
      MAX_DELIVERY_ATTEMPTS: '5',
      EMAIL_FROM_NAME: 'KopiChat AAC',
      SENDGRID_API_KEY: 'k',
      EMAIL_FROM: 'alerts@example.sg',
    });
    expect(c.smsAllowedPrefixes).toEqual(['+65', '+60']);
    expect(c.allowedCallers).toHaveLength(2);
    expect(c.tasks.queue).toBe('n2');
    expect(c.maxAttempts).toBe(5);
    expect(c.email?.fromName).toBe('KopiChat AAC');
  });

  it.each([
    [{ PUBLIC_BASE_URL: 'http://x.example' }, /https/],
    [{ PUBLIC_BASE_URL: 'nope' }, /valid URL/],
    [{ TWILIO_SMS_FROM: '9123-4567' }, /TWILIO_SMS_FROM must be an E.164/],
    [{ TWILIO_VOICE_FROM: undefined }, /TWILIO_VOICE_FROM is not set/],
    [{ TWILIO_API_KEY_SECRET: '' }, /TWILIO_API_KEY_SECRET/],
    [{ EMAIL_FROM: 'not-an-email' }, /EMAIL_FROM/],
    [{ SMS_ALLOWED_PREFIXES: '65' }, /SMS_ALLOWED_PREFIXES/],
    [{ SMS_ALLOWED_PREFIXES: ' , ' }, /SMS_ALLOWED_PREFIXES/],
    [{ MAX_DELIVERY_ATTEMPTS: '0' }, /MAX_DELIVERY_ATTEMPTS/],
    [{ DELIVERY_LEASE_SEC: '5' }, /DELIVERY_LEASE_SEC/],
  ])('rejects %o', (override, error) => {
    expect(() => parseNotifierConfig({ ...base, ...override })).toThrow(error);
  });

  it('never echoes secrets in errors', () => {
    try {
      parseNotifierConfig({ ...base, PORT: 'x' });
    } catch (err) {
      expect((err as Error).message).not.toContain('test-secret');
    }
  });
});
