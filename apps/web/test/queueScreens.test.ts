import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { QueueLanes } from '../src/components/QueueLanes';
import { QueueUnreached } from '../src/components/QueueNotices';
import { BodyPainGuidancePanel } from '../src/pages/CasePage';
import { groupQueueByUrgency } from '../src/queue';
import type { CaseDetail, QueueItem, UnreachedResident } from '../src/types';

const now = new Date('2026-10-13T06:00:00.000Z');
const render = (el: Parameters<typeof createElement>[0], props: object) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(el as never, props as never)));

const miss = (residentId: string, missedDays: number, ourFault = false): UnreachedResident => ({
  residentId,
  residentName: `Senior ${residentId}`,
  localDate: '2026-10-13',
  reason: ourFault ? 'failed' : 'no_answer',
  reasonLabel: ourFault ? 'Our call failed' : 'No answer',
  meaning: '',
  attempts: 3,
  at: now.toISOString(),
  ourFault,
  lastReachedAt: new Date(now.getTime() - missedDays * 86_400_000).toISOString(),
  tried: 'Called 3 times',
  missedDays,
});

const item = (o: Partial<QueueItem>): QueueItem => ({
  caseId: 'c1',
  residentId: 'r1',
  residentName: 'Mdm. Lim Mei Ling',
  rule: 'I2',
  urgency: 'urgent',
  urgencyLabel: 'Review today',
  urgencyMeaning: 'Needs checking today.',
  summary: 'Very little to eat for two days.',
  reason: '',
  score: 1,
  detectedAt: now.toISOString(),
  status: 'open',
  statusLabel: 'Not started',
  notifications: [],
  ...o,
});

