import { signTwilioWebhook } from '@kopichat/cloud';
import type { FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import WebSocket from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';

const constructed = vi.hoisted(() => ({ n: 0 }));
vi.mock('../src/session.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/session.js')>();
  class Counting extends m.VoiceCallSession {
    constructor(...args: ConstructorParameters<typeof m.VoiceCallSession>) {
      super(...args);
      constructed.n++;
    }
  }
  return { ...m, VoiceCallSession: Counting };
});

import { createGatewayServer } from '../src/app.js';
import {
  STREAM_FORM_LABELS,
  readStreamSignatureConfig,
  streamSignatureForms,
  verifyStreamHandshake,
  type StreamSignatureConfig,
} from '../src/streamSignature.js';
import { IDS, setup, startMessage } from './fixtures.js';

const URL_ = 'wss://gw.example.test/twilio/stream';
const TOKEN = 'tok-primary-synthetic';
const SIG = signTwilioWebhook(TOKEN, URL_, {});

const env = (over: Record<string, string | undefined> = {}) => ({
  STREAM_SIGNATURE_MODE: 'enforce',
  TWILIO_AUTH_TOKEN: TOKEN,
  PUBLIC_STREAM_URL: URL_,
  STREAM_SIGNATURE_FORMS: 'wss+wss_slash',
  ...over,
});
const cfg = (over: Record<string, string | undefined> = {}) => readStreamSignatureConfig(env(over));

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  constructed.n = 0;
  vi.restoreAllMocks();
});

/** Every call made on the store, by method name. */
function countingStore<T extends object>(store: T): { store: T; calls: string[] } {
  const calls: string[] = [];
  const proxy = new Proxy(store, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { store: proxy, calls };
}

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(...chunk.toString().split('\n').filter(Boolean));
      cb();
    },
  });
  return { lines, stream, text: () => lines.join('\n'), parsed: () => lines.map((l) => JSON.parse(l) as Record<string, any>) };
}

async function gateway(
  signature: { config: StreamSignatureConfig; verify?: typeof verifyStreamHandshake } | undefined,
  opts: { call?: Parameters<typeof setup>[0]; logs?: ReturnType<typeof capture>; startTimeoutMs?: number } = {},
) {
  const ctx = await setup(opts.call);
  constructed.n = 0; // the fixture builds one session of its own
  const counted = countingStore(ctx.store);
  const connect = vi.spyOn(ctx.live, 'connect');
  app = createGatewayServer({
    ...ctx.deps,
    store: counted.store,
    startTimeoutMs: opts.startTimeoutMs,
    ...(signature ? { streamSignature: signature } : {}),
    ...(opts.logs ? { logger: { stream: opts.logs.stream, level: 'info' } } : {}),
  });
  await app.ready();
  return { ...ctx, storeCalls: counted.calls, connect };
}

const closed = (ws: { once(e: 'close', cb: () => void): unknown }) => new Promise<void>((r) => ws.once('close', () => r()));
const ok = (signature = SIG, extra: Record<string, string | string[]> = {}) => ({ headers: { 'x-twilio-signature': signature, ...extra } });

async function expectRefused(path: string, init: { headers?: Record<string, string | string[]> }, status = 403) {
  await expect(app!.injectWS(path, init as never)).rejects.toThrow(new RegExp(`Unexpected server response: ${status}`));
}

