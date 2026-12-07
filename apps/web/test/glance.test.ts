import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FamilyDashboardView } from '../src/components/FamilyDashboardView';
import {
  buildLatestDomainTiles,
  buildNokDayGrid,
  CELL_STATES,
  countConsecutiveMissedDays,
  describeLastContactLevel,
  evaluateTrendDirection,
  extractDayNumber,
  extractLeadSentence,
  formatLatestCallHeading,
  formatNextCallSchedule,
  formatShortCalendarDay,
  formatStaffTagMeta,
  formatTodayCallReminder,
  formatTrendDelta,
  formatTrendFrequency,
  GLANCE_LEGEND,
  isSingleOccurrence,
  resolveDayCellState,
  summarizeNokStatus,
  type FamilyDay,
  type FamilyStatusInput,
} from '../src/glance';
import { SEVERITY } from '../src/signals';
import type { DomainStates, FamilyDashboard, FamilyGlance, TagTrend } from '../src/types';

const quiet: DomainStates = { body: 'unmentioned', food: 'unmentioned', sleep: 'unmentioned', mood: 'unmentioned', social: 'unmentioned', activity: 'unmentioned' };
const today: DomainStates = { ...quiet, body: 'mixed', food: 'concern', sleep: 'good' };
const trend = (o: Partial<TagTrend> = {}): TagTrend => ({
  id: 'food.ate_little',
  label: 'Ate little',
  domain: 'food',
  polarity: 'concern',
  last: 4,
  previous: 1,
  lastCalls: 7,
  previousCalls: 7,
  direction: 'more',
  ...o,
});
type Call = FamilyDashboard['calls'][number];
const call = (startedAt: string, connected: boolean, o: Partial<Call> = {}): Call => ({ startedAt, connected, durationSec: connected ? 240 : null, summary: null, ...o });
const day = (date: string, domains: DomainStates | null, tagged = domains !== null): FamilyGlance['days'][number] => ({ date, tagged, domains });
const kinds = (days: FamilyDay[]) => days.map((d) => d.kind);

