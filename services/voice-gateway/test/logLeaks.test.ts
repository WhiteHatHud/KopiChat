import type { FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createGatewayServer } from '../src/app.js';
import { gatewayLogger } from '../src/logging.js';
import { readStreamSignatureConfig } from '../src/streamSignature.js';
import { mediaMessage, setup, startMessage } from './fixtures.js';

const SECRET = 'SYNTH_SECRET_9f3a';
const URL_ = 'wss://gw.example.test/twilio/stream';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(...chunk.toString().split('\n').filter(Boolean));
      cb();
    },
  });
  return { lines, stream, text: () => lines.join('\n') };
}

type Mode = 'none' | 'enforce';
async function gateway(logs: ReturnType<typeof capture>, mode: Mode, storeOverride?: object) {
  const ctx = await setup();
  app = createGatewayServer({
    ...ctx.deps,
    ...(storeOverride ? { store: storeOverride as never } : {}),
    logger: { stream: logs.stream, level: 'info' },
    ...(mode === 'enforce'
      ? { streamSignature: { config: readStreamSignatureConfig({ STREAM_SIGNATURE_MODE: 'enforce', TWILIO_AUTH_TOKEN: 't', PUBLIC_STREAM_URL: URL_, STREAM_SIGNATURE_FORMS: 'wss' }) } }
      : {}),
  });
  await app.ready();
  return ctx;
}

const VARIANTS = [
  `/twilio/stream/?x=${SECRET}`,
  `//twilio/stream?x=${SECRET}`,
  `/TWILIO/stream?x=${SECRET}`,
  `/twilio/stream%2F?x=${SECRET}`,
  `/unrelated/path?x=${SECRET}`,
  `/twilio/stream/extra?x=${SECRET}`,
  `/%ZZ?x=${SECRET}`,
  `/twilio/stream?x=${SECRET}%ZZ`,
  `/health?x=${SECRET}`,
  `/healthz?x=${SECRET}`,
];

