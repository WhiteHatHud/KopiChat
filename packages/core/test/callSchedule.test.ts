import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SG_TIMEZONE,
  buildScheduledDialId,
  computeNextCheckInTime,
  formatZonedCalendarDate,
  isCheckInWindowDue,
  sgtWallClockToUtc,
  validateTimeZone,
} from '../src/callSchedule.js';

describe('sgtWallClockToUtc', () => {
  it('converts Singapore wall-clock time (UTC+8)', () => {
    expect(sgtWallClockToUtc('2026-10-01', '09:00', DEFAULT_SG_TIMEZONE).toISOString()).toBe('2026-10-01T01:00:00.000Z');
  });

  it('handles DST in other time zones when explicitly passed', () => {
    expect(sgtWallClockToUtc('2026-07-01', '10:00', 'America/New_York').toISOString()).toBe('2026-07-01T14:00:00.000Z');
    expect(sgtWallClockToUtc('2026-12-01', '10:00', 'America/New_York').toISOString()).toBe('2026-12-01T15:00:00.000Z');
    expect(sgtWallClockToUtc('2026-03-08', '02:30', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(sgtWallClockToUtc('2026-11-01', '01:30', 'America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });

  it('rejects invalid times', () => {
    expect(() => sgtWallClockToUtc('2026-10-01', '25:00', 'Asia/Singapore')).toThrow(/Invalid time/);
  });
});

describe('computeNextCheckInTime', () => {
  it('returns today when the call time is still ahead in SGT', () => {
    const now = new Date('2026-10-01T01:30:00.000Z'); // 09:30 SGT
    expect(computeNextCheckInTime('10:00', 'Asia/Singapore', now).toISOString()).toBe('2026-10-01T02:00:00.000Z');
  });

  it('returns tomorrow when the call time has passed or is exactly now', () => {
    const now = new Date('2026-10-01T02:00:00.000Z'); // 10:00 SGT
    expect(computeNextCheckInTime('10:00', 'Asia/Singapore', now).toISOString()).toBe('2026-10-02T02:00:00.000Z');
  });

  it('uses the Singapore calendar date rather than UTC date', () => {
    const now = new Date('2026-09-30T17:00:00.000Z'); // 2026-10-01 01:00 SGT
    expect(computeNextCheckInTime('09:00', 'Asia/Singapore', now).toISOString()).toBe('2026-10-01T01:00:00.000Z');
  });

  it('crosses month and year boundaries', () => {
    const now = new Date('2026-12-31T06:00:00.000Z'); // 14:00 SGT on Dec 31
    expect(computeNextCheckInTime('09:00', 'Asia/Singapore', now).toISOString()).toBe('2027-01-01T01:00:00.000Z');
  });

  it('validates input', () => {
    expect(() => computeNextCheckInTime('9:00', 'Asia/Singapore', new Date())).toThrow(/Invalid time/);
    expect(() => computeNextCheckInTime('09:00', 'Mars/Olympus', new Date())).toThrow(/Invalid time zone/);
  });
});

describe('dispatcher helpers', () => {
  it('validates time zones', () => {
    expect(validateTimeZone('Asia/Singapore')).toBe(true);
    expect(validateTimeZone('Not/AZone')).toBe(false);
  });

  it('formats the local calendar date', () => {
    expect(formatZonedCalendarDate(new Date('2026-09-30T17:00:00.000Z'), 'Asia/Singapore')).toBe('2026-10-01');
    expect(formatZonedCalendarDate(new Date('2026-09-30T17:00:00.000Z'), 'Europe/London')).toBe('2026-09-30');
  });

  it('isCheckInWindowDue matches calls inside the dispatch window only', () => {
    const start = new Date('2026-10-01T01:59:00.000Z'); // 09:59 SGT
    const end = new Date('2026-10-01T02:00:00.000Z'); // 10:00 SGT
    expect(isCheckInWindowDue('10:00', 'Asia/Singapore', start, end)).toBe(true);
    expect(isCheckInWindowDue('10:01', 'Asia/Singapore', start, end)).toBe(false);
    expect(isCheckInWindowDue('09:59', 'Asia/Singapore', start, end)).toBe(false);
  });

  it('builds deterministic Cloud Tasks IDs with only allowed characters', () => {
    expect(buildScheduledDialId('res/1@x', '2026-10-01')).toBe('call-res_1_x-2026-10-01-0');
    expect(buildScheduledDialId('res-1', '2026-10-01', 2)).toBe('call-res-1-2026-10-01-2');
    expect(buildScheduledDialId('res-1', '2026-10-01')).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
