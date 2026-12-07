import { describe, expect, it } from 'vitest';
import { requiresIosHomeScreenInstall } from '../src/device';
import {
  formatAlertChannels,
  formatCallStatus,
  formatCallTopics,
  formatCaseEventLabel,
  formatDeliveryStatus,
  formatDurationSec,
  formatElapsedMs,
  formatInstrumentSummary,
  formatItemNumbers,
  formatNokDeliveries,
  formatPainAreaLabel,
  formatPainGuidanceLabel,
  formatSgDateTime,
  formatSgPhone,
  formatSpeakerName,
  formatSpeechMetricsLine,
  triageBadgeTone,
  withAudioTimestamp,
} from '../src/format';

describe('staff display helpers', () => {
  it('maps urgency to a tone and leaves unknown values calm', () => {
    expect(triageBadgeTone('emergency')).toBe('emergency');
    expect(triageBadgeTone('urgent')).toBe('urgent');
    expect(triageBadgeTone('mystery')).toBe('watch');
  });

  it('formats times in Singapore time and offsets inside a recording', () => {
    expect(formatSgDateTime('2026-10-02T07:41:00.000Z')).toBe('2 Oct, 15:41');
    expect(formatSgDateTime('not-a-date')).toBe('not-a-date');
    expect(formatElapsedMs(125000)).toBe('2:05');
    expect(formatElapsedMs(undefined)).toBe('');
  });

  it('labels transcript turns with the senior name, not the greeting name', () => {
    expect(formatSpeakerName('agent', 'Lim Mei Ling')).toBe('KopiChat');
    expect(formatSpeakerName('resident', 'Lim Mei Ling')).toBe('Lim Mei Ling');
    expect(formatSpeakerName('resident', '  ')).toBe('Senior');
  });

  it('describes calls, history events and speech in plain words', () => {
    expect(formatCallStatus('no_answer')).toBe('No answer');
    expect(formatCallStatus('mystery')).toBe('mystery');
    expect(formatCaseEventLabel('rank_changed')).toBe('Rank adjusted');
    expect(formatCaseEventLabel('something_new')).toBe('something new');
    expect(formatDurationSec(64)).toBe('1:04');
    expect(formatDurationSec(null)).toBe('');
    expect(formatSpeechMetricsLine({ lexicalDiversity: 0.512, repairRate: 1.25, responseLatencyMs: 1500, topicCoherence: null })).toBe(
      'vocabulary 0.51 · self-corrections 1.3 · reply 1.5 s · coherence —',
    );
  });

  it('names alert channels in plain words for next-of-kin', () => {
    expect(formatAlertChannels(['sms', 'voice', 'push'])).toBe('text message, phone call, app alert');
    expect(formatAlertChannels(['fax'])).toBe('fax');
  });

  it('shows whether a notification reached the phone, with the carrier reason for staff', () => {
    expect(formatDeliveryStatus(undefined)).toBe('Sent');
    expect(formatDeliveryStatus({ status: 'sent' })).toBe('Sent');
    expect(formatDeliveryStatus({ status: 'delivered' })).toBe('Delivered');
    expect(formatDeliveryStatus({ status: 'undelivered', errorCode: '30007' })).toBe('Not delivered (carrier blocked, code 30007)');
    expect(formatDeliveryStatus({ status: 'failed', errorCode: '21610' })).toBe('Not delivered (code 21610)');
    expect(formatDeliveryStatus({ status: 'no_answer' })).toBe('No answer');
    expect(formatDeliveryStatus({ status: 'mystery' })).toBe('Sent');
  });

  it('tells next-of-kin which alerts reached them, in plain words', () => {
    expect(
      formatNokDeliveries([
        { channel: 'sms', status: 'undelivered', errorCode: '30007' },
        { channel: 'voice', status: 'answered', errorCode: null },
        { channel: 'email', status: null, errorCode: null },
        { channel: 'push', status: null, errorCode: null },
        { channel: 'push', status: null, errorCode: null },
        { channel: 'fax', status: 'sent', errorCode: null },
      ]),
    ).toBe('text message (not delivered), phone call (answered), email, app alert, fax');
  });

  it('lists call topics without capitals in the middle of a sentence', () => {
    expect(formatCallTopics(['A visit from her grandson this Sunday', 'Walking at East Coast Park'])).toBe(
      'A visit from her grandson this Sunday · Walking at East Coast Park',
    );
    expect(formatCallTopics(['Lunch'])).toBe('Lunch');
  });

  it('formats Singapore +65 care-team and senior numbers cleanly', () => {
    expect(formatSgPhone('+6591234567')).toBe('+65 9123 4567');
    expect(formatSgPhone('+6561234567')).toBe('+65 6123 4567');
    expect(formatSgPhone('+6580001234')).toBe('+65 8000 1234');
    expect(formatSgPhone('+15005550006')).toBe('+15005550006');
    expect(formatSgPhone('')).toBe('');
  });

  it('asks iPhone users to add KopiChat to the home screen before alerts', () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15';
    expect(requiresIosHomeScreenInstall(iphone, false)).toBe(true);
    expect(requiresIosHomeScreenInstall(iphone, true)).toBe(false);
    expect(requiresIosHomeScreenInstall('Mozilla/5.0 (Linux; Android 15) Chrome/140', false)).toBe(false);
  });

  it('starts the recording at the quoted words', () => {
    expect(withAudioTimestamp('https://x/a.wav?sig=1', 55400)).toBe('https://x/a.wav?sig=1#t=55');
    expect(withAudioTimestamp('https://x/a.wav', undefined)).toBe('https://x/a.wav');
  });

  it('writes a list of unaskable items as prose, not as one run-together number', () => {
    expect(formatItemNumbers([12])).toBe('item 12');
    expect(formatItemNumbers([23, 24])).toBe('items 23 and 24');
    expect(formatItemNumbers([7, 12, 23])).toBe('items 7, 12 and 23');
  });

  it('reads an instrument against its own cutoff once it is complete', () => {
    expect(formatInstrumentSummary({ score: 3, answered: 2, of: 2, askable: 2, cutoff: 3, positive: true })).toBe(
      '3, at or above its cutoff of 3',
    );
    expect(formatInstrumentSummary({ score: 2, answered: 2, of: 2, askable: 2, cutoff: 3, positive: false })).toBe(
      '2, below its cutoff of 3',
    );
  });

  it('tells an unfinished instrument apart from one the telephone cannot finish', () => {
    expect(formatInstrumentSummary({ score: 3, answered: 1, of: 3, askable: 3, cutoff: 6, positive: null })).toBe(
      'answered 1 of 3, so it cannot be read yet',
    );
    expect(formatInstrumentSummary({ score: 2, answered: 3, of: 5, askable: 3, cutoff: 3, positive: null })).toBe(
      'only 3 of its 5 items can be asked by telephone, so KopiChat never reports a result for it. 3 answered, scoring 2',
    );
  });

  it('falls back to a cutoff it was not told, rather than printing undefined', () => {
    expect(formatInstrumentSummary({ score: 1, answered: 3, of: 3, positive: true })).toBe('1, at or above its cutoff');
    expect(formatInstrumentSummary({ score: 1, answered: 1, of: 3, positive: null })).toBe(
      'answered 1 of 3, so it cannot be read yet',
    );
  });

  it('formats I5 body pain areas and non-diagnostic guidance paths', () => {
    expect(formatPainAreaLabel('knee')).toBe('Knee');
    expect(formatPainAreaLabel('general_body')).toBe('General body aches');
    expect(formatPainAreaLabel(null)).toBe('Body aches');
    expect(formatPainGuidanceLabel('gentle_exercises')).toContain('stretching');
    expect(formatPainGuidanceLabel('connect_doctor')).toContain('polyclinic');
    expect(formatPainGuidanceLabel('gentle_exercises', 'Custom label')).toBe('Custom label');
  });
});
