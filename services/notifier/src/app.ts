import { SEND_NOTIFICATION_PATH, type TaskCallerVerifier } from '@kopichat/cloud';
import Fastify, { type FastifyInstance } from 'fastify';
import { dispatchOutboxEntry, extractOutboxTaskId, requeueStaleOutboxEntries, type WorkerDeps } from './worker.js';
import { applyAuthFailedOutboxRecovery, reviewAuthFailedOutboxRecovery } from './recovery.js';

export interface NotifierAppDeps extends WorkerDeps {
  verifier: TaskCallerVerifier;
  logger?: boolean;
}

export function createNotifierServer(deps: NotifierAppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 16 * 1024 });

  app.setErrorHandler((err, req, reply) => {
    req.log.error(err);
    return reply.status(500).send({ error: 'Internal error' });
  });

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/tasks/')) return;
    try {
      await deps.verifier.verify(req.headers.authorization);
    } catch {
      return reply.status(403).send({ error: 'Forbidden' });
    }
  });

  app.get('/healthz', async () => ({ ok: true }));
  // Cloud Run's frontend reserves some paths ending in "z", so probes use /health.
  app.get('/health', async () => ({ ok: true }));

  app.post(SEND_NOTIFICATION_PATH, async (req, reply) => {
    const id = extractOutboxTaskId(req.body);
    // A malformed task will never succeed; acknowledge it so Cloud Tasks stops retrying.
    if (!id) {
      req.log.error({ body: req.body }, 'invalid send task');
      return reply.status(200).send({ outcome: 'rejected' });
    }
    const result = await dispatchOutboxEntry(deps, id);
    // Addresses are personal data; logs carry the entry id only.
    const log = { outboxId: id, ...result };
    if (result.outcome === 'failed' && result.error.code === 'provider_auth') {
      req.log.error({ outboxId: id, channel: (await deps.store.getOutbox(id))?.channel, code: 'provider_auth' }, 'notification provider authentication failed; check service configuration');
    } else if (result.outcome === 'failed') req.log.error(log, 'notification failed permanently');
    else if (result.outcome === 'retry' || result.outcome === 'skipped') req.log.warn(log, 'notification not sent');
    else req.log.info(log, 'notification');
    return reply.status(result.outcome === 'retry' || result.outcome === 'busy' ? 503 : 200).send(result);
  });

  app.post('/tasks/sweep', async (req, reply) => {
    const result = await requeueStaleOutboxEntries(deps);
    if (result.errors.length) req.log.error(result, 'sweep could not queue some notifications');
    else if (result.queued) req.log.warn(result, 'sweep re-queued notifications');
    return reply.status(result.errors.length ? 500 : 200).send(result);
  });

  app.get('/tasks/auth-recovery/review', async () => reviewAuthFailedOutboxRecovery(deps, deps.config.authRecoveryMaxAgeMin));
  app.post('/tasks/auth-recovery/apply', async (req, reply) => {
    const body = req.body as { confirmedIds?: unknown; emergencyConfirmedIds?: unknown; staleOverrideIds?: unknown } | undefined;
    const isStrings = (x: unknown) => Array.isArray(x) && x.every((v) => typeof v === 'string');
    if (!isStrings(body?.confirmedIds) || body!.confirmedIds!.length > 200 || (body.emergencyConfirmedIds !== undefined && !isStrings(body.emergencyConfirmedIds)) || (body.staleOverrideIds !== undefined && !isStrings(body.staleOverrideIds))) return reply.status(400).send({ error: 'recovery ids must be string arrays of at most 200 ids' });
    const result = await applyAuthFailedOutboxRecovery(deps, body!.confirmedIds as string[], {
      maxAgeMinutes: deps.config.authRecoveryMaxAgeMin,
      emergencyConfirmedIds: body.emergencyConfirmedIds as string[] | undefined, staleOverrideIds: body.staleOverrideIds as string[] | undefined,
    });
    for (const id of result.enqueueFailed) req.log.error({ outboxId: id }, 'auth recovery task enqueue failed; stale sweep will retry');
    return result;
  });

  return app;
}