describe('glance helpers', () => {
  it('gives every state a symbol and a word, and never shows silence or a gap as good', () => {
    for (const s of Object.values(CELL_STATES)) {
      expect(s.symbol).not.toBe('');
      expect(s.word).not.toBe('');
    }
    expect(new Set(GLANCE_LEGEND.map((s) => CELL_STATES[s].symbol)).size).toBe(GLANCE_LEGEND.length);
    expect(CELL_STATES.unmentioned.tone).not.toBe(CELL_STATES.good.tone);
    expect(CELL_STATES.nodata.tone).toBe('quiet');
    for (const s of ['unmentioned', 'nodata', 'missed', 'nocall', 'notyet', 'notshared'] as const) expect(CELL_STATES[s].sev).toBe('none');
    expect(CELL_STATES.notes.sev).toBe('system');
    expect(new Set(['missed', 'nocall', 'notyet'].map((s) => CELL_STATES[s as 'missed'].tone)).size).toBe(3);
  });

  it("draws a state with a staff indicator in that indicator's symbol, so next-of-kin and staff read the same marks", () => {
    for (const s of ['good', 'mixed', 'concern', 'unmentioned', 'nodata', 'notes', 'notshared'] as const) {
      expect(CELL_STATES[s].symbol).toBe(SEVERITY[CELL_STATES[s].sev].symbol);
    }
  });

  it('labels days, the latest call and the next call in Singapore time', () => {
    expect(formatShortCalendarDay('2026-10-01')).toBe('1 Oct');
    expect(extractDayNumber('2026-09-07')).toBe('7');
    // 14:00 SGT on 5 Oct
    const now = new Date('2026-10-05T06:00:00.000Z');
    // 10:02 SGT is 02:02 UTC
    expect(formatLatestCallHeading('2026-10-05T02:02:00.000Z', now)).toBe("Today's call, 10:02");
    expect(formatLatestCallHeading('2026-10-04T02:02:00.000Z', now)).toBe("Yesterday's call, 10:02");
    expect(formatLatestCallHeading('2026-10-01T02:02:00.000Z', now)).toBe('Latest call, 1 Oct, 10:02');
    expect(formatNextCallSchedule('2026-10-06T02:00:00.000Z', now)).toBe('Tomorrow, 10:00 (Singapore time)');
    expect(formatNextCallSchedule(null, now)).toBe('No upcoming call');
    expect(formatTodayCallReminder('2026-10-05T10:00:00.000Z', now)).toBe("Today's call is at 18:00.");
    expect(formatTodayCallReminder('2026-10-06T02:00:00.000Z', now)).toBe('');
    expect(formatTodayCallReminder(null, now)).toBe('');
  });

  it('keeps only the first sentence of a headline, past titles like Mdm.', () => {
    expect(extractLeadSentence('Enjoyed hearing from her daughter; still has little appetite.')).toBe('Enjoyed hearing from her daughter; still has little appetite.');
    expect(extractLeadSentence('KopiChat let the care team know. Care team follow-up: Not started.')).toBe('KopiChat let the care team know.');
    expect(extractLeadSentence('Mdm. Lim visited. They had kopi.')).toBe('Mdm. Lim visited.');
    expect(extractLeadSentence('Ate 2.5 bowls of porridge today')).toBe('Ate 2.5 bowls of porridge today');
    expect(extractLeadSentence(null)).toBe('');
  });

  it('describes tag trends in words, and which way they are going', () => {
    expect(formatTrendFrequency(trend())).toBe('4 of last 7 calls');
    expect(formatTrendFrequency(trend({ last: 1, lastCalls: 1 }))).toBe('1 of last 1 call');
    expect(formatTrendDelta(trend())).toBe('more often (was 1 of 7)');
    expect(formatTrendDelta(trend({ direction: 'less', previous: 5 }))).toBe('less often (was 5 of 7)');
    expect(formatTrendDelta(trend({ direction: 'same' }))).toBe('about the same as before');
    expect(formatTrendDelta(trend({ direction: null }))).toBe('');
    expect(isSingleOccurrence(trend({ last: 1 }))).toBe(true);
    expect(isSingleOccurrence(trend())).toBe(false);
    expect(evaluateTrendDirection(trend())).toBe('worse');
    expect(evaluateTrendDirection(trend({ direction: 'less' }))).toBe('better');
    expect(evaluateTrendDirection(trend({ polarity: 'positive', direction: 'less' }))).toBe('worse');
    expect(evaluateTrendDirection(trend({ polarity: 'positive', direction: 'more' }))).toBe('better');
    expect(evaluateTrendDirection(trend({ direction: 'same' }))).toBeNull();
  });

  it('shows staff the basis, confidence, turn and who may see a tag', () => {
    const t = { id: 'mood.lonely', label: 'Lonely', domain: 'mood', polarity: 'concern' as const, turn: 7, basis: 'inferred' as const, confidence: 0.784, quote: 'x' };
    expect(formatStaffTagMeta({ ...t, audience: 'family_with_consent' })).toBe('Lonely · inferred 78% · turn 7 · next-of-kin only with consent');
    expect(formatStaffTagMeta({ ...t, audience: 'staff' })).toContain('staff only');
    expect(formatStaffTagMeta({ ...t, audience: 'family' })).toBe('Lonely · inferred 78% · turn 7');
  });
});

