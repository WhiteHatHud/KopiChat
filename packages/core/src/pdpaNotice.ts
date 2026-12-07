/** Shared by the public privacy page, AAC enrollment flow, and API. Browser-safe. */
export const PDPA_PRIVACY_NOTICE = {
  version: '2026-12-07',
  title: 'Privacy and your choice (Singapore PDPA)',
  introduction:
    'KopiChat makes friendly daily telephone check-ins to help your Active Ageing Centre (AAC) care team and community nurses notice early when you may need support. Your care team will explain these points and answer questions before you decide whether to take part.',
  sections: [
    {
      title: 'Talking with an AI companion',
      paragraphs: [
        'You will be chatting with KopiChat, an AI voice assistant, rather than a human caller. Google Gemini processes the call audio and transcript to hold the conversation and help review it afterwards.',
        'KopiChat listens to both what you say (including sudden symptoms, skipped meals, and body aches) and changes in how you speak compared only against your own baseline. These checks help care staff decide who to follow up with. They are not a medical diagnosis.',
      ],
    },
    {
      title: 'What personal data we collect under PDPA',
      paragraphs: [
        'Calls are recorded and transcribed. KopiChat stores plain-language summaries, well-being observations, speech measurements, and brief notes to carry topics naturally into your next chat. It also stores your name, +65 phone number, preferred call time, care circumstances, and registered AAC staff and next-of-kin contacts.',
      ],
    },
    {
      title: 'What AAC care staff and next-of-kin can see',
      paragraphs: [
        'Authorised care staff within your AAC or community care organisation can review call recordings, transcripts, and triage cases for follow-up. Your registered next-of-kin receives a read-only dashboard with plain-language daily summaries, call status, alerts, and your care team’s contact number — never recordings, transcripts, direct quotes, or speech analytics.',
        'Your initial agreement includes gentle next-of-kin updates about mood and companionship. You may ask your care team to withdraw permission for family updates separately from daily check-in calls at any time.',
        'If KopiChat detects a possible emergency during a call, it may immediately alert and bridge your registered AAC staff and next-of-kin into the live call without asking again.',
      ],
    },
    {
      title: 'Services and data locations',
      paragraphs: [
        'KopiChat runs on Google Cloud (including Gemini and Firebase) and uses Twilio for +65 voice calls and SMS alerts, with SendGrid for email when enabled. Real-time call audio is processed via the Gemini Live API in the United States; post-call review uses Google Cloud Gemini; stored care records and recordings reside in Singapore (asia-southeast1) by default.',
      ],
    },
    {
      title: 'Retention and deletion',
      paragraphs: [
        'Your AAC or care organisation configures how long recordings and transcripts are kept under Singapore PDPA retention principles. Once the retention window expires, staff access ends and KopiChat purges the media automatically.',
        'Stopping daily calls does not automatically erase historical records. You may submit an access, correction, or deletion request directly to your care organisation’s Data Protection Officer or care coordinator.',
      ],
    },
    {
      title: 'Your choice and withdrawal of consent',
      paragraphs: [
        'Participation is completely voluntary. Before calls begin, staff explain this notice and record your explicit agreement once at enrolment.',
        'You may hang up any call at any time, or ask your AAC care team to stop future calls, adjust next-of-kin sharing, or delete your data.',
      ],
    },
    {
      title: 'Support and emergencies',
      paragraphs: [
        'For questions about KopiChat, your personal data, or stopping calls, contact the Active Ageing Centre or care team that enrolled you. Your next-of-kin can also find their contact details on the KopiChat family dashboard.',
        'KopiChat does not replace emergency services. In Singapore, call 995 for an SCDF ambulance or 999 for the police if you need urgent help.',
      ],
    },
  ],
  firstUsePrompt:
    'KopiChat is an AI companion that calls you once a day over your regular phone. Calls are recorded and reviewed with Google Gemini so your Active Ageing Centre care team can check on your health, meals, and comfort. Staff can review calls; your next-of-kin gets short plain-language summaries and emergency alerts. Taking part is optional and you can stop anytime. Is that okay?',
  agreement: 'Yes, I agree.',
} as const;

export interface ConsentWithdrawal {
  at: string;
  by: string;
  name?: string;
  revision: number;
}

export interface CallConsent {
  accepted: boolean;
  noticeVersion: string;
  recordedAt: string;
  recordedBy: string;
  lastWithdrawal?: ConsentWithdrawal;
}

export function consentWithdrawalCount(consent: CallConsent | undefined): number {
  return consent?.lastWithdrawal?.revision ?? 0;
}

export function isCallConsentValid(consent: CallConsent | undefined, revision = 0): boolean {
  return hasRecordedConsent(consent) && consentWithdrawalCount(consent) === revision;
}

export function hasRecordedConsent(consent: CallConsent | undefined | null): boolean {
  return Boolean(
    consent?.accepted === true &&
      consent.noticeVersion?.trim() &&
      consent.recordedBy?.trim() &&
      Number.isFinite(Date.parse(consent.recordedAt)),
  );
}
