const DAY_MS = 86_400_000;

export const MAX_CALL_MEDIA_RETENTION_DAYS = 3650;

export interface CallMediaRetention {
  days: number;
  expiredThrough: string;
}

const cutoffTimestamp = (days: number, now: Date) => new Date(now.getTime() - days * DAY_MS).toISOString();

export function computeMediaPurgeCutoff(policy: CallMediaRetention, now: Date): string {
  const current = cutoffTimestamp(policy.days, now);
  return policy.expiredThrough > current ? policy.expiredThrough : current;
}

export function updateRetentionWindow(
  previous: CallMediaRetention | undefined,
  days: number,
  now: Date,
): CallMediaRetention {
  const current = cutoffTimestamp(days, now);
  const prior = previous ? computeMediaPurgeCutoff(previous, now) : current;
  return { days, expiredThrough: prior > current ? prior : current };
}

export function computeMediaExpiry(startedAt: string, policy: CallMediaRetention): string | null {
  const time = Date.parse(startedAt);
  return Number.isFinite(time) ? new Date(time + policy.days * DAY_MS).toISOString() : null;
}