describe('queue notices', () => {
  it('put the longest without a call first, as a ladder, with our own failure after it', () => {
    const html = render(QueueUnreached, { unreached: { items: [miss('one', 1), miss('fault', 1, true), miss('four', 4), miss('two', 2)], note: null }, now });
    const order = ['four', 'two', 'one', 'fault'].map((id) => html.indexOf(`/staff/residents/${id}`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('class="card queue-notice queue-stripe sev-emergency"');
    expect(html.match(/class="is-escalated"/g)).toHaveLength(1);
    for (const [severity, word] of [['emergency', 'No call for 4 days'], ['today', 'No call for 2 days'], ['soon', 'No call for 1 day'], ['system', 'Call failed (our side)']]) {
      expect(html).toContain(`sev-chip sev-${severity}`);
      expect(html).toContain(`<span>${word}</span>`);
    }
  });
});

describe('queue cards', () => {
  it('shows urgent cases first, with a reason and review link, and folds monitoring cases', () => {
    const lanes = groupQueueByUrgency([
      item({ caseId: 'w', urgency: 'watch', urgencyLabel: 'Monitor', summary: 'Not eating enough' }),
      item({ caseId: 'e', rule: 'I1', urgency: 'emergency', urgencyLabel: 'Immediate action', summary: 'Trouble breathing' }),
      item({ caseId: 'u', urgency: 'urgent' }),
    ]);
    const html = render(QueueLanes, { lanes, linkState: null });
    expect(html.indexOf('Trouble breathing')).toBeLessThan(html.indexOf('Very little to eat'));
    expect(html.indexOf('Very little to eat')).toBeLessThan(html.indexOf('<details'));
    expect(html).toContain('<details class="card disclosure queue-fold"><summary>');
    expect(html).toContain('Review case for Mdm. Lim Mei Ling, Immediate action');
    expect(html).toContain('href="/staff/cases/w"');
    expect(render(QueueLanes, { lanes, linkState: null, revealFolded: true })).toMatch(/<details[^>]* open=""/);
  });

  it('shows the case assignee and SGT claim time when work is in progress', () => {
    const claimedAt = now.toISOString();
    const lanes = groupQueueByUrgency([item({ status: 'in_progress', statusLabel: 'In progress', assignment: { uid: 's1', name: 'Priya Nair', claimedAt } })]);
    const html = render(QueueLanes, { lanes, linkState: null });
    expect(html).toContain('<strong>In progress</strong> · Priya Nair · ');
    expect(html).toContain(`dateTime="${claimedAt}"`);
    expect(html).toContain('SGT');
  });

  it('displays I5 body pain area, duration, and care path badges on queue cards', () => {
    const lanes = groupQueueByUrgency([
      item({
        caseId: 'pain-doc',
        rule: 'I5',
        urgency: 'action',
        urgencyLabel: 'Review soon',
        summary: 'Reported knee pain over 3 days.',
        painArea: 'knee',
        painDays: 3,
        painGuidance: 'connect_doctor',
        painGuidanceLabel: 'Recommend connecting with a GP, polyclinic, or community nurse',
      }),
      item({
        caseId: 'pain-ex',
        rule: 'I5',
        urgency: 'watch',
        urgencyLabel: 'Monitor',
        summary: 'Reported mild shoulder stiffness.',
        painArea: 'shoulder',
        painDays: 1,
        painGuidance: 'gentle_exercises',
        painGuidanceLabel: 'Suggest gentle senior-friendly stretching or light exercises',
      }),
    ]);
    const html = render(QueueLanes, { lanes, linkState: null, revealFolded: true });
    expect(html).toContain('I5 · Body pain &amp; aches');
    expect(html).toContain('Knee · 3 days');
    expect(html).toContain('Connect with GP / polyclinic');
    expect(html).toContain('Shoulder · 1 day');
    expect(html).toContain('Gentle exercises');
  });
});

describe('I5 body pain case guidance panel', () => {
  const baseCase: CaseDetail['case'] = {
    id: 'case-i5',
    rule: 'I5',
    ruleName: 'Body pain & aches',
    urgency: 'action',
    urgencyLabel: 'Review soon',
    urgencyMeaning: 'Follow up within the next few days.',
    autoUrgency: 'action',
    staffUrgency: null,
    staffScoreOffset: 0,
    status: 'open',
    statusLabel: 'Not started',
    reason: 'Reported knee pain over 3 days',
    score: 4,
    firstDetectedAt: now.toISOString(),
    updatedAt: now.toISOString(),
    notifications: [],
    outcome: null,
    painArea: 'knee',
    painDays: 3,
    painGuidance: 'connect_doctor',
    painGuidanceLabel: 'Recommend connecting with a GP, polyclinic, or community nurse',
  };

  it('shows reported area, duration, doctor/polyclinic care path, and 995 emergency note', () => {
    const html = render(BodyPainGuidancePanel, { caseInfo: baseCase });
    expect(html).toContain('I5 · Body pain &amp; aches');
    expect(html).toContain('Knee');
    expect(html).toContain('3 days');
    expect(html).toContain('Connect with GP / polyclinic');
    expect(html).toContain('Recommend connecting with a GP, polyclinic, or community nurse.');
    expect(html).toContain('call 995');
  });

  it('shows gentle stretching guidance for mild body aches and omits panel for non-pain cases', () => {
    const mild = render(BodyPainGuidancePanel, {
      caseInfo: {
        ...baseCase,
        painArea: 'back',
        painDays: 1,
        painGuidance: 'gentle_exercises',
        painGuidanceLabel: 'Suggest gentle senior-friendly stretching or light exercises',
      },
    });
    expect(mild).toContain('Back');
    expect(mild).toContain('1 day');
    expect(mild).toContain('Gentle exercises');
    expect(mild).toContain('Suggest gentle senior-friendly stretching or light exercises.');

    const nonPain = render(BodyPainGuidancePanel, {
      caseInfo: { ...baseCase, rule: 'I2', painArea: null, painDays: null, painGuidance: null, painGuidanceLabel: null },
    });
    expect(nonPain).toBe('');
  });
});