describe('family days', () => {
  // 14:00 on 13 Oct in Singapore (UTC+8).
  const now = new Date('2026-10-13T06:00:00.000Z');
  const window = [day('2026-10-10', quiet), day('2026-10-11', null), day('2026-10-12', null), day('2026-10-13', null)];

  it('marks the last day today only while it is still today in Singapore', () => {
    expect(buildNokDayGrid(window, [], now, true).map((d) => d.isToday)).toEqual([false, false, false, true]);
    // 00:30 on 14 Oct in Singapore (16:30 UTC on 13 Oct): the window has gone stale.
    expect(buildNokDayGrid(window, [], new Date('2026-10-13T16:30:00.000Z'), true).some((d) => d.isToday)).toBe(false);
  });

  it('puts attempts on the Singapore-time day, not the UTC one', () => {
    // 01:00 on 12 Oct in Singapore is still 17:00 UTC on 11 Oct.
    const days = buildNokDayGrid(window, [call('2026-10-11T17:00:00.000Z', false)], now, true);
    expect(kinds(days)).toEqual(['reached', 'nocall', 'missed', 'notyet']);
  });

  it('tells reached, missed, not yet called and no call apart', () => {
    const calls = [call('2026-10-12T02:00:00.000Z', false), call('2026-10-13T02:00:00.000Z', false)];
    expect(kinds(buildNokDayGrid(window, calls, now, true))).toEqual(['reached', 'nocall', 'missed', 'missed']);
    expect(kinds(buildNokDayGrid(window, [], now, true)).at(-1)).toBe('notyet');
    expect(kinds(buildNokDayGrid(window, [], now, false)).at(-1)).toBe('nocall');
    const reachedAfterRetry = [day('2026-10-13', today)];
    expect(kinds(buildNokDayGrid(reachedAfterRetry, [call('2026-10-13T02:00:00.000Z', false), call('2026-10-13T03:00:00.000Z', true)], now, true))).toEqual(['reached']);
  });

  it('says notes are not ready, rather than no details, while KopiChat is still writing them', () => {
    const days = buildNokDayGrid([day('2026-10-13', quiet, false)], [call('2026-10-13T02:00:00.000Z', true, { notesPending: true })], now, true);
    expect(resolveDayCellState(days[0]!, 'food')).toBe('notes');
    const older = buildNokDayGrid([day('2026-10-13', quiet, false)], [call('2026-10-13T02:00:00.000Z', true)], now, true);
    expect(resolveDayCellState(older[0]!, 'food')).toBe('nodata');
    const tagged = buildNokDayGrid([day('2026-10-13', today)], [], now, true);
    expect(resolveDayCellState(tagged[0]!, 'food')).toBe('concern');
    expect(resolveDayCellState(tagged[0]!, 'mood')).toBe('unmentioned');
    expect(resolveDayCellState(buildNokDayGrid([day('2026-10-13', null)], [], now, true)[0]!, 'food')).toBe('notyet');
  });

  it('counts missed days back from today, waiting for today and stopping at a day nothing was tried', () => {
    const d = (...k: FamilyDay['kind'][]) => k.map((kind, i) => ({ date: `2026-10-0${i + 1}`, tagged: false, domains: null, kind, isToday: i === k.length - 1, notesPending: false }));
    expect(countConsecutiveMissedDays(d('reached', 'missed', 'missed', 'notyet'))).toBe(2);
    expect(countConsecutiveMissedDays(d('reached', 'missed'))).toBe(1);
    expect(countConsecutiveMissedDays(d('missed', 'nocall', 'missed', 'missed', 'missed'))).toBe(3);
    expect(countConsecutiveMissedDays(d('missed', 'reached', 'notyet'))).toBe(0);
    expect(countConsecutiveMissedDays(d('missed', 'nocall'))).toBe(0);
    expect(countConsecutiveMissedDays([])).toBe(0);
  });

  it('shows when she was last talked to, getting more urgent but never red', () => {
    expect(describeLastContactLevel('2026-10-13T02:02:00.000Z', 0, now)).toEqual({ severity: 'good', word: 'Talked today, 10:02', detail: '' });
    expect(describeLastContactLevel('2026-10-12T02:02:00.000Z', 0, now).severity).toBe('good');
    expect(describeLastContactLevel('2026-10-12T02:02:00.000Z', 1, now)).toMatchObject({ severity: 'soon', word: 'Last talked yesterday, 10:02' });
    expect(describeLastContactLevel('2026-10-10T02:02:00.000Z', 2, now)).toMatchObject({ severity: 'today', word: 'Last talked 10 Oct, 10:02', detail: 'No call has got through for 2 days.' });
    expect(describeLastContactLevel('2026-10-01T02:02:00.000Z', 9, now).severity).toBe('today');
    expect(describeLastContactLevel('2026-10-08T02:02:00.000Z', 0, now).severity).toBe('none');
    expect(describeLastContactLevel(null, 3, now)).toMatchObject({ severity: 'today', word: 'No call in two weeks' });
  });

  it('reads Mood without agreement as not shared, and a call without notes as not ready', () => {
    const latest = { startedAt: '2026-10-13T02:02:00.000Z', headline: null, domains: { ...today, mood: 'concern' as const } };
    const areas = buildLatestDomainTiles(latest, false, false);
    expect(areas.map((a) => a.label)).toEqual(['Body', 'Food', 'Sleep', 'Mood', 'Social', 'Activity']);
    expect(areas.find((a) => a.key === 'mood')!.state).toBe('notshared');
    expect(buildLatestDomainTiles(latest, true, false).find((a) => a.key === 'mood')!.state).toBe('concern');
    expect(buildLatestDomainTiles({ ...latest, domains: null }, true, true).every((a) => a.state === 'notes')).toBe(true);
  });
});

