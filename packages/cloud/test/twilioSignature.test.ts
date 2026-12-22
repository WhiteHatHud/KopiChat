import { describe, expect, it } from 'vitest';
import { signTwilioWebhook, verifyTwilioWebhook } from '../src/index.js';
import * as telephonyTwilio from '../../../services/telephony/src/twilio.js';

// The worked example on Twilio's security page (plan R8): an independent known-answer vector.
const VECTOR = {
  token: '12345',
  url: 'https://example.com/myapp.php?foo=1&bar=2',
  params: { Digits: '1234', To: '+18005551212', From: '+14158675310', Caller: '+14158675310', CallSid: 'CA1234567890ABCDE' },
  signature: 'L/OH5YylLD5NRKLltdqwSvS0BnU=',
};

describe('twilio webhook signature (packages/cloud)', () => {
  it('signs the published Twilio vector to the published value', () => {
    expect(signTwilioWebhook(VECTOR.token, VECTOR.url, VECTOR.params)).toBe(VECTOR.signature);
    expect(verifyTwilioWebhook(VECTOR.token, VECTOR.url, VECTOR.params, VECTOR.signature)).toBe(true);
  });

  it('rejects a wrong token, a changed URL and changed params', () => {
    expect(verifyTwilioWebhook('other', VECTOR.url, VECTOR.params, VECTOR.signature)).toBe(false);
    expect(verifyTwilioWebhook(VECTOR.token, `${VECTOR.url}x`, VECTOR.params, VECTOR.signature)).toBe(false);
    expect(verifyTwilioWebhook(VECTOR.token, VECTOR.url, { ...VECTOR.params, Digits: '1' }, VECTOR.signature)).toBe(false);
  });

  it('returns false, without throwing, for a missing, empty or different-length header', () => {
    expect(verifyTwilioWebhook(VECTOR.token, VECTOR.url, VECTOR.params, undefined)).toBe(false);
    expect(verifyTwilioWebhook(VECTOR.token, VECTOR.url, VECTOR.params, '')).toBe(false);
    expect(verifyTwilioWebhook(VECTOR.token, VECTOR.url, VECTOR.params, 'short')).toBe(false);
    expect(verifyTwilioWebhook(VECTOR.token, VECTOR.url, VECTOR.params, `${VECTOR.signature}AA`)).toBe(false);
  });

  it('is still exported, as the same functions, from telephony', () => {
    expect(telephonyTwilio.signTwilioWebhook).toBe(signTwilioWebhook);
    expect(telephonyTwilio.verifyTwilioWebhook).toBe(verifyTwilioWebhook);
  });
});
