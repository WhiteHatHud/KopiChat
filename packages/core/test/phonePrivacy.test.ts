import { describe, expect, it } from 'vitest';
import { isInternationalPhone, redactPhoneNumber, redactPhonesInObject } from '../src/phonePrivacy.js';

describe('redacting Singapore phone numbers for shared/demo screens', () => {
  it('keeps the +65 prefix and last four digits', () => {
    expect(redactPhoneNumber('+6591234567')).toBe('+65 •••• 4567');
    expect(redactPhoneNumber('+14155550123')).toBe('+•••• 0123');
  });

  it('recognises formatted international numbers only', () => {
    expect(isInternationalPhone('+65 9123 4567')).toBe(true);
    expect(isInternationalPhone('+65-9123-4567')).toBe(true);
    expect(isInternationalPhone('9123-4567')).toBe(false);
    expect(isInternationalPhone('2026-10-02-now-1')).toBe(false);
    expect(isInternationalPhone('+65 •••• 4567')).toBe(false);
    expect(isInternationalPhone('Call +6591234567 now')).toBe(false);
  });

  it('redacts every phone string recursively while leaving other values untouched', () => {
    const body = {
      residents: [
        {
          id: 'res-1',
          phone: '+6591234567',
          familyLookup: ['+6581112222', 'nok@example.sg'],
          callTime: '10:00',
          active: true,
          n: 3,
          none: null,
        },
      ],
      number: '+65 6333 4444',
    };
    expect(redactPhonesInObject(body)).toEqual({
      residents: [
        {
          id: 'res-1',
          phone: '+65 •••• 4567',
          familyLookup: ['+65 •••• 2222', 'nok@example.sg'],
          callTime: '10:00',
          active: true,
          n: 3,
          none: null,
        },
      ],
      number: '+65 •••• 4444',
    });
  });
});
