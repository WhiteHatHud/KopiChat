const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_SG_TIMEZONE = 'Asia/Singapore';

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-SG', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatCache.set(timeZone, f);
  }
  return f;
}

function readZonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = Object.fromEntries(getFormatter(timeZone).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function zoneOffsetMs(date: Date, timeZone: string): number {
  const p = readZonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Converts a local wall-clock date + HH:mm in `timeZone` (default `Asia/Singapore`) to a UTC Date. */
export function sgtWallClockToUtc(date: string, time: string, timeZone = DEFAULT_SG_TIMEZONE): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const tm = HHMM_RE.exec(time);
  if (!tm) throw new Error(`Invalid time: ${time}`);
  const guess = Date.UTC(y, m - 1, d, Number(tm[1]), Number(tm[2]));
  const first = guess - zoneOffsetMs(new Date(guess), timeZone);
  const second = guess - zoneOffsetMs(new Date(first), timeZone);
  return new Date(Math.max(first, second));
}

export function formatZonedCalendarDate(instant: Date, timeZone = DEFAULT_SG_TIMEZONE): string {
  const p = readZonedParts(instant, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function shiftCalendarDate(date: string, days: number): string {
  const t = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

export function validateTimeZone(timeZone: string): boolean {
  try {
    getFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Computes the next daily check-in instant strictly after `now`. */
export function computeNextCheckInTime(callTime: string, timeZone: string, now: Date): Date {
  if (!HHMM_RE.test(callTime)) throw new Error(`Invalid time: ${callTime}`);
  if (!validateTimeZone(timeZone)) throw new Error(`Invalid time zone: ${timeZone}`);
  const today = formatZonedCalendarDate(now, timeZone);
  const candidate = sgtWallClockToUtc(today, callTime, timeZone);
  if (candidate.getTime() > now.getTime()) return candidate;
  return sgtWallClockToUtc(shiftCalendarDate(today, 1), callTime, timeZone);
}

/** Deterministic Cloud Tasks task ID so each senior is dialled at most once per scheduled day. */
export function buildScheduledDialId(residentId: string, localCallDate: string, attempt = 0): string {
  const safe = residentId.replace(/[^A-Za-z0-9_-]/g, '_');
  return `call-${safe}-${localCallDate}-${attempt}`;
}

/** Returns true when the senior's daily call time falls inside `(windowStart, windowEnd]`. */
export function isCheckInWindowDue(callTime: string, timeZone: string, windowStart: Date, windowEnd: Date): boolean {
  const next = computeNextCheckInTime(callTime, timeZone, windowStart);
  return next.getTime() <= windowEnd.getTime();
}
