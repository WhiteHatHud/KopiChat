import { ANALYZE_CALL_PATH, type TaskCallerVerifier } from '@kopichat/cloud';
import Fastify, { type FastifyInstance } from 'fastify';
import { purgeExpiredCallMedia, type MediaPurger } from './retention.js';
import { parseReviewTaskPayload, processCallReview, sweepPendingReviews, type WorkerDeps } from './worker.js';

export interface AnalyzerAppDeps extends WorkerDeps {
  verifier: TaskCallerVerifier;
  logger?: boolean;
  mediaDeletion?: MediaPurger;
}

function retryCount(header: string | string[] | undefined): number {
  const n = Number(Array.isArray(header) ? header[0] : header);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export function createAnalyzerApp(deps: AnalyzerAppDeps): FastifyInstance {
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

  app.post(ANALYZE_CALL_PATH, async (req, reply) => {
    const ref = parseReviewTaskPayload(req.body);
    // A malformed task will never succeed; acknowledge it so Cloud Tasks stops retrying.
    if (!ref) {
      req.log.error('invalid analyze task');
      return reply.status(200).send({ outcome: 'rejected' });
    }
    const result = await processCallReview(deps, ref, retryCount(req.headers['x-cloudtasks-taskretrycount']));
    // Transcripts are personal data; logs carry ids and outcomes only.
    const log = { ...ref, outcome: result.outcome, ...(result.outcome === 'analyzed' ? { rules: result.rules, model: result.model } : {}) };
    if (result.outcome === 'retry') req.log.warn({ ...log, reason: result.reason.slice(0, 200) }, 'analysis deferred');
    // The API shows staff only the category; the provider's own words are kept here for whoever fixes it.
    else if (result.outcome === 'analyzed' && result.incomplete.length) {
      req.log.warn({ ...log, incomplete: result.incomplete, errors: result.errors?.map((e) => e.slice(0, 200)) }, 'analysis incomplete');
    } else req.log.info(log, 'analysis');
    // The raw errors were logged above; the reply goes to Cloud Tasks, which has no use for them.
    const body = result.outcome === 'analyzed' ? { ...result, errors: undefined } : result;
    return reply.status(result.outcome === 'retry' || result.outcome === 'busy' ? 503 : 200).send(body);
  });

  app.post('/tasks/sweep', async (req, reply) => {
    const [result, media] = await Promise.all([
      sweepPendingReviews(deps),
      deps.mediaDeletion ? purgeExpiredCallMedia(deps.store, deps.mediaDeletion, deps.now()) : undefined,
    ]);
    if (result.errors.length) req.log.error(result, 'sweep could not queue some calls');
    else if (result.queued) req.log.warn(result, 'sweep queued calls for analysis');
    if (media?.errors.length) req.log.error(media, 'recording and transcript cleanup will retry');
    else if (media?.purged) req.log.info({ purged: media.purged }, 'expired call media purged');
    // A failed purge is retried an hour later on its own; failing the sweep for it would report the
    // analysis sweep as down every ten minutes until then.
    return reply.status(result.errors.length ? 500 : 200).send({ ...result, ...(media ? { media } : {}) });
  });

  return app;
}
