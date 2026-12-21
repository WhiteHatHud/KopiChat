import { describe, expect, it, vi } from 'vitest';
import { buildVoiceAlertTwiml, DeliveryError, FcmPush, SendGridEmail, TwilioSms, TwilioVoiceAlert } from '../src/channels.js';
import { entry } from './fixtures.js';

const twilio = { accountSid: 'AC123', apiKeySid: 'SK123', apiKeySecret: 'test-secret', apiBaseUrl: 'https://twilio.test' };

function fetchReturning(status: number, json: unknown, headers: Record<string, string> = {}) {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify(json), { status, headers }));
}

async function rejection(p: Promise<unknown>): Promise<DeliveryError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DeliveryError);
  return err as DeliveryError;
}

describe('TwilioSms', () => {
  const sms = (f: typeof fetch) => new TwilioSms({ ...twilio, from: '+6591230007', allowedPrefixes: ['+65'] }, f);

  it('posts the message with API key auth', async () => {
    const f = fetchReturning(201, { sid: 'SM1' });
    expect(await sms(f).send(entry())).toEqual({ providerId: 'SM1' });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://twilio.test/2010-04-01/Accounts/AC123/Messages.json');
    expect((init!.headers as Record<string, string>).authorization).toBe(`Basic ${Buffer.from('SK123:test-secret').toString('base64')}`);
    const body = init!.body as URLSearchParams;
    expect(body.get('To')).toBe('+6591230002');
    expect(body.get('From')).toBe('+6591230007');
    expect(body.get('Body')).toContain('Please contact Mdm Lim');
    expect(body.get('Body')).toContain('995');
    expect(body.has('StatusCallback')).toBe(false);
  });

  it('asks Twilio for delivery reports on a URL that names the outbox entry, not the recipient', async () => {
    const f = fetchReturning(201, { sid: 'SM1' });
    const e = entry();
    await new TwilioSms({ ...twilio, statusCallbackBaseUrl: 'https://telephony.test', from: '+6591230007', allowedPrefixes: ['+65'] }, f).send(e);
    const body = f.mock.calls[0]![1]!.body as URLSearchParams;
    expect(body.get('StatusCallback')).toBe(`https://telephony.test/twilio/delivery-status?outboxId=${e.id}`);
    expect(body.get('StatusCallback')).not.toContain(e.address.slice(1));
  });

  it('refuses destinations outside the allowed countries without calling Twilio', async () => {
    const f = fetchReturning(201, { sid: 'SM1' });
    const err = await rejection(sms(f).send(entry({ address: '+14155550100' })));
    expect(err).toMatchObject({ retryable: false, code: 'destination_not_allowed' });
    expect(err.message).not.toContain('4155550100');
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    [400, 21211, false],
    [500, 20500, true],
    [429, 20429, true],
    [401, 'provider_auth', false],
    [403, 'provider_auth', false],
  ])('classifies HTTP %i as retryable=%s', async (status, code, retry) => {
    const err = await rejection(sms(fetchReturning(status, { code, message: 'nope' })).send(entry()));
    expect(err).toMatchObject({ retryable: retry, code: String(code) });
    expect(err.message).toBe(`Twilio ${status}: nope`);
  });

  it('retries network errors and handles non-JSON responses', async () => {
    const down = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    expect(await rejection(sms(down).send(entry()))).toMatchObject({ retryable: true, message: expect.stringMatching(/ECONNRESET/) });
    const html = vi.fn(async () => new Response('<html>', { status: 502 }));
    expect(await rejection(sms(html).send(entry()))).toMatchObject({ retryable: true, message: 'Twilio 502: unknown error', code: undefined });
  });
});

describe('buildVoiceAlertTwiml', () => {
  it('reads the message twice without links', () => {
    const xml = buildVoiceAlertTwiml(
      '[KopiChat Immediate action] Mdm Lim & Wei Ming\nPlease call right away or dial 995.\nDetails: https://app.example/family',
      'Google.en-US-Neural2-F',
    );
    expect(xml).not.toContain('https://');
    expect(xml.match(/<Say /g)).toHaveLength(2);
    expect(xml).toContain('KopiChat Immediate action Mdm Lim &amp; Wei Ming Please call right away or dial 995.');
    expect(xml).toContain('language="en-US"');
  });

  it('matches the language tag to a configured Singapore English voice', () => {
    const xml = buildVoiceAlertTwiml('[KopiChat Immediate action] Mdm Lim needs help\nDetails: https://app.example/staff/cases/1', 'Google.en-SG-Standard-A');
    expect(xml).toContain('voice="Google.en-SG-Standard-A" language="en-SG"');
    expect(xml).toContain('KopiChat Immediate action Mdm Lim needs help');
  });
});