describe.each<Mode>(['none', 'enforce'])('rejected targets leak no query string (signature %s)', (mode) => {
  it.each(VARIANTS)('HTTP %s', async (target) => {
    const logs = capture();
    await gateway(logs, mode);
    await app!.inject({ method: 'GET', url: target }).catch(() => undefined);
    await app!.inject({ method: 'POST', url: target, payload: 'x' }).catch(() => undefined);
    expect(logs.text()).not.toContain(SECRET);
  });

  it.each(VARIANTS)('upgrade %s', async (target) => {
    const logs = capture();
    await gateway(logs, mode);
    await app!.injectWS(target).then((ws) => ws.terminate(), () => undefined);
    expect(logs.text()).not.toContain(SECRET);
  });

  it.each(VARIANTS)('real socket upgrade %s', async (target) => {
    const logs = capture();
    await gateway(logs, mode);
    await app!.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app!.server.address() as { port: number };
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${target}`);
      setTimeout(resolve, 500);
      ws.on('error', () => resolve());
      ws.on('close', () => resolve());
      ws.on('open', () => { ws.terminate(); resolve(); });
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(logs.text()).not.toContain(SECRET);
  });

  it('an unmatched request is logged with fixed fields and a request id', async () => {
    const logs = capture();
    await gateway(logs, mode);
    const res = await app!.inject({ method: 'GET', url: `/nope?x=${SECRET}` });
    expect(res.statusCode).toBe(404);
    const line = logs.lines.map((l) => JSON.parse(l) as Record<string, any>).find((l) => l.msg === 'route not found');
    expect(line?.reqId).toBeTruthy();
    expect(line?.method).toBe('GET');
  });
});

describe('pre-admission store errors (fail closed, nothing client-supplied logged)', () => {
  it('logs only a request id and a fixed label when the store throws on start', async () => {
    const logs = capture();
    const ctx = await setup();
    const store = new Proxy(ctx.store, {
      get(target, prop) {
        if (prop === 'getCall' || prop === 'getResident') {
          return async (...ids: string[]) => {
            throw new Error(`Invalid document path: residents/${ids.join('/calls/')} ${SECRET}`);
          };
        }
        return Reflect.get(target, prop, target);
      },
    });
    app = createGatewayServer({ ...ctx.deps, store, logger: { stream: logs.stream, level: 'info' } });
    await app.ready();
    const ws = await app.injectWS('/twilio/stream');
    const closed = new Promise<void>((r) => ws.once('close', () => r()));
    ws.send(startMessage({ residentId: `RES_${SECRET}`, callId: `CALL_${SECRET}`, streamToken: `TOK_${SECRET}` }, `CA_${SECRET}`));
    await closed;
    await new Promise((r) => setTimeout(r, 30));
    expect(logs.text()).not.toContain(SECRET);
    expect(ctx.live.sessions).toHaveLength(0);
    const errLine = logs.lines.map((l) => JSON.parse(l) as Record<string, any>).find((l) => l.msg === 'stream message failed');
    expect(errLine).toBeUndefined();
    const refused = logs.lines.map((l) => JSON.parse(l) as Record<string, any>).find((l) => l.msg === 'rejected media stream');
    expect(refused).toMatchObject({ reason: 'start_error' });
    expect(refused?.reqId).toBeTruthy();
  });
});

describe('transport-level errors and post-admission failures', () => {
  it('a malformed request carrying a secret is not logged at trace level', async () => {
    const logs = capture();
    const ctx = await setup();
    app = createGatewayServer({ ...ctx.deps, logger: { stream: logs.stream, level: 'trace' } });
    await app.ready();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const net = await import('node:net');
    await new Promise<void>((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`GET /x?x=${SECRET} HTTP/1.1\r\nHost: a\r\nBad Header ${SECRET}\r\n\r\n`);
      });
      sock.on('data', () => undefined);
      sock.on('error', () => resolve());
      sock.on('close', () => resolve());
      setTimeout(resolve, 1000);
    });
    await new Promise((r) => setTimeout(r, 50));
    // Fastify's default handler logs the error object, whose rawPacket is the request bytes (as numbers).
    const secretBytes = [...Buffer.from(SECRET)].join(',');
    expect(logs.text()).not.toContain(SECRET);
    expect(logs.text()).not.toContain(secretBytes);
    expect(logs.text()).not.toContain('rawPacket');
    const line = logs.lines.map((l) => JSON.parse(l) as Record<string, any>).find((l) => l.msg === 'client error');
    expect(line).toMatchObject({ code: 'HPE_INVALID_HEADER_TOKEN' });
  });

  it.each(['/health', '/healthz', '/nope'])('an upgrade to %s is refused before any route handler runs', async (path) => {
    const logs = capture();
    const ctx = await setup();
    app = createGatewayServer({ ...ctx.deps, logger: { stream: logs.stream, level: 'info' } });
    await app.ready();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const outcome = await new Promise<string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}?x=${SECRET}`);
      setTimeout(() => { ws.terminate(); resolve('timeout'); }, 1500);
      ws.on('unexpected-response', (_req, res) => { res.destroy(); resolve(`http-${res.statusCode}`); });
      ws.on('open', () => { ws.terminate(); resolve('open'); });
      ws.on('error', () => resolve('refused'));
    });
    // Never the route's own 200: the upgrade is answered with a bare 404 (or the socket just closes).
    expect(['http-404', 'refused']).toContain(outcome);
    expect(logs.text()).not.toContain(SECRET);
    const refused = logs.lines.map((l) => JSON.parse(l) as Record<string, any>).find((l) => l.msg === 'rejected upgrade');
    expect(refused?.reqId ?? refused?.reason).toBeTruthy();
  });

  it('an upgrade to a malformed URL is closed promptly (not left to the start timeout)', async () => {
    const logs = capture();
    const ctx = await setup();
    app = createGatewayServer({ ...ctx.deps, logger: { stream: logs.stream, level: 'info' }, startTimeoutMs: 60_000 });
    await app.ready();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const started = Date.now();
    const closed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/%ZZ?x=${SECRET}`);
      const t = setTimeout(() => { ws.terminate(); resolve(false); }, 2000);
      ws.on('error', () => undefined);
      ws.on('close', () => { clearTimeout(t); resolve(true); });
    });
    expect(closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(logs.text()).not.toContain(SECRET);
  });

  it('a failure after admission logs a fixed label and ids, never the exception text', async () => {
    const logs = capture();
    const ctx = await gateway(logs, 'none');
    const ws = await app!.injectWS('/twilio/stream');
    ws.send(startMessage());
    await new Promise((r) => setTimeout(r, 100));
    expect(ctx.live.sessions).toHaveLength(1);
    ctx.live.sessions[0]!.sendAudio = () => { throw new Error(`boom ${SECRET}`); };
    for (let i = 0; i < 40; i++) ws.send(mediaMessage());
    await new Promise((r) => setTimeout(r, 100));
    ws.terminate();
    await new Promise((r) => setTimeout(r, 30));
    expect(logs.text()).not.toContain(SECRET);
    const line = logs.lines.map((l) => JSON.parse(l) as Record<string, any>).find((l) => l.msg === 'stream message failed');
    expect(line?.reqId).toBeTruthy();
  });
});

// Phase 3F, plan 4.1 and Q10: the request log of the stream route is the method and the route name, and
// nothing else. The gateway is built the way server.ts builds it: `logger: gatewayLogger(...)`.
describe('stream route request log (method and route name only)', () => {
  const HOSTILE = { host: `${SECRET}.attacker.example`, 'x-twilio-signature': SECRET, cookie: SECRET, 'x-forwarded-for': '203.0.113.9' };

  async function built(logs: ReturnType<typeof capture>, enforce = false) {
    const ctx = await setup();
    app = createGatewayServer({
      ...ctx.deps,
      logger: gatewayLogger(logs.stream),
      ...(enforce
        ? { streamSignature: { config: readStreamSignatureConfig({ STREAM_SIGNATURE_MODE: 'enforce', TWILIO_AUTH_TOKEN: 't', PUBLIC_STREAM_URL: URL_, STREAM_SIGNATURE_FORMS: 'wss' }) } }
        : {}),
    });
    await app.ready();
  }
  const reqLogs = (logs: ReturnType<typeof capture>) =>
    logs.lines.map((l) => JSON.parse(l) as { req?: Record<string, unknown> }).filter((o) => o.req !== undefined);

  it.each([false, true])('an upgrade to the stream route logs exactly {method, route} (signature enforce: %s)', async (enforce) => {
    const logs = capture();
    await built(logs, enforce);
    await app!.injectWS('/twilio/stream', { headers: HOSTILE }).then((ws) => ws.terminate(), () => undefined);
    const reqs = reqLogs(logs);
    expect(reqs.length).toBeGreaterThan(0);
    for (const o of reqs) expect(o.req).toEqual({ method: 'GET', route: '/twilio/stream' });
    expect(logs.text()).not.toMatch(new RegExp(`${SECRET}|attacker\\.example|203\\.0\\.113\\.9`));
  });

  it('a plain request to the stream route, with a query and hostile headers, logs exactly {method, route}', async () => {
    const logs = capture();
    await built(logs);
    await app!.inject({ method: 'GET', url: `/twilio/stream?x=${SECRET}`, headers: HOSTILE });
    for (const o of reqLogs(logs)) expect(o.req).toEqual({ method: 'GET', route: '/twilio/stream' });
    expect(logs.text()).not.toMatch(new RegExp(`${SECRET}|attacker\\.example|203\\.0\\.113\\.9`));
  });

  it('a real loopback upgrade refused by the signature check logs exactly {method, route}', async () => {
    const logs = capture();
    await built(logs, true);
    await app!.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app!.server.address() as { port: number };
    await new Promise<void>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/twilio/stream?x=${SECRET}`, { headers: { 'x-twilio-signature': SECRET } });
      setTimeout(resolve, 500);
      ws.on('error', () => resolve());
      ws.on('close', () => resolve());
      ws.on('unexpected-response', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 50));
    const reqs = reqLogs(logs);
    expect(reqs.length).toBeGreaterThan(0);
    for (const o of reqs) expect(o.req).toEqual({ method: 'GET', route: '/twilio/stream' });
    expect(logs.text()).not.toContain(SECRET);
  });

  it('an unmatched route is named as unmatched, never by its path', async () => {
    const logs = capture();
    await built(logs);
    await app!.inject({ method: 'GET', url: `/anything/${SECRET}`, headers: HOSTILE });
    for (const o of reqLogs(logs)) expect(o.req).toMatchObject({ method: 'GET', route: '<unmatched>' });
    expect(logs.text()).not.toContain(SECRET);
  });

  it('server.ts builds its logger through gatewayLogger, so this test covers the construction path it uses', () => {
    const source = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
    expect(source).toMatch(/logger: gatewayLogger\(\)/);
    expect(source).not.toMatch(/logger: true/);
  });
});
