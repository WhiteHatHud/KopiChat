import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DestinationGuardError, guardedDial, parseAllowlist } from '../../../test-phases/lib/destinationGuard.mjs';
import { dialPhase1Client, dialPhase1Minimal, dialPhase2, dialPhase3 } from '../../../test-phases/lib/dial.mjs';

// Synthetic placeholders already used in the repo's fixtures. Nothing here is dialled: every provider is a mock.
const ALLOWED = '+6500000001';
const OTHER = '+6500000002';
const FROM = '+6561234567';

type Args = Record<string, any>;

interface Path {
  name: string;
  /** Builds the arguments plus the mock provider that records every call. */
  make(over?: Args): { args: Args; provider: { calls: number; sentTo(): string | null }; run(a: Args): Promise<unknown> };
}

function fetchPath(name: string, entry: (a: any) => Promise<unknown>, extra: Args = {}): Path {
  return {
    name,
    make(over = {}) {
      const sent: string[] = [];
      let calls = 0;
      const fetchMock = vi.fn(async (_url: string, init: { body: URLSearchParams | string }) => {
        calls++;
        sent.push(new URLSearchParams(init.body.toString()).get('To') ?? '');
        return { ok: true, status: 201, json: async () => ({ sid: 'CA_synthetic' }) };
      });
      const args = {
        fetch: fetchMock,
        accountSid: 'AC_synthetic',
        authHeader: 'Basic c3ludGhldGlj',
        to: ALLOWED,
        from: FROM,
        url: 'https://example.test/twiml',
        allowlist: ALLOWED,
        ...extra,
        ...over,
      };
      return { args, provider: { get calls() { return calls; }, sentTo: () => sent[0] ?? null }, run: entry };
    },
  };
}

const clientPath: Path = {
  name: 'dialPhase1Client',
  make(over = {}) {
    const sent: string[] = [];
    let calls = 0;
    const client = {
      placeCall: vi.fn(async (a: { to: string }) => {
        calls++;
        sent.push(a.to);
        return { providerCallId: 'CA_synthetic' };
      }),
    };
    const args = { client, to: ALLOWED, from: FROM, twiml: '<Response/>', allowlist: ALLOWED, ...over };
    return { args, provider: { get calls() { return calls; }, sentTo: () => sent[0] ?? null }, run: (a) => dialPhase1Client(a as never) };
  },
};

const PATHS: Path[] = [
  fetchPath('dialPhase1Minimal (url)', (a) => dialPhase1Minimal(a)),
  fetchPath('dialPhase1Minimal (inline twiml)', (a) => dialPhase1Minimal(a), { url: undefined, twiml: '<Response/>' }),
  fetchPath('dialPhase2', (a) => dialPhase2(a), { statusCallback: 'https://example.test/status' }),
  fetchPath('dialPhase3', (a) => dialPhase3(a)),
  clientPath,
];

describe.each(PATHS)('$name', (path) => {
  it.each([
    ['a missing allowlist', { allowlist: undefined }],
    ['an empty allowlist', { allowlist: '' }],
    ['a whitespace allowlist', { allowlist: '   ' }],
    ['an empty array', { allowlist: [] }],
    ['only separators', { allowlist: ',' }],
    ['a trailing comma', { allowlist: `${ALLOWED},` }],
    ['an entry that is not E.164', { allowlist: `${ALLOWED},abc` }],
    ['a destination not on the list', { to: OTHER }],
    ['a destination that is not E.164', { to: '91234567' }],
    ['a destination with whitespace', { to: ` ${ALLOWED}` }],
    ['an empty destination', { to: '' }],
    ['a missing destination', { to: undefined }],
  ])('refuses %s without any provider call', async (_n, over) => {
    const { args, provider, run } = path.make(over);
    await expect(run(args)).rejects.toThrow(DestinationGuardError);
    expect(provider.calls).toBe(0);
  });

  it('makes exactly one provider call, to the checked destination', async () => {
    const { args, provider, run } = path.make({ to: OTHER, allowlist: `${ALLOWED}, ${OTHER}` });
    await run(args);
    expect(provider.calls).toBe(1);
    expect(provider.sentTo()).toBe(OTHER);
  });

  it('accepts the list as an array of E.164 strings', async () => {
    const { args, provider, run } = path.make({ allowlist: [ALLOWED] });
    await run(args);
    expect(provider.calls).toBe(1);
  });

  it('sends what it checked even if the caller changes the destination while it runs', async () => {
    const reads: string[] = [];
    const base = path.make();
    const args = {
      ...base.args,
      get to() {
        reads.push('read');
        return reads.length === 1 ? ALLOWED : OTHER;
      },
    };
    await base.run(args);
    expect(reads).toHaveLength(1);
    expect(base.provider.sentTo()).toBe(ALLOWED);
    // Changing the caller's object afterwards changes nothing that was already sent.
    (args as Args).allowlist = OTHER;
    expect(base.provider.calls).toBe(1);
  });
});

