import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { formatAccountReport, parseCredentials, readCredentialFile, runAccountCheck } from '../twilioAccountCheck.mjs';

// Synthetic identifiers only. Nothing reaches Twilio: every fetch below is a mock.
const SID = `AC${'a'.repeat(32)}`;
const KEY = `SK${'b'.repeat(32)}`;
const TOKEN = 'synthetic-token-value';
const CREDS = { accountSid: SID, authToken: TOKEN, keySid: KEY };

type Reply = { status: number; body: unknown };
function mockFetch(replies: Record<string, Reply>) {
  const calls: Array<{ url: string; headers: Record<string, string>; method: string }> = [];
  const fn = vi.fn(async (url: string, init: { headers: Record<string, string>; method?: string }) => {
    calls.push({ url, headers: init.headers, method: init.method ?? 'GET' });
    const key = Object.keys(replies).find((k) => url.includes(k));
    const r = key ? replies[key]! : { status: 599, body: {} };
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body };
  });
  return { fn, calls };
}
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const accountUrl = `/2010-04-01/Accounts/${SID}.json`;
const keyUrl = `/2010-04-01/Accounts/${SID}/Keys/${KEY}.json`;

describe('A4: signing token and dialling key belong to the account (plan 3.7)', () => {
  it('passes when both reads return 200 and the sids match', async () => {
    const { fn, calls } = mockFetch({ [keyUrl]: { status: 200, body: { sid: KEY } }, [accountUrl]: { status: 200, body: { sid: SID } } });
    const r = await runAccountCheck({ fetch: fn as any, ...CREDS });
    expect(r).toEqual({ a4a: { status: 200, match: true }, a4b: { status: 200, match: true }, ok: true });
    expect(calls).toHaveLength(2);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'GET']);
  });

  it('authenticates both reads with the Account SID and the token, never with the key', async () => {
    const { fn, calls } = mockFetch({ [keyUrl]: { status: 200, body: { sid: KEY } }, [accountUrl]: { status: 200, body: { sid: SID } } });
    await runAccountCheck({ fetch: fn as any, ...CREDS });
    for (const c of calls) expect(c.headers.authorization).toBe(basic(SID, TOKEN));
    expect(calls.map((c) => new URL(c.url).origin)).toEqual(['https://api.twilio.com', 'https://api.twilio.com']);
  });

  it('fails on 401 for the account read, with the status and no match', async () => {
    const { fn } = mockFetch({ [accountUrl]: { status: 401, body: { message: 'secret detail' } }, [keyUrl]: { status: 200, body: { sid: KEY } } });
    const r = await runAccountCheck({ fetch: fn as any, ...CREDS });
    expect(r.a4a).toEqual({ status: 401, match: false });
    expect(r.ok).toBe(false);
  });

  it('treats a 404 for the key as "not in this account"', async () => {
    const { fn } = mockFetch({ [accountUrl]: { status: 200, body: { sid: SID } }, [keyUrl]: { status: 404, body: {} } });
    const r = await runAccountCheck({ fetch: fn as any, ...CREDS });
    expect(r.a4b).toEqual({ status: 404, match: false });
    expect(r.ok).toBe(false);
  });

  it('fails on a 200 whose sid is another account or another key', async () => {
    const other = `AC${'c'.repeat(32)}`;
    const { fn } = mockFetch({ [accountUrl]: { status: 200, body: { sid: other } }, [keyUrl]: { status: 200, body: { sid: `SK${'d'.repeat(32)}` } } });
    const r = await runAccountCheck({ fetch: fn as any, ...CREDS });
    expect(r).toEqual({ a4a: { status: 200, match: false }, a4b: { status: 200, match: false }, ok: false });
  });

  it('survives a network error and an unreadable body without throwing or echoing them', async () => {
    const fn = vi.fn(async () => {
      throw new Error(`boom ${TOKEN}`);
    });
    const r = await runAccountCheck({ fetch: fn as any, ...CREDS });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(r.a4a.status).toBe(0);
  });

  it('refuses malformed identifiers before any request, so nothing is interpolated into a path', async () => {
    const { fn } = mockFetch({});
    await expect(runAccountCheck({ fetch: fn as any, ...CREDS, accountSid: 'AC/../x' })).rejects.toThrow(/TWILIO_ACCOUNT_SID/);
    await expect(runAccountCheck({ fetch: fn as any, ...CREDS, keySid: 'SK?x=1' })).rejects.toThrow(/TWILIO_API_KEY_SID/);
    expect(fn).not.toHaveBeenCalled();
  });

  it('can check key membership through the account-scoped key list instead, paging until found (prints found only)', async () => {
    const calls: string[] = [];
    const page1 = { keys: [{ sid: `SK${'e'.repeat(32)}` }], meta: { next_page_url: 'https://iam.twilio.com/v1/Keys?AccountSid=x&PageToken=2' } };
    const page2 = { keys: [{ sid: KEY }], meta: { next_page_url: null } };
    const fn = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      calls.push(url);
      expect(init.headers.authorization).toBe(basic(SID, TOKEN));
      const body = url.includes(accountUrl) ? { sid: SID } : url.includes('PageToken=2') ? page2 : page1;
      return { status: 200, ok: true, json: async () => body };
    });
    const r = await runAccountCheck({ fetch: fn as any, ...CREDS, keysVia: 'iam' });
    expect(r.a4b).toEqual({ status: 200, match: true });
    expect(calls.some((u) => u.startsWith('https://iam.twilio.com/v1/Keys?AccountSid=' + SID))).toBe(true);
  });

  it('never follows a next-page URL to another host', async () => {
    const fn = vi.fn(async (url: string) => {
      const body = url.includes(accountUrl)
        ? { sid: SID }
        : { keys: [], meta: { next_page_url: 'https://evil.example/v1/Keys?PageToken=2' } };
      return { status: 200, ok: true, json: async () => body };
    });
    const r = await runAccountCheck({ fetch: fn as any, ...CREDS, keysVia: 'iam' });
    expect(r.a4b.match).toBe(false);
    expect(fn.mock.calls.every(([u]) => !String(u).includes('evil.example'))).toBe(true);
  });

  it('prints only status codes and match booleans', () => {
    const text = formatAccountReport({ a4a: { status: 200, match: true }, a4b: { status: 404, match: false }, ok: false });
    expect(text).toBe('A4a status=200 match=true\nA4b status=404 match=false\nA4 fail\n');
  });
});