describe('family status', () => {
  const now = new Date('2026-10-13T06:00:00.000Z');
  const latest = { startedAt: '2026-10-13T02:02:00.000Z', headline: 'Enjoyed a chat. Little appetite.', domains: today };
  const reachedToday = buildNokDayGrid([day('2026-10-12', quiet), day('2026-10-13', today)], [], now, true);
  const input = (o: Partial<FamilyStatusInput> = {}): FamilyStatusInput => ({
    name: 'Mdm. Lim Mei Ling', latest, days: reachedToday, shareMood: true, callsActive: true, anyCalls: true, latestNotesPending: false, now, ...o,
  });

  it('leads with the latest call, in one short sentence', () => {
    expect(summarizeNokStatus(input())).toEqual({ severity: 'today', title: 'Worth a call', body: 'Enjoyed a chat.', askCareTeam: true });
    expect(summarizeNokStatus(input({ latest: { ...latest, headline: null } })).body).toBe('Food may be worth asking about.');
    const mixed = summarizeNokStatus(input({ latest: { ...latest, headline: null, domains: { ...quiet, sleep: 'mixed', body: 'mixed' } } }));
    expect(mixed).toMatchObject({ severity: 'soon', title: 'Mostly well', body: 'A little concern about body and sleep.', askCareTeam: false });
    expect(summarizeNokStatus(input({ latest: { ...latest, domains: { ...quiet, social: 'good' } } }))).toMatchObject({ severity: 'good', title: 'All seemed well' });
    expect(summarizeNokStatus(input({ latest: { ...latest, headline: null, domains: quiet } }))).toMatchObject({ severity: 'none', title: 'Nothing much came up' });
    expect(summarizeNokStatus(input({ latest: { ...latest, domains: null }, latestNotesPending: true }))).toMatchObject({ severity: 'system', title: 'Notes on the latest call are not ready yet' });
  });

  it('ignores mood the senior has not agreed to share', () => {
    const moodOnly = { ...latest, headline: null, domains: { ...quiet, mood: 'concern' as const } };
    expect(summarizeNokStatus(input({ latest: moodOnly, shareMood: false })).severity).toBe('none');
    expect(summarizeNokStatus(input({ latest: moodOnly, shareMood: true })).severity).toBe('today');
  });

  it('says gently when calls have stopped getting through', () => {
    const calm = { ...latest, domains: { ...quiet, social: 'good' as const } };
    const missedToday = buildNokDayGrid([day('2026-10-12', quiet), day('2026-10-13', null)], [call('2026-10-13T02:00:00.000Z', false)], now, true);
    expect(summarizeNokStatus(input({ latest: { ...calm, startedAt: '2026-10-12T02:02:00.000Z' }, days: missedToday }))).toEqual({
      severity: 'soon',
      title: 'No call has got through to Mdm. Lim Mei Ling today',
      body: 'Last talked yesterday: all seemed well. KopiChat will keep trying, and the AAC care team can see this too.',
      askCareTeam: false,
    });
    const missedYesterday = buildNokDayGrid([day('2026-10-11', quiet), day('2026-10-12', null), day('2026-10-13', null)], [call('2026-10-12T02:00:00.000Z', false)], now, true);
    expect(summarizeNokStatus(input({ latest: calm, days: missedYesterday })).title).toBe('No call reached Mdm. Lim Mei Ling yesterday');
    const twoDays = buildNokDayGrid([day('2026-10-11', quiet), day('2026-10-12', null), day('2026-10-13', null)], [call('2026-10-12T02:00:00.000Z', false), call('2026-10-13T02:00:00.000Z', false)], now, true);
    expect(summarizeNokStatus(input({ latest: calm, days: twoDays }))).toMatchObject({ severity: 'today', title: 'No call has reached Mdm. Lim Mei Ling for 2 days', askCareTeam: true });
    expect(summarizeNokStatus(input({ latest: { ...latest, startedAt: '2026-10-11T02:02:00.000Z' }, days: twoDays })).body).toMatch(/^Last talked 11 Oct: something came up worth asking about\./);
  });

  it('covers no calls at all, paused calls and two weeks without getting through', () => {
    expect(summarizeNokStatus(input({ latest: null, anyCalls: false }))).toMatchObject({ severity: 'none', title: 'No calls yet' });
    expect(summarizeNokStatus(input({ latest: null, anyCalls: false, callsActive: false })).title).toBe('Daily calls are paused');
    expect(summarizeNokStatus(input({ latest: null }))).toMatchObject({ severity: 'today', title: 'No call has reached Mdm. Lim Mei Ling in the last two weeks', askCareTeam: true });
    expect(summarizeNokStatus(input({ latest: null, callsActive: false })).severity).toBe('none');
  });
});

