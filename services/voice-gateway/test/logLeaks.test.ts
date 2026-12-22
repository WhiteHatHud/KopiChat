import type { FastifyInstance } from 'fastify';
import { Writable } from 'node:stream';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { createGatewayServer } from '../src/app.js';
import { readStreamSignatureConfig } from '../src/streamSignature.js';
import { setup, startMessage } from './fixtures.js';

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

  it.each(VARIANTS.filter((v) => !v.startsWith('/%ZZ')))('real socket upgrade %s', async (target) => {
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
