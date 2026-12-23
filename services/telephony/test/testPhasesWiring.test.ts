import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DestinationGuardError } from '../../../test-phases/lib/destinationGuard.mjs';
import { dialPhase1Client, dialPhase1Minimal, dialPhase2, dialPhase3 } from '../../../test-phases/lib/dial.mjs';
import { phase1ClientDialArgs, phase1MinimalDialArgs, phase2DialArgs, phase3DialArgs } from '../../../test-phases/lib/dialArgs.mjs';

// Phase 3F, plan 8.2 items 6 and 7. The scripts build their dial arguments with these functions and
// hand them to the guarded entry points, so a test that builds the arguments the same way and calls the
// same entry point exercises the code the scripts run. Every provider here is a mock; no script is run.
const ALLOWED = '+6500000001';
const OTHER = '+6500000002';
const FROM = '+6500000003';
const DEMO_URL = 'https://demo.twilio.com/docs/voice.xml';

function cfg(over: Record<string, unknown> = {}) {
  return {
    accountSid: 'AC_synthetic',
    apiKeySid: 'SK_synthetic',
    apiKeySecret: 'secret_synthetic',
    from: FROM,
    to: ALLOWED,
    apiBaseUrl: 'https://api.example.test',
    allowlist: ALLOWED as string | undefined,
    ...over,
  };
}

function mockFetch() {
  const calls: Array<{ url: string; init: any }> = [];
  const fn = vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    return { ok: true, status: 201, json: async () => ({ sid: 'CA_synthetic' }) };
  });
  return { fn, calls, to: () => new URLSearchParams(calls[0]!.init.body.toString()).get('To') };
}
function mockClient() {
  const placeCall = vi.fn(async (_a: unknown) => ({ providerCallId: 'CA_synthetic' }));
  return { client: { placeCall }, placeCall };
}

const FETCH_PATHS = [
  {
    name: 'phase 1 --demo-url',
    run: (c: ReturnType<typeof cfg>, f: typeof fetch) => dialPhase1Minimal(phase1MinimalDialArgs({ fetch: f, config: c, demoUrl: true, twiml: '<Response/>' })),
  },
  {
    name: 'phase 1 --minimal',
    run: (c: ReturnType<typeof cfg>, f: typeof fetch) => dialPhase1Minimal(phase1MinimalDialArgs({ fetch: f, config: c, demoUrl: false, twiml: '<Response/>' })),
  },
  {
    name: 'phase 2 placePhase2Call',
    run: (c: ReturnType<typeof cfg>, f: typeof fetch) =>
      dialPhase2(phase2DialArgs({ fetch: f, cfg: c, twimlUrl: 'https://t.example.test/twiml', statusUrl: 'https://t.example.test/status' })),
  },
  {
    name: 'phase 3 POST /api/dial',
    run: (c: ReturnType<typeof cfg>, f: typeof fetch) => dialPhase3(phase3DialArgs({ fetch: f, cfg: c, twimlUrl: 'https://t.example.test/twiml' })),
  },
];

describe.each(FETCH_PATHS)('$name, built and dialled as the script does', (path) => {
  it('sends exactly one request to the script\'s own destination', async () => {
    const m = mockFetch();
    await path.run(cfg(), m.fn as never);
    expect(m.calls).toHaveLength(1);
    expect(m.to()).toBe(ALLOWED);
    expect(m.calls[0]!.url).toBe('https://api.example.test/2010-04-01/Accounts/AC_synthetic/Calls.json');
    expect(m.calls[0]!.init.headers.authorization).toBe(`Basic ${Buffer.from('SK_synthetic:secret_synthetic').toString('base64')}`);
  });

  it.each([
    ['no allowlist configured', { allowlist: undefined }],
    ['an empty allowlist', { allowlist: '' }],
    ['a destination off the list', { to: OTHER }],
    ['a malformed destination', { to: '91234567' }],
  ])('refuses %s with zero provider calls', async (_n, over) => {
    const m = mockFetch();
    await expect(path.run(cfg(over), m.fn as never)).rejects.toThrow(DestinationGuardError);
    expect(m.fn).not.toHaveBeenCalled();
  });

  it('dials the destination it checked when the list holds several', async () => {
    const m = mockFetch();
    await path.run(cfg({ to: OTHER, allowlist: `${ALLOWED},${OTHER}` }), m.fn as never);
    expect(m.to()).toBe(OTHER);
  });
});

