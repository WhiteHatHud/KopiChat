import { describe, expect, it } from 'vitest';
import {
  applyQueueFilters,
  buildSeniorStatusChips,
  computeAvatarBadge,
  groupQueueByUrgency,
  mergeResidentSignals,
  orderMissedCheckIns,
  parseQueueFilters,
  requiresStaffAttention,
} from '../src/queue';
import { PDPA_PRIVACY_NOTICE } from '../src/privacy';
import { compareSeverity, SEVERITY_RANK, type Severity } from '../src/signals';
import type { QueueItem, Resident, UnreachedResident } from '../src/types';

const items = [
  { caseId: '1', residentName: 'Lim Mei Ling', rule: 'I2', summary: 'Very little breakfast', urgency: 'emergency', status: 'open' },
  { caseId: '2', residentName: 'Tan Ah Kow', rule: 'I3', summary: 'More hesitations', urgency: 'watch', status: 'in_progress' },
  { caseId: '3', residentName: 'Lim Mei Ling', rule: 'I2', summary: 'Improved appetite', urgency: 'urgent', status: 'closed' },
  {
    caseId: '4',
    residentName: 'Siti Rahmah',
    rule: 'I5',
    summary: 'Reported knee pain over 3 days',
    urgency: 'action',
    status: 'open',
    painArea: 'knee',
    painDays: 3,
    painGuidance: 'connect_doctor',
    painGuidanceLabel: 'Recommend connecting with a GP, polyclinic, or community nurse',
  },
] as QueueItem[];
const filters = (query: string) => parseQueueFilters(new URLSearchParams(query));

describe('shared queue filters', () => {
  it('defaults to open cases and ignores unrecognized urgency/rule/closed values', () => {
    expect(filters('urgency=no&rule=X9&includeClosed=no')).toEqual({ urgency: '', rule: '', query: '', includeClosed: false });
    expect(applyQueueFilters(items, filters('')).map((i) => i.caseId)).toEqual(['1', '2', '4']);
  });
  it('combines urgency, impact rule, senior names and pain summaries without reordering', () => {
    expect(applyQueueFilters(items, filters('q=BREAKFAST&urgency=emergency'))).toEqual([items[0]]);
    expect(applyQueueFilters(items, filters('q=ah+kow&urgency=emergency'))).toEqual([]);
    expect(applyQueueFilters(items, filters('q=mei+ling&includeClosed=true'))).toEqual([items[0], items[2]]);
    expect(applyQueueFilters(items, filters('rule=I5')).map((i) => i.caseId)).toEqual(['4']);
    expect(applyQueueFilters(items, filters('q=polyclinic')).map((i) => i.caseId)).toEqual(['4']);
    expect(applyQueueFilters(items, filters('q=%20%20')).map((i) => i.caseId)).toEqual(['1', '2', '4']);
  });
  it('uses literal text and normalizes Unicode input', () => {
    expect(applyQueueFilters(items, filters('q=siti')).map((i) => i.caseId)).toEqual(['4']);
    expect(applyQueueFilters(items, filters('q=.*'))).toEqual([]);
  });
  it('keeps URL-encoded searches portable', () => {
    const p = new URLSearchParams();
    p.set('q', 'kopi & toast');
    p.set('urgency', 'urgent');
    p.set('rule', 'I5');
    p.set('includeClosed', 'true');
    expect(filters(p.toString())).toEqual({ query: 'kopi & toast', urgency: 'urgent', rule: 'I5', includeClosed: true });
  });
});

const now = new Date('2026-10-13T06:00:00.000Z');
const item = (o: Partial<QueueItem>) =>
  ({ caseId: 'c', residentId: 'r', residentName: 'R', rule: 'I2', urgency: 'watch', urgencyLabel: 'Monitor', status: 'open', summary: '', notifications: [], ...o }) as QueueItem;
const miss = (o: Partial<UnreachedResident>) =>
  ({
    residentId: 'r',
    residentName: 'R',
    localDate: '2026-10-13',
    reason: 'no_answer',
    reasonLabel: 'No answer',
    meaning: '',
    attempts: 2,
    at: now.toISOString(),
    ourFault: false,
    lastReachedAt: '2026-10-12T02:00:00.000Z',
    tried: '',
    ...o,
  }) as UnreachedResident;
const consent = { accepted: true, noticeVersion: PDPA_PRIVACY_NOTICE.version, recordedAt: '2026-09-01T00:00:00.000Z', recordedBy: 'staff' };
const resident = (o: Partial<Resident> = {}) =>
  ({ id: 'r', name: 'R', preferredName: 'R', phone: '+6591234567', callTime: '10:00', timeZone: 'Asia/Singapore', active: true, callConsent: consent, ...o }) as Resident;