describe('enforce: rejected upgrades touch nothing (T-N, T-F, spies)', () => {
  const timeoutSentinel = 12_345;

  async function expectUntouched(ctx: Awaited<ReturnType<typeof gateway>>, timers: { mock: { calls: unknown[][] } }) {
    expect(ctx.storeCalls).toEqual([]);
    expect(ctx.connect).not.toHaveBeenCalled();
    expect(ctx.live.sessions).toHaveLength(0);
    expect(ctx.emergency.raised).toHaveLength(0);
    expect(constructed.n).toBe(0);
    expect(timers.mock.calls.filter((c: unknown[]) => c[1] === timeoutSentinel)).toHaveLength(0);
  }

  const cases: [string, string, Record<string, string | string[]>][] = [
    ['no header', '/twilio/stream', {}],
    ['empty header', '/twilio/stream', { 'x-twilio-signature': '' }],
    ['over-long header', '/twilio/stream', { 'x-twilio-signature': 'A'.repeat(70) }],
    ['wrong signature', '/twilio/stream', { 'x-twilio-signature': signTwilioWebhook('other', URL_, {}) }],
    ['signature for the wrong host', '/twilio/stream', { 'x-twilio-signature': signTwilioWebhook(TOKEN, 'wss://evil.example.test/twilio/stream', {}) }],
    ['signature for the wrong path', '/twilio/stream', { 'x-twilio-signature': signTwilioWebhook(TOKEN, 'wss://gw.example.test/other', {}) }],
    ['two signature lines, one valid', '/twilio/stream', { 'x-twilio-signature': [SIG, SIG] }],
    ['one joined value of two valid signatures', '/twilio/stream', { 'x-twilio-signature': `${SIG}, ${SIG}` }],
    ['a query with a signature valid for the bare URL', '/twilio/stream?x=1', { 'x-twilio-signature': SIG }],
    ['a query with a signature over the URL plus query', '/twilio/stream?x=1', { 'x-twilio-signature': signTwilioWebhook(TOKEN, `${URL_}?x=1`, {}) }],
    ['the settings header', '/twilio/stream', { 'x-twilio-signature': SIG, 'x-twilio-webhooks-signature-settings': 'key=abc,algorithm=HMAC_SHA256' }],
    ['a valid signature over an unlisted form', '/twilio/stream', { 'x-twilio-signature': signTwilioWebhook(TOKEN, 'https://gw.example.test/twilio/stream', {}) }],
  ];

  it.each(cases)('refuses %s with 403 before any store read, session, Gemini or timer', async (_n, path, headers) => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const ctx = await gateway({ config: cfg() }, { startTimeoutMs: timeoutSentinel });
    await expectRefused(path, { headers });
    await expectUntouched(ctx, timers);
  });

  it('fails closed when the verifier throws', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const ctx = await gateway({ config: cfg(), verify: () => { throw new Error('boom'); } }, { startTimeoutMs: timeoutSentinel });
    await expectRefused('/twilio/stream', ok());
    await expectUntouched(ctx, timers);
  });

  it('fails closed when the token is missing at runtime', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const ctx = await gateway({ config: { ...cfg(), tokens: {} } }, { startTimeoutMs: timeoutSentinel });
    await expectRefused('/twilio/stream', ok());
    await expectUntouched(ctx, timers);
  });

  it('still answers health checks', async () => {
    await gateway({ config: cfg() });
    expect((await app!.inject({ url: '/health' })).json()).toEqual({ ok: true });
    expect((await app!.inject({ url: '/healthz' })).json()).toEqual({ ok: true });
  });

  it('does not serve a trailing-slash path (T-route)', async () => {
    await gateway({ config: cfg() });
    await expectRefused('/twilio/stream/', ok(), 404);
  });
});

describe('enforce: duplicate header lines on a real socket (T-N)', () => {
  // injectWS builds the request in memory and has no raw header lines, so this one case listens on
  // loopback and sends repeated `X-Twilio-Signature` lines on the wire.
  it('refuses two separate X-Twilio-Signature lines even when one is valid', async () => {
    const ctx = await gateway({ config: cfg() });
    await app!.listen({ port: 0, host: '127.0.0.1' });
    const port = (app!.server.address() as { port: number }).port;
    const outcome = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/twilio/stream`, { headers: { 'x-twilio-signature': [SIG, SIG] } });
      ws.on('unexpected-response', (_req, res) => resolve(`status ${res.statusCode}`));
      ws.on('open', () => resolve('open'));
      ws.on('error', () => undefined);
    });
    expect(outcome).toBe('status 403');
    expect(ctx.storeCalls).toEqual([]);
    expect(ctx.live.sessions).toHaveLength(0);
  });

  it('admits the same signature sent once, on the same real socket path', async () => {
    const ctx = await gateway({ config: cfg() });
    await app!.listen({ port: 0, host: '127.0.0.1' });
    const port = (app!.server.address() as { port: number }).port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/twilio/stream`, { headers: { 'x-twilio-signature': SIG } });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    ws.send(startMessage());
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    ws.terminate();
  });
});

