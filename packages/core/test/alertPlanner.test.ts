import { describe, expect, it } from 'vitest';
import {
  advanceDeliveryState,
  buildAlertDedupKey,
  composeCaseAlerts,
  hashRecipientTarget,
  type NotificationContext,
} from '../src/alertPlanner.js';
import type { CaseChange } from '../src/caseWorkflow.js';
import type { DeliveryReport } from '../src/domain.js';
import { detection } from './fixtures.js';

const ctx: NotificationContext = {
  residentName: 'Madam Tan Mei Ling',
  staff: { name: 'Nurul', sms: '+6590000001', email: 'staff@aac.example.sg', pushTokens: ['staff-token'], voice: '+6590000001' },
  family: { name: 'Wei Ming', sms: '+6590000002', email: 'weiming@example.sg', pushTokens: ['fam-a', 'fam-b'], voice: '+6590000002' },
  caseUrl: 'https://kopichat.example/staff/cases/case-1',
  dashboardUrl: 'https://kopichat.example/family',
  staffPhone: '+6561234567',
};

const QUOTE = 'Oh my chest, it really hurts';

function change(overrides: Partial<CaseChange> = {}): CaseChange {
  return {
    type: 'created',
    caseId: 'case-1',
    from: null,
    to: 'emergency',
    detection: detection({
      rule: 'I1',
      urgency: 'emergency',
      summary: 'Chest pain since this morning',
      evidence: [{ callId: 'call-1', quote: QUOTE }],
    }),
    ...overrides,
  };
}

