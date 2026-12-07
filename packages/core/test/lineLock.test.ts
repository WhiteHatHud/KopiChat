import { describe, expect, it } from 'vitest';
import {
  acquireLineLock,
  buildManualCallId,
  isLineOccupied,
  nextManualCallNumber,
  remainingManualCallWaitMs,
} from '../src/lineLock.js';

const NOW = new Date('2026-10-02T01:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

describe('per-senior line lock', () => {
  it('is free when vacant or expired, and never busy for its own call', () => {
    expect(isLineOccupied(undefined, NOW)).toBe(false);
    expect(isLineOccupied({ callId: 'a', at: NOW.toISOString(), until: NOW.toISOString() }, NOW)).toBe(false);
    expect(isLineOccupied({ callId: 'a', at: NOW.toISOString(), until: later(1) }, NOW)).toBe(true);
    expect(isLineOccupied({ callId: 'a', at: NOW.toISOString(), until: later(60_000) }, NOW, 'a')).toBe(false);
  });

  it('acquires, extends, rejects concurrent callers, and takes over expired locks', () => {
    const held = acquireLineLock(undefined, 'a', NOW, 60_000)!;
    expect(held).toEqual({ callId: 'a', at: NOW.toISOString(), until: later(60_000) });
    expect(acquireLineLock(held, 'b', NOW, 60_000)).toBeNull();

    const extended = acquireLineLock(held, 'a', new Date(NOW.getTime() + 30_000), 600_000)!;
    expect(extended).toEqual({ callId: 'a', at: NOW.toISOString(), until: later(630_000) });

    const stale = { callId: 'a', at: NOW.toISOString(), until: NOW.toISOString() };
    expect(acquireLineLock(stale, 'b', NOW, 60_000)).toMatchObject({ callId: 'b' });
  });
});

describe('manual staff call numbering', () => {
  it('numbers manual calls per day and enforces cooldowns', () => {
    expect(buildManualCallId('2026-10-02', 1)).toBe('2026-10-02-now-1');
    expect(nextManualCallNumber('2026-10-02', undefined)).toBe(1);
    expect(nextManualCallNumber('2026-10-02', '2026-10-02-now-1')).toBe(2);
    expect(nextManualCallNumber('2026-10-02', '2026-10-02-now-9')).toBe(10);
    expect(nextManualCallNumber('2026-10-03', '2026-10-02-now-4')).toBe(1);
    expect(nextManualCallNumber('2026-10-02', '2026-10-02-0')).toBe(1);

    expect(remainingManualCallWaitMs(undefined, NOW, 600_000)).toBe(0);
    expect(remainingManualCallWaitMs(NOW.toISOString(), new Date(NOW.getTime() + 60_000), 600_000)).toBe(540_000);
    expect(remainingManualCallWaitMs(NOW.toISOString(), new Date(NOW.getTime() + 600_000), 600_000)).toBe(0);
  });
});
