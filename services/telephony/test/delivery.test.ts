import { describe, expect, it } from 'vitest';
import { extractOutboxId, parseTwilioDeliveryReport } from '../src/delivery.js';

const SM = 'SM0123456789abcdef0123456789abcdef';
const CA = 'CA0123456789ABCDEF0123456789ABCDEF';

describe('parseTwilioDeliveryReport', () => {
  it.each([
    ['queued', 'queued'],
    ['sent', 'sent'],
    ['delivered', 'delivered'],
    ['undelivered', 'undelivered'],
    ['failed', 'failed'],
  ])('maps SMS status %s', (twilio, status) => {
    expect(parseTwilioDeliveryReport({ MessageSid: SM, MessageStatus: twilio, To: '+6591230002' })).toEqual({ providerId: SM, status });
  });

  it('keeps the carrier error code and nothing else from the callback', () => {
    expect(parseTwilioDeliveryReport({ MessageSid: SM, MessageStatus: 'undelivered', ErrorCode: '30007', To: '+6591230002', From: '+6531580000' })).toEqual({
      providerId: SM,
      status: 'undelivered',
      errorCode: '30007',
    });
    expect(parseTwilioDeliveryReport({ MessageSid: SM, SmsStatus: 'sent', ErrorCode: '0' })).toEqual({ providerId: SM, status: 'sent' });
    expect(parseTwilioDeliveryReport({ MessageSid: SM, MessageStatus: 'failed', ErrorCode: '<script>' })).toEqual({ providerId: SM, status: 'failed' });
  });

  it.each([
    ['completed', 'answered'],
    ['in-progress', 'answered'],
    ['ringing', 'ringing'],
    ['no-answer', 'no_answer'],
    ['busy', 'busy'],
    ['canceled', 'canceled'],
  ])('maps call status %s', (twilio, status) => {
    expect(parseTwilioDeliveryReport({ CallSid: CA, CallStatus: twilio })).toEqual({ providerId: CA, status });
  });

  it('rejects unknown statuses and malformed SIDs', () => {
    expect(parseTwilioDeliveryReport({ MessageSid: SM, MessageStatus: 'mystery' })).toBeNull();
    expect(parseTwilioDeliveryReport({ MessageSid: SM })).toBeNull();
    expect(parseTwilioDeliveryReport({ CallSid: CA })).toBeNull();
    expect(parseTwilioDeliveryReport({ MessageSid: 'SM123', MessageStatus: 'sent' })).toBeNull();
    expect(parseTwilioDeliveryReport({})).toBeNull();
  });
});

describe('extractOutboxId', () => {
  it('accepts only a SHA-256 outbox id', () => {
    expect(extractOutboxId({ outboxId: 'a'.repeat(64) })).toBe('a'.repeat(64));
    expect(extractOutboxId({ outboxId: '../x' })).toBeNull();
    expect(extractOutboxId({ outboxId: ['a'.repeat(64)] })).toBeNull();
    expect(extractOutboxId(null)).toBeNull();
  });
});
