import websocket from '@fastify/websocket';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import { VoiceCallSession, type VoiceSessionDeps } from './session.js';
import { STREAM_PATH, verifyStreamHandshake, type StreamSignatureConfig, type StreamVerdict } from './streamSignature.js';

export interface VoiceGatewayDeps extends Omit<VoiceSessionDeps, 'log' | 'reqId'> {
  /** `true` logs to stdout; an object lets a test capture the lines. */
  logger?: boolean | { stream?: NodeJS.WritableStream; level?: string };
  /** Twilio handshake signature check (ADR 0009). Absent means no check, like mode `off`. */
  streamSignature?: {
    config: StreamSignatureConfig;
    /** Test seam: replaces the pure verifier, for example with one that throws. */
    verify?: typeof verifyStreamHandshake;
  };
  /** Close sockets that never send a valid `start` event. */
  startTimeoutMs?: number;
}

/**
 * Fastify's default request log carries the full URL and the Host header, and an attacker chooses both.
 * Only the fixed routes are named; any other target is logged as a label, never its path or query.
 */
const KNOWN_ROUTES = new Set([STREAM_PATH, '/health', '/healthz']);
function requestSerializer(req: FastifyRequest) {
  const path = (req.url ?? '').split('?')[0] ?? '';
  return {
    method: req.method,
    route: KNOWN_ROUTES.has(path) ? path : '<unmatched>',
    remoteAddress: req.ip,
  };
}

/**
 * The header lines as they arrived, so a repeated `X-Twilio-Signature` line is visible. A real HTTP
 * request always has `rawHeaders`; a test double (`injectWS`) may not, and then the parsed headers
 * stand in, which still show an array or a comma-joined value (both are refused by the verifier).
 */
function rawHeadersOf(raw: FastifyRequest['raw']): string[] {
  if (Array.isArray(raw.rawHeaders)) return raw.rawHeaders;
  const out: string[] = [];
  for (const [name, value] of Object.entries(raw.headers ?? {})) {
    for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) out.push(name, v);
  }
  return out;
}

function loggerOptions(logger: VoiceGatewayDeps['logger']) {
  if (!logger) return false;
  const base = typeof logger === 'object' ? logger : {};
  return { ...base, serializers: { req: requestSerializer } };
}

export function createGatewayServer(deps: VoiceGatewayDeps): FastifyInstance {
  const app = Fastify({
    logger: loggerOptions(deps.logger),
  });
  // Fastify's default 404 and error logs embed the raw URL and the error message, which can echo it.
  app.setNotFoundHandler((req, reply) => {
    req.log.info({ reqId: req.id, method: req.method }, 'route not found');
    return reply.code(404).send({ error: 'Not Found' });
  });
  app.setErrorHandler((err: FastifyError, req, reply) => {
    const statusCode = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    req.log[statusCode >= 500 ? 'error' : 'info']({ reqId: req.id, method: req.method, statusCode, code: err.code }, 'request failed');
    reply.statusCode = statusCode;
    return reply.send({ error: statusCode >= 500 ? 'Internal Server Error' : 'Request failed' });
  });
  void app.register(websocket, { options: { maxPayload: 256 * 1024 } });

  app.get('/healthz', async () => ({ ok: true }));
  // Cloud Run's frontend reserves some paths ending in "z", so probes use /health.
  app.get('/health', async () => ({ ok: true }));

  const signature = deps.streamSignature;
  if (signature?.config.mode === 'off') {
    app.addHook('onReady', async () => {
      app.log.warn('stream signature check is off');
    });
  }

  void app.register(async (scope) => {
    if (signature && signature.config.mode !== 'off') {
      const { config } = signature;
      const verify = signature.verify ?? verifyStreamHandshake;
      const configuredHost = config.url ? new URL(config.url).host.toLowerCase() : '';
      // Scoped to the stream route, so /health is untouched. In enforce a refusal replies 403 here,
      // before the upgrade: no session, store read, Gemini session or media handling exists yet.
      // In report mode nothing the verdict says changes the outcome, even when the verifier throws.
      scope.addHook('onRequest', async (req, reply) => {
        let verdict: StreamVerdict;
        try {
          verdict = verify(config, { target: req.raw.url ?? '', rawHeaders: rawHeadersOf(req.raw) });
        } catch {
          verdict = { ok: false, reason: 'error', diagnostic: [] };
        }
        // Labels and booleans only: never the signature, token, URL, host or query.
        const fields = {
          reqId: req.id,
          mode: config.mode,
          verdict: verdict.ok ? `accepted:${verdict.label}` : `rejected:${verdict.reason}`,
          ...(verdict.tokenSlot ? { tokenSlot: verdict.tokenSlot } : {}),
          ...(verdict.diagnostic.length ? { diagnostic: verdict.diagnostic } : {}),
          hostMatchesConfigured: (req.headers.host ?? '').toLowerCase() === configuredHost,
        };
        if (verdict.ok) req.log.info(fields, 'stream signature verdict');
        else req.log.warn(fields, 'stream signature verdict');
        if (!verdict.ok && config.mode === 'enforce') return reply.code(403).send();
      });
    }

    scope.get(STREAM_PATH, { websocket: true }, (socket, req) => {
      const session = new VoiceCallSession(
        { ...deps, log: req.log, reqId: req.id },
        {
          send: (data) => {
            if (socket.readyState === socket.OPEN) socket.send(data);
          },
          close: () => socket.close(),
        },
      );
      const timeout = setTimeout(() => {
        if (session.currentState === 'waiting') void session.finish('gateway_error');
      }, deps.startTimeoutMs ?? 10_000);
      socket.on('message', (data) => {
        // After admission the ids are bound to a real call, so the message is kept for diagnosis.
        session.onMessage(data.toString()).catch((err: Error) => req.log.error({ reqId: req.id, err: err.message }, 'stream message failed'));
      });
      socket.on('close', () => {
        clearTimeout(timeout);
        session.onSocketClosed().catch((err: Error) => req.log.error({ err: err.message }, 'stream close failed'));
      });
    });
  });

  return app;
}
