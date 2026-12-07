import { buildScheduledDialId, formatZonedCalendarDate, isCheckInWindowDue } from '@kopichat/core';
import { expect, it } from 'vitest';
import { makeResident, setup } from './helpers.js';

it('uses a saved per-senior Singapore call time on the next scheduler scan without changing other seniors or duplicating dial ids', async () => {
  const { app, store, as } = setup();
  await store.createResident(makeResident('res-1'));
  await store.createResident(makeResident('res-2'));
  try {
    const response = await app.inject({ method: 'PATCH', url: '/api/residents/res-1', ...as('staff'), payload: { callTime: '14:30' } });
    expect(response.statusCode).toBe(200);

    const active = await store.listActiveResidents();
    // 10:00:30 SGT = 02:00:30Z -> original 10:00 slot now matches res-2 only.
    const morningEnd = new Date('2026-10-02T02:00:30Z');
    const morningStart = new Date(morningEnd.getTime() - 5 * 60_000);
    const dueMorning = active.filter((r) => isCheckInWindowDue(r.callTime, r.timeZone, morningStart, morningEnd));
    expect(dueMorning.map((r) => r.id)).toEqual(['res-2']);
    expect(buildScheduledDialId('res-2', formatZonedCalendarDate(morningEnd, 'Asia/Singapore'), 0)).toBe('call-res-2-2026-10-02-0');

    // 14:30:30 SGT = 06:30:30Z -> updated 14:30 slot matches res-1 only.
    const afternoonEnd = new Date('2026-10-02T06:30:30Z');
    const afternoonStart = new Date(afternoonEnd.getTime() - 5 * 60_000);
    const dueAfternoon = active.filter((r) => isCheckInWindowDue(r.callTime, r.timeZone, afternoonStart, afternoonEnd));
    expect(dueAfternoon.map((r) => r.id)).toEqual(['res-1']);
    expect(buildScheduledDialId('res-1', formatZonedCalendarDate(afternoonEnd, 'Asia/Singapore'), 0)).toBe('call-res-1-2026-10-02-0');
  } finally {
    await app.close();
  }
});