describe('composeCaseAlerts', () => {
  it('emergency notifies AAC staff and next-of-kin immediately across all channels', () => {
    const msgs = composeCaseAlerts(change(), ctx);
    expect(msgs.filter((m) => m.recipient === 'staff').map((m) => m.channel)).toEqual(['sms', 'email', 'push', 'voice']);
    expect(msgs.filter((m) => m.recipient === 'family').map((m) => m.channel)).toEqual(['sms', 'email', 'push', 'push', 'voice']);
    expect(msgs.every((m) => m.priority === 'immediate' && m.urgency === 'emergency')).toBe(true);
  });

  it('emergency without registered family notifies staff only', () => {
    const msgs = composeCaseAlerts(change(), { ...ctx, family: undefined });
    expect(msgs.every((m) => m.recipient === 'staff')).toBe(true);
    expect(msgs.length).toBeGreaterThan(0);
  });

  it('urgent notifies staff only without placing a voice call', () => {
    const msgs = composeCaseAlerts(change({ to: 'urgent', detection: detection({ urgency: 'urgent' }) }), ctx);
    expect(msgs.map((m) => `${m.recipient}:${m.channel}`)).toEqual(['staff:sms', 'staff:email', 'staff:push']);
    expect(msgs.every((m) => m.priority === 'normal')).toBe(true);
  });

  it('action and watch stay in the triage queue without dispatching alerts', () => {
    expect(composeCaseAlerts(change({ to: 'action' }), ctx)).toEqual([]);
    expect(composeCaseAlerts(change({ to: 'watch' }), ctx)).toEqual([]);
  });

  it('dispatches on escalations but skips plain updates', () => {
    expect(composeCaseAlerts(change({ type: 'escalated', from: 'watch', to: 'urgent' }), ctx)).toHaveLength(3);
    expect(composeCaseAlerts(change({ type: 'updated', from: 'emergency' }), ctx)).toEqual([]);
  });

  it('creates distinct dedup keys when re-escalating after staff de-escalation', () => {
    const first = composeCaseAlerts(change({ type: 'created', from: null, to: 'emergency' }), ctx).map((m) => m.idempotencyKey);
    const again = composeCaseAlerts(change({ type: 'escalated', from: 'watch', to: 'emergency' }), ctx).map((m) => m.idempotencyKey);
    expect(again.some((k) => first.includes(k))).toBe(false);
    expect(composeCaseAlerts(change({ type: 'escalated', from: 'watch', to: 'emergency' }), ctx).map((m) => m.idempotencyKey)).toEqual(again);
  });

  it('formats KopiChat staff and next-of-kin messages without leaking transcript quotes to family', () => {
    const msgs = composeCaseAlerts(change(), ctx);
    const staffEmail = msgs.find((x) => x.recipient === 'staff' && x.channel === 'email')!;
    expect(staffEmail.subject).toBe('[KopiChat Immediate action] Madam Tan Mei Ling: Acute symptoms');
    expect(staffEmail.body).toContain(`Case: ${ctx.caseUrl}`);

    const staffSms = msgs.find((x) => x.recipient === 'staff' && x.channel === 'sms')!;
    expect(staffSms.body).toBe(
      '[KopiChat Immediate action] Madam Tan Mei Ling: Chest pain since this morning. Open the KopiChat staff queue for details.',
    );

    const familyMsgs = msgs.filter((x) => x.recipient === 'family');
    for (const m of familyMsgs) {
      expect(m.body).toContain('Madam Tan Mei Ling');
      expect(m.body).not.toContain(QUOTE);
      expect(m.body).not.toContain(ctx.caseUrl);
      if (m.channel !== 'sms') {
        expect(m.body).toContain(ctx.dashboardUrl);
        expect(m.body).toContain(ctx.staffPhone);
        expect(m.body).toContain('995');
      }
      expect(m.body).not.toContain(QUOTE);
    }
    expect(familyMsgs.filter((m) => m.channel === 'push')).toHaveLength(2);
    expect(familyMsgs.filter((m) => m.channel === 'push').every((m) => m.body.includes(ctx.dashboardUrl) && m.body.includes(ctx.staffPhone))).toBe(true);
    expect(familyMsgs.find((m) => m.channel === 'voice')?.body).toContain(ctx.dashboardUrl);
    const familySms = familyMsgs.find((x) => x.channel === 'sms')!;
    expect(familySms.body).not.toContain(ctx.staffPhone);
    expect(familySms.body).not.toMatch(/https?:|\+?\d[\d-]{7,}\d/);
  });

  it('uses transcript-free minimal family messages for each channel after sharing withdrawal', () => {
    for (const channel of ['sms', 'email', 'push', 'voice'] as const) {
      const msg = composeCaseAlerts(change(), { ...ctx, family: { ...ctx.family!, [channel === 'push' ? 'pushTokens' : channel]: channel === 'push' ? ['fam-a'] : undefined } }).find((x) => x.recipient === 'family' && x.channel === channel);
      if (msg) expect(msg.body).not.toContain(QUOTE);
    }
  });

  it('truncates long SMS alerts into a single GSM segment without links', () => {
    const long = change({
      detection: detection({ rule: 'I1', urgency: 'emergency', summary: `Said “I can’t breathe” — ${'and more '.repeat(30)}` }),
    });
    for (const m of composeCaseAlerts(long, ctx).filter((x) => x.channel === 'sms')) {
      expect(m.body).not.toMatch(/https?:|www\./);
      expect(m.body.length).toBeLessThanOrEqual(160);
      expect(m.body).toMatch(/^[ -~]*$/);
    }
  });

  it('supports I5 body pain urgent alerts for staff', () => {
    const painAlert = composeCaseAlerts(
      change({
        to: 'urgent',
        detection: detection({ rule: 'I5', urgency: 'urgent', summary: 'Persistent knee pain limiting walking over 3 days' }),
      }),
      ctx,
    );
    expect(painAlert.find((x) => x.channel === 'email')!.subject).toBe('[KopiChat Review today] Madam Tan Mei Ling: Body pain & aches');
  });

  it('hashes recipient targets out of idempotency keys', () => {
    const msgs = composeCaseAlerts(change(), ctx);
    for (const m of msgs) {
      expect(m.idempotencyKey).not.toContain(m.address);
      expect(m.idempotencyKey).toBe(`case-1:emergency:${m.recipient}:${m.channel}:${hashRecipientTarget(m.address)}`);
    }
    expect(hashRecipientTarget('+6590000002')).toMatch(/^[a-f0-9]{32}$/);
    expect(buildAlertDedupKey('c', 'urgent', 'staff', 'sms', '+6590000001')).toBe(
      `c:urgent:staff:sms:${hashRecipientTarget('+6590000001')}`,
    );
  });

  it('skips channels the contact does not have', () => {
    const msgs = composeCaseAlerts(change({ to: 'urgent' }), { ...ctx, staff: { name: 'Nurul', email: 'staff@aac.example.sg' } });
    expect(msgs.map((m) => m.channel)).toEqual(['email']);
  });
});

describe('advanceDeliveryState', () => {
  const r = (status: DeliveryReport['status'], at = '2026-10-02T00:00:00.000Z'): DeliveryReport => ({ status, at });

  it('advances forward and ignores late or duplicate reports', () => {
    expect(advanceDeliveryState(undefined, r('queued'))).toEqual(r('queued'));
    const sent = r('sent');
    expect(advanceDeliveryState(r('queued'), sent)).toBe(sent);
    const delivered = r('delivered', '2026-10-02T00:00:05.000Z');
    expect(advanceDeliveryState(sent, delivered)).toBe(delivered);
    expect(advanceDeliveryState(delivered, r('sent', '2026-10-02T00:00:09.000Z'))).toBe(delivered);
    expect(advanceDeliveryState(delivered, r('delivered', '2026-10-02T00:00:09.000Z'))).toBe(delivered);
  });

  it('preserves the first terminal outcome', () => {
    const undelivered: DeliveryReport = { status: 'undelivered', errorCode: '30007', at: '2026-10-02T00:00:05.000Z' };
    expect(advanceDeliveryState(r('sending'), undelivered)).toBe(undelivered);
    expect(advanceDeliveryState(undelivered, r('delivered'))).toBe(undelivered);
    expect(advanceDeliveryState(r('ringing'), r('answered')).status).toBe('answered');
    expect(advanceDeliveryState(r('answered'), r('no_answer')).status).toBe('answered');
  });
});