describe('urgency lanes', () => {
  it('groups by urgency, most urgent first, keeping the order within a lane and closed cases last', () => {
    const lanes = groupQueueByUrgency([
      item({ caseId: 'w1', residentId: 'r1' }),
      item({ caseId: 'x', residentId: 'r2', status: 'closed', urgency: 'emergency' }),
      item({ caseId: 'e', residentId: 'r3', urgency: 'emergency' }),
      item({ caseId: 'w2', residentId: 'r4' }),
      item({ caseId: 'odd', residentId: 'r5', urgency: 'later' }),
    ]);
    expect(lanes.map((l) => [l.key, l.severity, l.items.map((i) => i.caseId)])).toEqual([
      ['emergency', 'emergency', ['e']],
      ['watch', 'monitor', ['w1', 'w2']],
      ['later', 'none', ['odd']],
      ['closed', 'good', ['x']],
    ]);
  });
  it('keeps all cases for one senior in their own urgency lanes', () => {
    const all = [
      item({ caseId: 'e', residentId: 'thomas', urgency: 'emergency' }),
      item({ caseId: 'w-other', residentId: 'grace' }),
      item({ caseId: 'w', residentId: 'thomas' }),
      item({ caseId: 'w2', residentId: 'thomas' }),
      item({ caseId: 'done', residentId: 'thomas', status: 'closed' }),
    ];
    const lanes = groupQueueByUrgency(all);
    expect(lanes.map((l) => [l.key, l.items.map((i) => i.caseId)])).toEqual([
      ['emergency', ['e']],
      ['watch', ['w-other', 'w', 'w2']],
      ['closed', ['done']],
    ]);
  });
});

describe('severity order', () => {
  it('sorts the most worrying first and unknowns before good', () => {
    const list: Severity[] = ['good', 'none', 'monitor', 'system', 'soon', 'today', 'emergency'];
    expect([...list].sort(compareSeverity)).toEqual(['emergency', 'today', 'soon', 'system', 'monitor', 'none', 'good']);
    expect([...list].sort(compareSeverity)).toEqual(SEVERITY_RANK);
    expect(list.filter(requiresStaffAttention)).toEqual(['system', 'soon', 'today', 'emergency']);
  });
  it('puts three days without a call first, down to a call that failed on our side', () => {
    const sorted = orderMissedCheckIns(
      [
        miss({ residentId: 'one', missedDays: 1 }),
        miss({ residentId: 'ours', missedDays: 1, ourFault: true }),
        miss({ residentId: 'three', missedDays: 3 }),
        miss({ residentId: 'two', missedDays: 2 }),
      ],
      now,
    );
    expect(sorted.map((u) => u.residentId)).toEqual(['three', 'two', 'one', 'ours']);
  });
});

describe('known signals', () => {
  it('stays undefined without signals, so no bar of unknowns is drawn', () => {
    expect(mergeResidentSignals(undefined, { unchecked: 2, unreached: miss({ missedDays: 2 }) })).toBeUndefined();
  });
  it('fills only what the API left out, and reach only with a day count', () => {
    expect(mergeResidentSignals({ speech: 'usual' }, { unchecked: 2, unreached: miss({ missedDays: 2 }) })).toEqual({
      speech: 'usual',
      unchecked: 2,
      reach: { lastReachedAt: '2026-10-12T02:00:00.000Z', missedDays: 2, ourFault: false },
    });
    expect(mergeResidentSignals({ unchecked: 0 }, { unchecked: 2, unreached: miss({}) })).toEqual({ unchecked: 0 });
  });
});

describe('senior chips', () => {
  it('leads with the worst open case and links to it', () => {
    const cases = [
      item({ caseId: 'w' }),
      item({ caseId: 'u', urgency: 'urgent', urgencyLabel: 'Review today', summary: 'Ate little' }),
      item({ caseId: 'z', residentId: 'other', urgency: 'emergency' }),
    ];
    expect(buildSeniorStatusChips(resident(), { cases }, now)).toEqual([
      { key: 'case', severity: 'today', word: 'Review today · 2 open cases', detail: 'Ate little', caseId: 'u' },
    ]);
  });
  it('says there is nothing open only when the queue loaded', () => {
    expect(buildSeniorStatusChips(resident(), { cases: [] }, now).map((c) => [c.key, c.severity, c.word])).toEqual([['case', 'good', 'No open cases']]);
    expect(buildSeniorStatusChips(resident(), {}, now)).toEqual([]);
  });
  it('adds missed calls, unchecked calls, a missing approval and paused calls', () => {
    const chips = buildSeniorStatusChips(resident({ active: false, callConsent: undefined }), { cases: [], reach: miss({ missedDays: 3 }), unchecked: 1 }, now);
    expect(chips.map((c) => [c.key, c.severity])).toEqual([
      ['case', 'good'],
      ['reach', 'emergency'],
      ['checked', 'system'],
      ['approval', 'system'],
      ['paused', 'none'],
    ]);
  });
});

describe('senior initials', () => {
  it('keeps a senior colour stable and extracts initials cleanly', () => {
    expect(computeAvatarBadge('one', 'Lim Mei Ling').initials).toBe('LL');
    expect(computeAvatarBadge('one', 'Mei Ling (synthetic demo)').initials).toBe('ML');
    expect(computeAvatarBadge('one', 'Siti').initials).toBe('SI');
    expect(computeAvatarBadge('one', '').initials).toBe('?');
    expect(computeAvatarBadge('one', 'Different Name').color).toBe(computeAvatarBadge('one', 'Lim Mei Ling').color);
    expect(computeAvatarBadge('one', 'Lim Mei Ling').color).toBeGreaterThanOrEqual(0);
    expect(computeAvatarBadge('one', 'Lim Mei Ling').color).toBeLessThan(4);
  });
});
