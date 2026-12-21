import { describe, expect, it } from 'vitest';
import { errorCode } from '../src/errorCode.js';

// The same table is in services/voice-gateway/test/errorCode.test.ts: the two copies of errorCode must agree.
const PHONE = '+6591234567';
const DIGITS = '6591234567';
class Subclass extends Error {}
class SubTypeError extends TypeError {}
const named = (name: string) => Object.assign(new Error('m'), { name });

describe('errorCode: a closed allow-list, so nothing personal can reach a log', () => {
  it.each([
    [Object.assign(new Error('m'), { code: 14 }), 'UNAVAILABLE'],
    [Object.assign(new Error('m'), { code: 0 }), 'OK'],
    [Object.assign(new Error('m'), { code: 16 }), 'UNAUTHENTICATED'],
    [Object.assign(new Error('m'), { code: 7 }), 'PERMISSION_DENIED'],
    [Object.assign(new Error('m'), { code: 'UNAVAILABLE' }), 'UNAVAILABLE'],
    [Object.assign(new Error('m'), { code: 'ECONNRESET' }), 'ECONNRESET'],
    [Object.assign(new Error('m'), { code: 'ABORTED' }), 'ABORTED'],
    [new TypeError('x'), 'TypeError'],
    [new SubTypeError('x'), 'TypeError'],
    [new RangeError('x'), 'RangeError'],
    [new Subclass('x'), 'Error'],
    [new Error('x'), 'Error'],
  ])('maps %# to %s', (err, expected) => {
    expect(errorCode(err)).toBe(expected);
  });

  it.each([
    ['a string code', Object.assign(new Error('m'), { code: PHONE })],
    ['a digits-only string code', Object.assign(new Error('m'), { code: DIGITS })],
    ['a number code', Object.assign(new Error('m'), { code: Number(DIGITS) })],
    ['a negative number code', Object.assign(new Error('m'), { code: -1 })],
    ['a fractional code', Object.assign(new Error('m'), { code: 1.5 })],
    ['a code just past the gRPC range', Object.assign(new Error('m'), { code: 17 })],
    ['a lower-case look-alike of a known code', Object.assign(new Error('m'), { code: 'unavailable' })],
    ['a mutable name', named(DIGITS)],
    ['a mutable name on a subclass', Object.assign(new Subclass('m'), { name: PHONE })],
    ['a thrown string', PHONE],
    ['a thrown number', Number(DIGITS)],
    ['null', null],
    ['an object with a code and a name', { code: DIGITS, name: DIGITS }],
  ])('never returns anything from %s', (_label, err) => {
    const out = errorCode(err);
    expect(out).not.toContain(DIGITS);
    expect(['unknown', 'Error']).toContain(out);
  });

  it('only ever returns a member of the fixed vocabulary', () => {
    const vocabulary = new Set([
      'OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS', 'PERMISSION_DENIED',
      'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS',
      'UNAUTHENTICATED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'TypeError', 'RangeError', 'SyntaxError',
      'ReferenceError', 'Error', 'unknown',
    ]);
    for (let n = -2; n < 40; n++) expect(vocabulary.has(errorCode(Object.assign(new Error('m'), { code: n })))).toBe(true);
    for (const s of ['', ' ', PHONE, 'UNAVAILABLE ', 'a'.repeat(1000)]) expect(vocabulary.has(errorCode(Object.assign(new Error('m'), { code: s })))).toBe(true);
  });
});
