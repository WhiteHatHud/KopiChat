import { describe, expect, it } from 'vitest';
import {
  buildCallbackDedupKey,
  extractDigitSequences,
  extractSpokenPhone,
  formatCallbackRequestSms,
  matchesKnownContact,
  prepareCallbackMessage,
  type ContactRequest,
} from '../src/callbackRequest.js';

const request = (over: Partial<ContactRequest> = {}): ContactRequest => ({ who: 'my daughter', confirmed: false, turn: 4, ...over });

describe('extractSpokenPhone (Singapore +65)', () => {
  it('reads an 8-digit Singapore mobile or landline dictated as figures', () => {
    expect(extractSpokenPhone('my daughter number is 9123 4567')).toBe('+6591234567');
    expect(extractSpokenPhone('81234567')).toBe('+6581234567');
    expect(extractSpokenPhone('ring her home line 6234 5678')).toBe('+6562345678');
  });

  it('reads a Singapore number dictated in words including "oh" for zero', () => {
    expect(extractSpokenPhone('nine oh one two, three four five six')).toBe('+6590123456');
    expect(extractSpokenPhone('eight zero one two three four five six')).toBe('+6580123456');
  });

  it('reads mixed words and digits', () => {
    expect(extractSpokenPhone('it is nine one 2345 six seven')).toBe('+6591234567');
  });

  it('preserves explicit international numbers', () => {
    expect(extractSpokenPhone('she is in London, +44 7700 900123')).toBe('+447700900123');
    expect(extractSpokenPhone('call +65 9123 4567')).toBe('+6591234567');
  });

  it('ignores non-phone digits elsewhere in the utterance', () => {
    expect(extractSpokenPhone('I told her twice in 2026, her number is 9123 4567')).toBe('+6591234567');
  });

  it('rejects multipliers, ambiguous multiple numbers, and invalid domestic prefixes', () => {
    expect(extractSpokenPhone('nine one double two three four five six')).toBeNull();
    expect(extractSpokenPhone('triple nine')).toBeNull();
    expect(extractSpokenPhone('either 9123 4567 or 8765 4321')).toBeNull();
    expect(extractSpokenPhone('her number is 1234')).toBeNull();
    expect(extractSpokenPhone('9123 45678')).toBeNull();
    expect(extractSpokenPhone('1234 5678')).toBeNull();
    expect(extractSpokenPhone('please ask my daughter')).toBeNull();
  });

  it('treats the same number repeated twice as one valid number', () => {
    expect(extractSpokenPhone('9123 4567, that is 91234567')).toBe('+6591234567');
  });

  it('breaks digit runs on non-digit words', () => {
    expect(extractDigitSequences('9123 and 4567').map((r) => r.digits)).toEqual(['9123', '4567']);
  });
});

describe('matchesKnownContact', () => {
  const family = { name: 'Wei Ling Tan', relationship: 'daughter', sms: '+6590000002' };

  it('matches on a name part or relationship', () => {
    expect(matchesKnownContact(family, 'my daughter Wei Ling')).toBe(true);
    expect(matchesKnownContact(family, 'Tan')).toBe(true);
    expect(matchesKnownContact(family, 'LING')).toBe(true);
    expect(matchesKnownContact(family, 'my daughter')).toBe(true);
  });

  it('does not match unrelated contacts or very short tokens', () => {
    expect(matchesKnownContact(family, 'my neighbour Auntie Susan')).toBe(false);
    expect(matchesKnownContact(family, 'my son')).toBe(false);
    expect(matchesKnownContact({ name: 'Jo', relationship: 'a friend' }, 'my neighbour')).toBe(false);
  });
});

describe('prepareCallbackMessage', () => {
  const ctx = {
    callId: 'call-1',
    preferredName: 'Auntie Lim',
    family: { name: 'Wei Ling Tan', relationship: 'daughter', sms: '+6590000002' },
  };

  it('texts registered next-of-kin immediately without waiting for approval', () => {
    const plan = prepareCallbackMessage(request({ who: 'my daughter Wei Ling' }), ctx);
    expect(plan?.needsApproval).toBe(false);
    expect(plan?.message.address).toBe('+6590000002');
    expect(plan?.message.recipient).toBe('family');
    expect(plan?.message.kind).toBe('contact_request');
  });

  it('holds dictated numbers for AAC staff approval', () => {
    const plan = prepareCallbackMessage(request({ who: 'my neighbour', number: '+6591112222', confirmed: true }), ctx);
    expect(plan?.needsApproval).toBe(true);
    expect(plan?.message.address).toBe('+6591112222');
    expect(plan?.message.recipient).toBe('contact');
  });

  it('does not hold when dictated number matches registered family', () => {
    const plan = prepareCallbackMessage(request({ who: 'Wei Ling', number: '+6590000002', confirmed: true }), ctx);
    expect(plan?.needsApproval).toBe(false);
    expect(plan?.message.recipient).toBe('family');
  });

  it('returns null when unconfirmed or unreachable', () => {
    expect(prepareCallbackMessage(request({ who: 'my neighbour', number: '+6591112222', confirmed: false }), ctx)).toBeNull();
    expect(prepareCallbackMessage(request({ who: 'my neighbour' }), ctx)).toBeNull();
    expect(prepareCallbackMessage(request({ who: 'my daughter' }), { callId: 'c', preferredName: 'Auntie Lim' })).toBeNull();
    const emailOnly = { callId: 'c', preferredName: 'Auntie Lim', family: { name: 'Wei Ling', email: 'weiling@example.sg' } };
    expect(prepareCallbackMessage(request({ who: 'Wei Ling' }), emailOnly)).toBeNull();
  });

  it('produces deterministic hashed deduplication keys', () => {
    const a = prepareCallbackMessage(request({ who: 'Wei Ling' }), ctx)!;
    const b = prepareCallbackMessage(request({ who: 'my daughter', turn: 9 }), ctx)!;
    expect(a.message.idempotencyKey).toBe(b.message.idempotencyKey);
    expect(a.message.idempotencyKey).not.toContain('+6590000002');
    expect(buildCallbackDedupKey('call-1', '+6590000002')).not.toBe(buildCallbackDedupKey('call-2', '+6590000002'));
  });
});

describe('formatCallbackRequestSms', () => {
  const body = formatCallbackRequestSms('Auntie Lim');

  it('fits a single GSM SMS segment without links or phone numbers', () => {
    expect(body.length).toBeLessThanOrEqual(160);
    expect(body).toMatch(/^[ -~]+$/);
    expect(body).not.toMatch(/https?:|\d{5,}/);
  });

  it('names KopiChat and omits health details', () => {
    expect(body).toContain('Auntie Lim would like a phone call from you');
    expect(body).toContain('KopiChat');
    expect(body).not.toMatch(/\b(health|unwell|ill|eating|lonely|emergency alert)\b/i);
  });
});