describe('family dashboard view', () => {
  const now = new Date('2026-10-05T06:00:00.000Z');
  const data: FamilyDashboard = {
    resident: { id: 'res-1', name: 'Mdm. Lim Mei Ling', portrait: 'grandmother-2' },
    nextCallAt: '2026-10-06T02:00:00.000Z',
    glance: {
      shareMood: true,
      latest: { startedAt: '2026-10-05T02:02:00.000Z', headline: 'Mei Ling ate little today but enjoyed a chat. She mentioned her grandson.', domains: today },
      days: [day('2026-10-03', null), day('2026-10-04', quiet, false), day('2026-10-05', today)],
      trends: [trend(), trend({ id: 'activity.gardening', label: 'Gardening', domain: 'activity', polarity: 'positive', last: 1, previous: 5, direction: 'less' })],
    },
    calls: [
      {
        startedAt: '2026-10-05T02:02:00.000Z',
        connected: true,
        durationSec: 360,
        summary: { health: 'A little tired', meals: 'Ate very little', topics: ['grandson'] },
        headline: 'Mei Ling ate little today but enjoyed a chat.',
        domains: today,
        tags: [{ id: 'food.ate_little', label: 'Ate little', domain: 'food', polarity: 'concern' }],
      },
      { startedAt: '2026-10-04T02:00:00.000Z', connected: true, durationSec: 200, summary: null },
      { startedAt: '2026-10-03T02:00:00.000Z', connected: false, durationSec: null, summary: null },
    ],
    alerts: [{ sentAt: '2026-10-05T02:10:00.000Z', channels: ['email'], caseStatus: 'open', caseStatusLabel: 'Not started' }],
    staff: { name: 'Priya Nair', phone: '+6561234567', email: null },
  };
  const render = (d: FamilyDashboard) => renderToStaticMarkup(createElement(FamilyDashboardView, { data: d, now }));
  const html = render(data);

  it('shows today’s result, next scheduled call and care contact before the collapsed history', () => {
    const summary = html.slice(0, html.indexOf('</header>'));
    expect(summary).toContain('<span class="family-name-lead">Daily calls with</span> <span>Mdm. Lim Mei Ling</span>');
    expect(summary).toContain('src="/avatars/grandmother-2.png"');
    expect(summary).toContain('Talked with KopiChat');
    expect(summary).toContain('Tomorrow, 10:00 (Singapore time)');
    expect(summary).toContain('href="tel:+6561234567">Call the care team</a>');
    expect(html).toContain('<details class="card disclosure family-disclosure"><summary>Call history');
    expect(html).toContain('Mei Ling ate little today but enjoyed a chat.');
    expect(html).not.toContain('She mentioned her grandson');
  });

  it('shows the six areas as tiles, each with a colour, a symbol and a word', () => {
    for (const label of ['Body', 'Food', 'Sleep', 'Mood', 'Social', 'Activity']) expect(html).toContain(`<span class="family-area-name">${label}</span>`);
    expect(html).toContain('<li class="family-area sev-today tone-concern">');
    expect(html).toContain('<span class="family-area-word">Worth a call</span>');
    expect(html).toContain('<span class="family-area-word">Some concern</span>');
    expect(html).toContain('<li class="family-area sev-none tone-quiet">');
  });

  it('outlines today in the two-week grid and gives a day without a call one cell', () => {
    expect(html).toContain('<th scope="col" class="is-today"><span class="family-today-tab">Today</span><span aria-hidden="true">5</span><span class="sr-only">, 5 Oct</span></th>');
    expect(html).toContain('title="Food, Today, 5 Oct: Worth a call"');
    expect(html).toContain('title="Food, 4 Oct: No details"');
    expect(html).toContain('title="3 Oct: Didn&#x27;t get through."');
    expect(html).toContain('<td rowSpan="6" class="family-gap">');
    expect(html).not.toContain('title="Food, 3 Oct');
    expect(html).toContain('class="is-today is-end"');
    expect(html).toContain('does not mean all is well');
  });

  it('draws the key once, after the grid', () => {
    expect(html.match(/class="family-legend"/g)).toHaveLength(1);
    expect(html.indexOf('class="family-legend"')).toBeGreaterThan(html.indexOf('class="family-grid-split"'));
  });

  it('marks today as not yet called, with the time, before the call', () => {
    const before = render({
      ...data,
      today: { status: 'before_call', at: null },
      nextCallAt: '2026-10-05T10:00:00.000Z',
      glance: { ...data.glance!, latest: { ...data.glance!.latest!, startedAt: '2026-10-04T02:02:00.000Z' }, days: [day('2026-10-03', null), day('2026-10-04', today), day('2026-10-05', null)] },
    });
    expect(before).toContain('Scheduled for later today');
    expect(before).toContain('title="Today, 5 Oct: Not called yet. Today&#x27;s call is at 18:00."');
    expect(before).toContain('<p class="family-today-note">Today&#x27;s call is at 18:00.</p>');
    expect(before).toContain('Talked yesterday, 10:02');
  });

  it('says a call was attempted when it did not get through', () => {
    const missed = render({
      ...data,
      today: { status: 'missed', at: '2026-10-05T02:00:00.000Z' },
      glance: { ...data.glance!, latest: { ...data.glance!.latest!, startedAt: '2026-10-03T02:02:00.000Z', domains: { ...quiet, social: 'good' } }, days: [day('2026-10-03', quiet), day('2026-10-04', null), day('2026-10-05', null)] },
      calls: [call('2026-10-05T02:00:00.000Z', false), call('2026-10-04T02:00:00.000Z', false), call('2026-10-03T02:00:00.000Z', true)],
    });
    expect(missed.slice(0, missed.indexOf('</header>'))).toContain('KopiChat called but could not get through');
    expect(missed).toContain('No call has reached Mdm. Lim Mei Ling for 2 days');
    expect(missed).toContain('Last talked 3 Oct, 10:02');
    expect(missed).toContain('Call the care team');
    expect(missed).not.toContain('sev-emergency');
  });

  it('lists alerts with what the care team is doing, and trends with which way they go', () => {
    expect(html).toContain('Care team: Not started');
    expect(html).toContain('4 of last 7 calls · more often (was 1 of 7)');
    expect(html).toContain('<span class="sr-only">Worse: </span>');
    expect(html).toContain('<li class="is-muted">');
  });

  it('keeps the per-call notes collapsed and never shows recordings or transcripts', () => {
    expect(html.indexOf('Notes from each call')).toBeGreaterThan(html.indexOf('Call history'));
    expect(html).toContain('<strong>Meals.</strong> Ate very little');
    expect(html).toContain('class="tag concern"');
    expect(html).toContain('Didn&#x27;t get through');
    expect(html).not.toMatch(/<audio|transcript|speech/i);
  });

  it('works with servers older than tags', () => {
    const { glance: _g, ...old } = data;
    const plain = render({ ...old, resident: { id: 'res-1', name: 'Lim Mei Ling' }, calls: [{ ...data.calls[2]! }] });
    expect(plain).toContain('<span>Lim Mei Ling</span>');
    expect(plain).toContain('<span class="resident-avatar avatar-0" aria-hidden="true">LL</span>');
    expect(plain).not.toContain('glance');
    expect(plain).not.toContain('tag-list');
  });

  it.each([false, undefined])('shows Mood as not shared without agreement: %j', (shareMood) => {
    const privateView = render({ ...data, glance: { ...data.glance!, shareMood } });
    expect(html).toContain('<th scope="row">Mood</th>');
    expect(privateView).not.toContain('<th scope="row">Mood</th>');
    expect(privateView).toMatch(/<span class="family-area-name">Mood<\/span><span class="family-area-word">Not shared<\/span>/);
    expect(privateView).toContain('Mood is shared only if Mdm. Lim Mei Ling agrees');
    expect(privateView).toContain('<th scope="row">Food</th>');
    expect(privateView).toContain('AAC care team');
  });
});