describe('enforce: accepted upgrades (T-P, T-H)', () => {
  it.each(['wss', 'https_slash_443'] as const)('admits a call signed over form %s and logs the label', async (label) => {
    const logs = capture();
    const signed = signTwilioWebhook(TOKEN, streamSignatureForms(URL_)[label], {});
    const ctx = await gateway({ config: cfg({ STREAM_SIGNATURE_FORMS: label }) }, { logs });
    const ws = await app!.injectWS('/twilio/stream', ok(signed));
    ws.send(startMessage());
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    expect(logs.text()).toContain(`accepted:${label}`);
    ws.terminate();
  });

  it('gives the same verdict whatever Host and forwarded headers say', async () => {
    const logs = capture();
    const ctx = await gateway({ config: cfg() }, { logs });
    const variants: Record<string, string>[] = [
      { host: 'evil.example.test' },
      { 'x-forwarded-host': 'evil.example.test', 'x-forwarded-proto': 'http' },
      { forwarded: 'host=evil.example.test;proto=http' },
      { host: 'gw.example.test', 'x-forwarded-host': 'other.example.test' },
    ];
    for (const v of variants) {
      const ws = await app!.injectWS('/twilio/stream', ok(SIG, v));
      ws.terminate();
    }
    // A wrong header is refused with the same variants.
    for (const v of variants) await expectRefused('/twilio/stream', ok(signTwilioWebhook('other', URL_, {}), v));
    expect(ctx.live.sessions).toHaveLength(0);
    const verdicts = logs.parsed().filter((l) => l.verdict === 'accepted:wss');
    expect(verdicts.length).toBe(variants.length);
    expect(verdicts.some((l) => l.hostMatchesConfigured === false)).toBe(true);
    expect(verdicts.some((l) => l.hostMatchesConfigured === true)).toBe(true);
  });

  it('accepts a header signed with the next token and logs the slot', async () => {
    const logs = capture();
    await gateway({ config: cfg({ TWILIO_AUTH_TOKEN_NEXT: 'tok-next-synthetic' }) }, { logs });
    const ws = await app!.injectWS('/twilio/stream', ok(signTwilioWebhook('tok-next-synthetic', URL_, {})));
    ws.terminate();
    expect(logs.parsed().some((l) => l.verdict === 'accepted:wss' && l.tokenSlot === 'next')).toBe(true);
  });

  it('logs a refusal with the diagnostic labels only', async () => {
    const logs = capture();
    await gateway({ config: cfg() }, { logs });
    await expectRefused('/twilio/stream', ok(signTwilioWebhook(TOKEN, 'https://gw.example.test/twilio/stream', {})));
    const line = logs.parsed().find((l) => l.verdict === 'rejected:mismatch');
    expect(line?.diagnostic).toEqual(['https']);
    expect(line?.reqId).toBeTruthy();
  });
});