describe('TwilioVoiceAlert', () => {
  it('places a short call that speaks the alert', async () => {
    const f = fetchReturning(201, { sid: 'CA1' });
    const voice = new TwilioVoiceAlert({ ...twilio, from: '+6591230006', sayVoice: 'Google.en-US-Neural2-F' }, f);
    expect(await voice.send(entry({ channel: 'voice' }))).toEqual({ providerId: 'CA1' });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://twilio.test/2010-04-01/Accounts/AC123/Calls.json');
    const body = init!.body as URLSearchParams;
    expect(body.get('From')).toBe('+6591230006');
    expect(body.get('Twiml')).toContain('<Say');
    expect(body.get('TimeLimit')).toBe('120');
    expect(body.has('StatusCallback')).toBe(false);
  });

  it('reports the call outcome when a status callback origin is configured', async () => {
    const f = fetchReturning(201, { sid: 'CA1' });
    const e = entry({ channel: 'voice' });
    const cfg = { ...twilio, statusCallbackBaseUrl: 'https://telephony.test', from: '+6591230006', sayVoice: 'Google.en-US-Neural2-F' };
    await new TwilioVoiceAlert(cfg, f).send(e);
    const body = f.mock.calls[0]![1]!.body as URLSearchParams;
    expect(body.get('StatusCallback')).toBe(`https://telephony.test/twilio/delivery-status?outboxId=${e.id}`);
    expect(body.get('StatusCallbackMethod')).toBe('POST');
  });

  it.each([401, 403])('classifies HTTP %i as provider_auth', async (status) => {
    const voice = new TwilioVoiceAlert({ ...twilio, from: '+6591230006', sayVoice: 'Google.en-US-Neural2-F' }, fetchReturning(status, { code: 20003 }));
    expect(await rejection(voice.send(entry({ channel: 'voice' })))).toMatchObject({ retryable: false, code: 'provider_auth' });
  });
});

describe('SendGridEmail', () => {
  const email = (f: typeof fetch) => new SendGridEmail({ apiKey: 'sg-test', from: 'alerts@example.sg', fromName: 'KopiChat', apiBaseUrl: 'https://sg.test' }, f);
  const mail = entry({ channel: 'email', address: 'weiming@example.sg' });

  it('sends a plain-text message without click tracking', async () => {
    const f = fetchReturning(202, {}, { 'x-message-id': 'MSG1' });
    expect(await email(f).send(mail)).toEqual({ providerId: 'MSG1' });
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe('https://sg.test/v3/mail/send');
    expect((init!.headers as Record<string, string>).authorization).toBe('Bearer sg-test');
    const body = JSON.parse(init!.body as string);
    expect(body.personalizations).toEqual([{ to: [{ email: 'weiming@example.sg' }] }]);
    expect(body.from).toEqual({ email: 'alerts@example.sg', name: 'KopiChat' });
    expect(body.subject).toBe(mail.subject);
    expect(body.content).toEqual([{ type: 'text/plain', value: mail.body }]);
    expect(body.tracking_settings.click_tracking.enable).toBe(false);
  });

  it('works without a message id', async () => {
    expect(await email(fetchReturning(202, {})).send(mail)).toEqual({});
  });

  it('keeps CR/LF in the subject as JSON text and sends body as literal plain text', async () => {
    const f = fetchReturning(202, {});
    const e = { ...mail, subject: 'hello\r\nBcc: victim@example.sg', body: '<literal>\nhttps://example.test' };
    await email(f).send(e);
    const parsed = JSON.parse(f.mock.calls[0]![1]!.body as string);
    expect(parsed.subject).toBe('hello Bcc: victim@example.sg');
    expect(parsed.subject).not.toMatch(/[\r\n]/);
    expect(parsed.content).toEqual([{ type: 'text/plain', value: e.body }]);
  });

  it('classifies errors', async () => {
    expect(await rejection(email(fetchReturning(400, { errors: [{ message: 'bad address' }] })).send(mail))).toMatchObject({
      retryable: false,
      code: '400',
      message: 'SendGrid 400: bad address',
    });
    expect(await rejection(email(fetchReturning(503, {})).send(mail))).toMatchObject({ retryable: true, message: 'SendGrid 503: unknown error' });
    for (const status of [401, 403]) {
      expect(await rejection(email(fetchReturning(status, {})).send(mail))).toMatchObject({ retryable: false, code: 'provider_auth' });
    }
  });

  it('uses the public API by default', async () => {
    const f = fetchReturning(202, {});
    await new SendGridEmail({ apiKey: 'k', from: 'a@b.sg', fromName: 'KopiChat' }, f).send(mail);
    expect(f.mock.calls[0]![0]).toBe('https://api.sendgrid.com/v3/mail/send');
  });
});

describe('FcmPush', () => {
  const push = entry({ channel: 'push', address: 'fcm-token', recipient: 'staff' });

  it('sends a notification that opens the linked page', async () => {
    const send = vi.fn(async () => 'projects/p/messages/1');
    expect(await new FcmPush(send).send(push)).toEqual({ providerId: 'projects/p/messages/1' });
    expect(send).toHaveBeenCalledWith({
      token: 'fcm-token',
      notification: {
        title: push.subject,
        body: '[KopiChat Immediate action] Mdm Lim reported sudden symptoms.\nPlease contact Mdm Lim right away (or call 995 in an emergency).',
      },
      data: { caseId: 'case-1', urgency: 'emergency' },
      webpush: { fcmOptions: { link: 'https://app.example/family' } },
    });
  });

  it('omits the link when there is none', async () => {
    const send = vi.fn(async (_m: unknown) => 'id');
    await new FcmPush(send).send({ ...push, body: 'No link here' });
    expect(send.mock.calls[0]![0]).not.toHaveProperty('webpush');
  });

  it('gives up on dead tokens and retries other errors', async () => {
    const fail = (code?: string) => new FcmPush(async () => Promise.reject(Object.assign(new Error('fcm error'), code ? { code } : {})));
    expect(await rejection(fail('messaging/registration-token-not-registered').send(push))).toMatchObject({ retryable: false });
    expect(await rejection(fail('messaging/internal-error').send(push))).toMatchObject({ retryable: true });
    expect(await rejection(fail().send(push))).toMatchObject({ retryable: true, message: 'FCM: fcm error' });
  });
});