describe('A4 credentials: a mode-600 file or stdin, never argv', () => {
  const text = `TWILIO_ACCOUNT_SID=${SID}\nTWILIO_AUTH_TOKEN=${TOKEN}\nTWILIO_API_KEY_SID=${KEY}\n`;

  it('parses the three names, ignoring blank lines and comments', () => {
    expect(parseCredentials(`# c\n\n${text}`)).toEqual(CREDS);
  });

  it.each([
    ['a missing name', `TWILIO_ACCOUNT_SID=${SID}\nTWILIO_AUTH_TOKEN=${TOKEN}\n`],
    ['an unknown name', `${text}EXTRA=1\n`],
    ['a line without =', `${text}SYNTHETICSECRETLINE\n`],
    ['an empty value', `TWILIO_ACCOUNT_SID=\nTWILIO_AUTH_TOKEN=${TOKEN}\nTWILIO_API_KEY_SID=${KEY}\n`],
  ])('refuses %s without echoing any line', (_n, body) => {
    let message = '';
    try {
      parseCredentials(body);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toMatch(new RegExp(`${TOKEN}|SYNTHETICSECRETLINE|${SID}`));
  });

  it('reads a file only when it is mode 600 and owned by the caller', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kopichat-a4-'));
    const file = join(dir, 'creds');
    writeFileSync(file, text);
    chmodSync(file, 0o644);
    expect(() => readCredentialFile(file)).toThrow(/600/);
    chmodSync(file, 0o640);
    expect(() => readCredentialFile(file)).toThrow(/600/);
    chmodSync(file, 0o600);
    expect(readCredentialFile(file)).toEqual(CREDS);
  });

  it('the command line never takes a credential: an argument that looks like one is refused, and nothing is printed from it', () => {
    const r = spawnSync(process.execPath, [resolve(import.meta.dirname, '../check-twilio-account.mjs'), `--token=${TOKEN}`], {
      encoding: 'utf8',
      input: '',
      env: { PATH: '/usr/bin:/bin' },
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain(TOKEN);
  });
});

describe('A4 CLI exit status (fetch replaced by a preload; nothing leaves the process)', () => {
  const CLI = resolve(import.meta.dirname, '../check-twilio-account.mjs');
  const input = `TWILIO_ACCOUNT_SID=${SID}\nTWILIO_AUTH_TOKEN=${TOKEN}\nTWILIO_API_KEY_SID=${KEY}\n`;
  /** Runs the CLI with globalThis.fetch replaced: `status` for every read, the body echoing the sid in the URL. */
  function runCli(status: number) {
    const dir = mkdtempSync(join(tmpdir(), 'kopichat-a4-cli-'));
    const preload = join(dir, 'fetch.mjs');
    writeFileSync(
      preload,
      `globalThis.fetch = async (url) => {
        const sid = String(url).match(/\\/((?:AC|SK)[0-9a-f]{32})\\.json/g)?.pop()?.slice(1, -5);
        return { status: ${status}, ok: ${status} === 200, json: async () => ({ sid }) };
      };\n`,
    );
    return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, '--stdin'], {
      encoding: 'utf8',
      input,
      env: { PATH: '/usr/bin:/bin' },
    });
  }

  it('exits 0 and prints the report when both checks match', () => {
    const r = runCli(200);
    expect(r.stdout).toBe('A4a status=200 match=true\nA4b status=200 match=true\nA4 pass\n');
    expect(r.status).toBe(0);
  });

  it('a negative report is a result, not a failure to run: exit 1, report printed, no "A4 not run"', () => {
    const r = runCli(401);
    expect(r.stdout).toBe('A4a status=401 match=false\nA4b status=401 match=false\nA4 fail\n');
    expect(r.stderr).not.toMatch(/A4 not run/);
    expect(r.status).toBe(1);
  });
});
