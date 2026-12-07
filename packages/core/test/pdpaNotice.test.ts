import { describe, expect, it } from 'vitest';
import {
  PDPA_PRIVACY_NOTICE,
  consentWithdrawalCount,
  hasRecordedConsent,
  isCallConsentValid,
  type CallConsent,
} from '../src/pdpaNotice.js';

const approval: CallConsent = {
  accepted: true,
  noticeVersion: PDPA_PRIVACY_NOTICE.version,
  recordedAt: '2026-10-09T01:00:00.000Z',
  recordedBy: 'staff-1',
};

describe('Singapore PDPA privacy notice & call consent', () => {
  it('references KopiChat, PDPA, Singapore region, and 995 emergency number', () => {
    const allText = [
      PDPA_PRIVACY_NOTICE.title,
      PDPA_PRIVACY_NOTICE.introduction,
      PDPA_PRIVACY_NOTICE.firstUsePrompt,
      ...PDPA_PRIVACY_NOTICE.sections.flatMap((s) => [s.title, ...s.paragraphs]),
    ].join('\n');
    expect(allText).toContain('KopiChat');
    expect(allText).toContain('PDPA');
    expect(allText).toContain('asia-southeast1');
    expect(allText).toContain('995');
  });

  it.each([
    undefined,
    null,
    { ...approval, accepted: false },
    { ...approval, noticeVersion: '' },
    { ...approval, recordedBy: ' ' },
    { ...approval, recordedAt: 'invalid' },
  ])('requires a recorded affirmative answer: %j', (consent) => {
    expect(hasRecordedConsent(consent)).toBe(false);
  });

  it('keeps an initial approval valid across notice updates and checks withdrawal revisions', () => {
    expect(hasRecordedConsent(approval)).toBe(true);
    expect(hasRecordedConsent({ ...approval, noticeVersion: '2026-10-01' })).toBe(true);
    expect(consentWithdrawalCount(approval)).toBe(0);
    expect(isCallConsentValid(approval, 0)).toBe(true);
    expect(isCallConsentValid(approval, 1)).toBe(false);
  });
});