describe('fetch entry points build the real request', () => {
  it('posts to the account Calls resource with Basic auth and the checked destination, and returns the parsed reply', async () => {
    const { args, provider, run } = PATHS[2]!.make({ to: ALLOWED, apiBaseUrl: 'https://api.example.test' });
    const result = await run(args);
    const [url, init] = args.fetch.mock.calls[0];
    expect(url).toBe('https://api.example.test/2010-04-01/Accounts/AC_synthetic/Calls.json');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe('Basic c3ludGhldGlj');
    const form = new URLSearchParams(init.body.toString());
    expect(form.get('From')).toBe(FROM);
    expect(form.get('Url')).toBe('https://example.test/twiml');
    expect(form.get('StatusCallback')).toBe('https://example.test/status');
    expect(provider.calls).toBe(1);
    expect(result).toMatchObject({ ok: true, status: 201, json: { sid: 'CA_synthetic' } });
  });
});

describe('guard primitives', () => {
  it('parses a comma-separated E.164 list and refuses everything else', () => {
    expect(parseAllowlist(` ${ALLOWED} , ${OTHER} `)).toEqual([ALLOWED, OTHER]);
    for (const bad of [undefined, null, 5, '', '  ', ',', `${ALLOWED},,${OTHER}`, `${ALLOWED};${OTHER}`, '+0123456789']) {
      expect(() => parseAllowlist(bad as never), String(bad)).toThrow(DestinationGuardError);
    }
  });

  it('refuses an array allowlist with holes or non-string entries, and never dials', async () => {
    const sparse: unknown[] = [ALLOWED, undefined];
    delete sparse[1];
    const holeFirst: unknown[] = new Array(2);
    holeFirst[1] = ALLOWED;
    const bad: unknown[] = [sparse, holeFirst, [ALLOWED, undefined], [ALLOWED, null], [ALLOWED, 5], [ALLOWED, {}], [ALLOWED, ''], [ALLOWED, ['x']]];
    for (const list of bad) {
      const dial = vi.fn(async (to: string) => to);
      await expect(guardedDial(ALLOWED, list, dial), JSON.stringify(list)).rejects.toThrow(DestinationGuardError);
      expect(dial).not.toHaveBeenCalled();
    }
  });

  it('calls dial once with the checked destination, and never on a refusal', async () => {
    const dial = vi.fn(async (to: string) => to);
    await expect(guardedDial(ALLOWED, ALLOWED, dial)).resolves.toBe(ALLOWED);
    await expect(guardedDial(OTHER, ALLOWED, dial)).rejects.toThrow(DestinationGuardError);
    expect(dial).toHaveBeenCalledTimes(1);
  });

  it('does not put a number in an error message', async () => {
    const err = await guardedDial(OTHER, ALLOWED, async () => 'x').catch((e: Error) => e);
    expect((err as Error).message).not.toContain(OTHER);
    expect((err as Error).message).not.toContain(ALLOWED);
  });
});

describe('import safety', () => {
  it.each(['destinationGuard.mjs', 'dial.mjs'])('%s reads no environment, file or credential', (file) => {
    const src = readFileSync(new URL(`../../../test-phases/lib/${file}`, import.meta.url), 'utf8');
    expect(src).not.toMatch(/process\.env|readFileSync|readFile|dotenv|\.env/);
  });
});