describe('replay is not stopped by the signature, only by admission (T-R)', () => {
  it('lets a replayed signature through the gate, then admission refuses wrong token, attempt and callSid and writes nothing', async () => {
    const ctx = await gateway({ config: cfg() });
    const before = JSON.stringify(await ctx.store.getCall(IDS.residentId, IDS.callId));
    for (const start of [startMessage({ streamToken: 'wrong' }), startMessage({ attemptId: 'att-9' }), startMessage({}, 'CA_OTHER')]) {
      const ws = await app!.injectWS('/twilio/stream', ok());
      const done = closed(ws);
      ws.send(start);
      await done;
    }
    expect(ctx.live.sessions).toHaveLength(0);
    expect(JSON.stringify(await ctx.store.getCall(IDS.residentId, IDS.callId))).toBe(before);
  });

  it('refuses the identical original start on a new connection once the attempt was admitted', async () => {
    const ctx = await gateway({ config: cfg() });
    const first = await app!.injectWS('/twilio/stream', ok());
    first.send(startMessage());
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    const second = await app!.injectWS('/twilio/stream', ok());
    const done = closed(second);
    second.send(startMessage());
    await done;
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.streams).toBe(1);
    expect(ctx.live.sessions).toHaveLength(1);
    first.terminate();
  });

  it('binds the first callSid when none is stored, then refuses a different one for the next attempt', async () => {
    const ctx = await gateway({ config: cfg() }, { call: { call: { providerCallId: undefined } } });
    const first = await app!.injectWS('/twilio/stream', ok());
    first.send(startMessage({}, 'CA_FIRST_BIND'));
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    expect((await ctx.store.getCall(IDS.residentId, IDS.callId))!.providerCallId).toBe('CA_FIRST_BIND');
    await ctx.store.updateCall(IDS.residentId, IDS.callId, (c) => ({ ...c, connection: { ...c.connection!, currentId: 'att-2' } }));
    const other = await app!.injectWS('/twilio/stream', ok());
    const done = closed(other);
    other.send(startMessage({ attemptId: 'att-2' }, 'CA_OTHER'));
    await done;
    expect(ctx.live.sessions).toHaveLength(1);
    first.terminate();
  });

  it('admits a legacy call (no connection) only when the start names no attempt', async () => {
    const ctx = await gateway({ config: cfg() }, { call: { call: { connection: undefined } } });
    const named = await app!.injectWS('/twilio/stream', ok());
    const done = closed(named);
    named.send(startMessage({ attemptId: 'att-1' }));
    await done;
    expect(ctx.live.sessions).toHaveLength(0);
    const legacy = await app!.injectWS('/twilio/stream', ok());
    legacy.send(startMessage({ attemptId: '' }));
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    legacy.terminate();
  });
});

describe('report mode never changes an outcome (T-B)', () => {
  const REPORT = { STREAM_SIGNATURE_MODE: 'report' };

  it.each([
    ['no header', '/twilio/stream', {}, 'rejected:missing'],
    ['a wrong header', '/twilio/stream', { 'x-twilio-signature': signTwilioWebhook('other', URL_, {}) }, 'rejected:mismatch'],
    ['a malformed header', '/twilio/stream', { 'x-twilio-signature': 'SIG_SECRET' }, 'rejected:malformed'],
    ['a query', '/twilio/stream?x=1', { 'x-twilio-signature': SIG }, 'rejected:bad_target'],
  ])('lets %s through to normal admission and logs only the label', async (_n, path, headers, verdict) => {
    const logs = capture();
    const ctx = await gateway({ config: cfg(REPORT) }, { logs });
    const ws = await app!.injectWS(path, { headers } as never);
    ws.send(startMessage());
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    const line = logs.parsed().find((l) => l.verdict === verdict);
    expect(line).toMatchObject({ mode: 'report' });
    expect(line?.reqId).toBeTruthy();
    expect(logs.text()).not.toContain('SIG_SECRET');
    ws.terminate();
  });

  it('lets the upgrade through when the verifier throws', async () => {
    const logs = capture();
    const ctx = await gateway({ config: cfg(REPORT), verify: () => { throw new Error('boom'); } }, { logs });
    const ws = await app!.injectWS('/twilio/stream', ok());
    ws.send(startMessage());
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    expect(logs.parsed().some((l) => l.verdict === 'rejected:error' && l.mode === 'report')).toBe(true);
    ws.terminate();
  });
});