describe('what each script used to send is still sent', () => {
  const form = (m: ReturnType<typeof mockFetch>) => new URLSearchParams(m.calls[0]!.init.body.toString());

  it('phase 1 --demo-url: Url only, no status callback, no abort signal', async () => {
    const m = mockFetch();
    await dialPhase1Minimal(phase1MinimalDialArgs({ fetch: m.fn as never, config: cfg(), demoUrl: true, twiml: '<Response/>' }));
    expect(form(m).get('Url')).toBe(DEMO_URL);
    expect(form(m).has('Twiml')).toBe(false);
    expect(form(m).has('StatusCallback')).toBe(false);
    expect(m.calls[0]!.init.signal).toBeUndefined();
  });

  it('phase 1 --minimal: inline Twiml', async () => {
    const m = mockFetch();
    await dialPhase1Minimal(phase1MinimalDialArgs({ fetch: m.fn as never, config: cfg(), demoUrl: false, twiml: '<Response><Say>hi</Say></Response>' }));
    expect(form(m).get('Twiml')).toBe('<Response><Say>hi</Say></Response>');
    expect(form(m).has('Url')).toBe(false);
  });

  it('phase 2: Url, optional StatusCallback with the four events, 15 s timeout', async () => {
    const withCb = mockFetch();
    await dialPhase2(phase2DialArgs({ fetch: withCb.fn as never, cfg: cfg(), twimlUrl: 'https://t.example.test/twiml', statusUrl: 'https://t.example.test/status' }));
    expect(form(withCb).get('Url')).toBe('https://t.example.test/twiml');
    expect(form(withCb).get('StatusCallback')).toBe('https://t.example.test/status');
    expect(form(withCb).get('StatusCallbackMethod')).toBe('POST');
    expect(form(withCb).getAll('StatusCallbackEvent')).toEqual(['initiated', 'ringing', 'answered', 'completed']);
    expect(withCb.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    const without = mockFetch();
    await dialPhase2(phase2DialArgs({ fetch: without.fn as never, cfg: cfg(), twimlUrl: 'https://t.example.test/twiml', statusUrl: undefined }));
    expect(form(without).has('StatusCallback')).toBe(false);
  });

  it('phase 3: Url only, 15 s timeout', async () => {
    const m = mockFetch();
    await dialPhase3(phase3DialArgs({ fetch: m.fn as never, cfg: cfg(), twimlUrl: 'https://t.example.test/twiml' }));
    expect(form(m).get('Url')).toBe('https://t.example.test/twiml');
    expect(form(m).has('StatusCallback')).toBe(false);
    expect(m.calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('phase 1 default branch (TwilioVoiceClient.placeCall), built and dialled as the script does', () => {
  it('calls placeCall once with the script\'s destination, origin, TwiML and limits', async () => {
    const m = mockClient();
    await dialPhase1Client(phase1ClientDialArgs({ client: m.client, config: cfg(), twiml: '<Response/>' }));
    expect(m.placeCall).toHaveBeenCalledTimes(1);
    expect(m.placeCall.mock.calls[0]![0]).toEqual({ to: ALLOWED, from: FROM, twiml: '<Response/>', ringTimeoutSec: 30, maxCallSec: 120 });
  });

  it.each([
    ['no allowlist', { allowlist: undefined }],
    ['an empty allowlist', { allowlist: '' }],
    ['a destination off the list', { to: OTHER }],
  ])('refuses %s with zero placeCall calls', async (_n, over) => {
    const m = mockClient();
    await expect(dialPhase1Client(phase1ClientDialArgs({ client: m.client, config: cfg(over), twiml: '<Response/>' }))).rejects.toThrow(DestinationGuardError);
    expect(m.placeCall).not.toHaveBeenCalled();
  });
});

// Secondary tripwire only (plan 8.2 item 7): a scan alone can pass when the guard sits in a different
// branch from the dial, which is why the tests above drive the real entry points.
describe('source scan of the three scripts', () => {
  const root = new URL('../../../test-phases/', import.meta.url);
  const scripts = ['phase1-ring-test.mjs', 'phase2-webhook-test.mjs', 'phase3-voice-test.mjs'];

  it.each(scripts)('%s dials only through test-phases/lib/dial.mjs', (file) => {
    const text = readFileSync(new URL(file, root), 'utf8');
    expect(text).toMatch(/lib\/dial\.mjs/);
    expect(text).toMatch(/lib\/dialArgs\.mjs/);
    expect(text).not.toMatch(/Calls\.json/);
    expect(text).not.toMatch(/\.placeCall\(/);
    expect(text).toMatch(/TEST_DESTINATION_ALLOWLIST/);
  });
});