describe('off', () => {
  it('logs no verdict and one startup warning', async () => {
    const logs = capture();
    const ctx = await gateway({ config: readStreamSignatureConfig({}) }, { logs });
    const ws = await app!.injectWS('/twilio/stream');
    ws.send(startMessage());
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    ws.terminate();
    expect(logs.parsed().filter((l) => l.verdict !== undefined)).toHaveLength(0);
    expect(logs.parsed().filter((l) => l.msg === 'stream signature check is off')).toHaveLength(1);
  });

  it('is unchanged when no config is passed at all', async () => {
    const ctx = await gateway(undefined);
    const ws = await app!.injectWS('/twilio/stream');
    ws.send(startMessage());
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    ws.terminate();
  });
});

describe('logging (T-L)', () => {
  it('T-L1: a refused request target leaks nothing from the query, header, URL or host', async () => {
    const logs = capture();
    await gateway({ config: cfg() }, { logs });
    await expectRefused('/twilio/stream?token=SECRET_Q&callSid=CA_SECRET_Q', { headers: { 'x-twilio-signature': 'SIG_SECRET' } });
    // and with a header that is well formed but wrong
    await expectRefused('/twilio/stream?token=SECRET_Q&callSid=CA_SECRET_Q', ok(signTwilioWebhook('other', URL_, {})));
    const text = logs.text();
    expect(text).not.toBe('');
    for (const secret of ['SECRET_Q', 'CA_SECRET_Q', 'SIG_SECRET', URL_, 'gw.example.test', TOKEN]) expect(text).not.toContain(secret);
    const verdicts = logs.parsed().filter((l) => typeof l.verdict === 'string');
    expect(verdicts.length).toBeGreaterThan(0);
    expect(verdicts.every((l) => l.reqId)).toBe(true);
  });

  it('T-L2 (i): a refused start logs only a request id and the reason, none of the client-supplied fields', async () => {
    const logs = capture();
    const ctx = await gateway({ config: cfg() }, { logs });
    const ws = await app!.injectWS('/twilio/stream', ok());
    const done = closed(ws);
    ws.send(startMessage({ residentId: 'SECRET_RES', callId: 'SECRET_CALL', attemptId: 'SECRET_ATT', streamToken: 'SECRET_TOK' }, 'CA_SECRET_SID'));
    await done;
    await vi.waitFor(() => expect(logs.text()).toContain('rejected media stream'));
    for (const secret of ['SECRET_RES', 'SECRET_CALL', 'SECRET_ATT', 'SECRET_TOK', 'CA_SECRET_SID']) expect(logs.text()).not.toContain(secret);
    expect(logs.parsed().find((l) => l.msg === 'rejected media stream')?.reqId).toBeTruthy();
    expect(ctx.live.sessions).toHaveLength(0);
  });

  it('T-L2 (ii): after admission bound ids may appear, but never the stream token or call SID', async () => {
    const logs = capture();
    const ctx = await gateway(
      { config: cfg() },
      { logs, call: { call: { streamToken: 'SECRET_TOK_OK', providerCallId: 'CA_SECRET_SID' } } },
    );
    const ws = await app!.injectWS('/twilio/stream', ok());
    ws.send(startMessage({ streamToken: 'SECRET_TOK_OK' }, 'CA_SECRET_SID'));
    await vi.waitFor(() => expect(ctx.live.sessions).toHaveLength(1));
    ws.terminate();
    await vi.waitFor(() => expect(logs.text()).toContain('conversation ended'));
    for (const secret of ['SECRET_TOK_OK', 'CA_SECRET_SID', SIG, TOKEN, 'gw.example.test']) expect(logs.text()).not.toContain(secret);
    expect(logs.text()).toContain('media stream started');
  });
});

it('covers every label in the module under test', () => {
  expect(STREAM_FORM_LABELS).toHaveLength(8);
});
