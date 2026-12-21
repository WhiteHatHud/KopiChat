import { DELIVERY_STATUS_PATH, type TaskCallerVerifier } from "@kopichat/cloud";
import { redactPhoneNumber } from "@kopichat/core";
import { applyDeliveryStatusUpdate, NotFoundError } from "@kopichat/store";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import {
  EMERGENCY_TRANSFER_PATH,
  handleEmergencyKeypress,
  handlePostStreamTwiml,
  initiateEmergencyBridge,
  LEG_STATUS_PATH,
  recordLegStatus,
  renderEmergencyHoldTwiml,
  type CallIds,
} from "./bridge.js";
import {
  enqueueDueCheckIns,
  executeOutboundCall,
  PLACE_CALL_PATH,
  processCallStatusWebhook,
  validateDialTaskPayload,
  type CallDeps,
} from "./calls.js";
import { extractOutboxId, parseTwilioDeliveryReport } from "./delivery.js";
import { verifyTwilioWebhook } from "./twilio.js";

export interface TelephonyAppDeps extends CallDeps {
  verifier: TaskCallerVerifier;
  twilioAuthToken: string;
  logger?: FastifyServerOptions["logger"];
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Logs are read by more people than the phone numbers belong to, and Twilio's errors quote the number. */
function redactNumbersInLog<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value).replace(/\+[1-9]\d{7,14}/g, (n) =>
      redactPhoneNumber(n),
    ),
  ) as T;
}

function parseIds(v: unknown): CallIds | null {
  const o = v as Partial<CallIds> | null;
  return o &&
    typeof o.residentId === "string" &&
    ID.test(o.residentId) &&
    typeof o.callId === "string" &&
    ID.test(o.callId)
    ? { residentId: o.residentId, callId: o.callId }
    : null;
}

export function createTelephonyServer(deps: TelephonyAppDeps): FastifyInstance {
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 64 * 1024 });

  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    },
  );

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof NotFoundError)
      return reply.status(404).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500)
      return reply.status(status).send({ error: (err as Error).message });
    req.log.error(err);
    return reply.status(500).send({ error: "Internal error" });
  });

  const requireTaskCaller = async (authorization: string | undefined) => {
    try {
      await deps.verifier.verify(authorization);
      return true;
    } catch {
      return false;
    }
  };

  /** Rejects requests that are not signed by Twilio for exactly this URL and body. */
  const twilioParams = (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Record<string, string> | null => {
    const params = (req.body ?? {}) as Record<string, string>;
    const signature = req.headers["x-twilio-signature"];
    const url = `${deps.config.publicBaseUrl}${req.url}`;
    if (
      !verifyTwilioWebhook(
        deps.twilioAuthToken,
        url,
        params,
        typeof signature === "string" ? signature : undefined,
      )
    ) {
      void reply.status(403).send({ error: "Invalid signature" });
      return null;
    }
    return params;
  };

  const twiml = (reply: FastifyReply, xml: string) =>
    reply.type("text/xml").send(xml);

  app.get("/healthz", async () => ({ ok: true }));
  // Cloud Run's frontend reserves some paths ending in "z", so probes use /health.
  app.get("/health", async () => ({ ok: true }));

  app.post("/tasks/dispatch", async (req, reply) => {
    if (!(await requireTaskCaller(req.headers.authorization)))
      return reply.status(403).send({ error: "Forbidden" });
    const result = await enqueueDueCheckIns(deps);
    if (result.errors.length)
      req.log.error({ errors: result.errors }, "dispatch had errors");
    return reply.status(result.errors.length ? 500 : 200).send(result);
  });

  app.post(PLACE_CALL_PATH, async (req, reply) => {
    if (!(await requireTaskCaller(req.headers.authorization)))
      return reply.status(403).send({ error: "Forbidden" });
    const input = validateDialTaskPayload(req.body, deps.config.maxAttempts);
    // A malformed task will never succeed; acknowledge it so Cloud Tasks stops retrying.
    if (!input) {
      req.log.error({ body: req.body }, "invalid place-call task");
      return reply.status(200).send({ outcome: "rejected" });
    }
    const retryCount =
      Number(req.headers["x-cloudtasks-taskretrycount"] ?? 0) || 0;
    const result = await executeOutboundCall(deps, input, retryCount);
    if (result.outcome === "failed")
      req.log.error(
        redactNumbersInLog({ input, result }),
        "call attempt failed",
      );
    return reply
      .status(result.outcome === "retry_later" ? 503 : 200)
      .send(result);
  });

  app.post(EMERGENCY_TRANSFER_PATH, async (req, reply) => {
    if (!(await requireTaskCaller(req.headers.authorization)))
      return reply.status(403).send({ error: "Forbidden" });
    const ids = parseIds(req.body);
    if (!ids) {
      req.log.error({ body: req.body }, "invalid emergency-transfer task");
      return reply.status(200).send({ outcome: "rejected" });
    }
    const result = await initiateEmergencyBridge(deps, ids);
    req.log.warn(redactNumbersInLog({ ...ids, result }), "emergency transfer");
    return reply
      .status(result.outcome === "retry_later" ? 503 : 200)
      .send(result);
  });

  app.post("/twilio/status", async (req, reply) => {
    const params = twilioParams(req, reply);
    if (!params) return reply;
    const ids = parseIds(req.query);
    if (!ids)
      return reply
        .status(400)
        .send({ error: "residentId and callId are required" });
    const result = await processCallStatusWebhook(deps, ids, params);
    req.log.info(
      { ...ids, twilioStatus: params.CallStatus, ...result },
      "call status",
    );
    return reply.status(204).send();
  });

  /** Progress of the alert calls to family and staff in an emergency. Record-only. */
  app.post(LEG_STATUS_PATH, async (req, reply) => {
    const params = twilioParams(req, reply);
    if (!params) return reply;
    const ids = parseIds(req.query);
    if (!ids)
      return reply
        .status(400)
        .send({ error: "residentId and callId are required" });
    const { leg, attempt } = req.query as { leg?: string; attempt?: string };
    const result = await recordLegStatus(deps, ids, leg, attempt, params);
    // No phone numbers here: Twilio's callback carries them, and these lines are read widely.
    req.log.info(
      {
        ...ids,
        leg,
        twilioStatus: params.CallStatus,
        errorCode: params.ErrorCode,
        result,
      },
      "emergency leg status",
    );
    return reply.status(204).send();
  });

  /** Delivery reports for notifier SMS and voice alerts (the notifier itself is private). */
  app.post(DELIVERY_STATUS_PATH, async (req, reply) => {
    const params = twilioParams(req, reply);
    if (!params) return reply;
    const outboxId = extractOutboxId(req.query);
    const report = parseTwilioDeliveryReport(params);
    if (!outboxId || !report)
      return reply.status(400).send({ error: "Unrecognised delivery report" });
    const result = await applyDeliveryStatusUpdate(
      deps.store,
      outboxId,
      report.providerId,
      {
        status: report.status,
        ...(report.errorCode ? { errorCode: report.errorCode } : {}),
        at: deps.now().toISOString(),
      },
    );
    // Phone numbers and message bodies are in the callback too; only these fields are logged.
    const log = {
      outboxId,
      deliveryStatus: report.status,
      errorCode: report.errorCode,
      result,
    };
    if (
      report.errorCode ||
      report.status === "undelivered" ||
      report.status === "failed"
    )
      req.log.warn(log, "notification not delivered");
    else req.log.info(log, "delivery status");
    return reply.status(204).send();
  });

  app.post("/twilio/after-stream", async (req, reply) => {
    if (!twilioParams(req, reply)) return reply;
    const ids = parseIds(req.query);
    if (!ids) return twiml(reply, "<Response><Hangup/></Response>");
    const attempt = (req.query as { attempt?: string }).attempt;
    const deferred = Number((req.query as { deferred?: string }).deferred);
    return twiml(
      reply,
      await handlePostStreamTwiml(
        {
          ...deps,
          onDiagnostic: (d) => {
            req.log.warn(
              { ...ids, ...d },
              d.reason === 'queue_error'
                ? 'after-stream could not queue the retry'
                : d.step === 'retry_prepare' && d.reason !== 'timeout'
                  ? 'after-stream could not read the resident for the retry'
                  : d.reason === 'timeout'
                    ? 'after-stream did not finish in time'
                    : 'after-stream could not read or write the call',
            );
            deps.onDiagnostic?.(d);
          },
        },
        ids,
        attempt && /^[\w.-]{1,128}$/.test(attempt) ? attempt : undefined,
        deferred === 1 || deferred === 2 ? deferred : 0,
      ),
    );
  });

  app.post("/twilio/alert-response", async (req, reply) => {
    const params = twilioParams(req, reply);
    if (!params) return reply;
    const ids = parseIds(req.query);
    if (!ids) return twiml(reply, "<Response><Hangup/></Response>");
    req.log.warn({ ...ids, digits: params.Digits }, "emergency alert answered");
    return twiml(
      reply,
      await handleEmergencyKeypress(deps, ids, params.Digits, params.CallSid),
    );
  });

  app.post("/twilio/hold", async (req, reply) => {
    if (!twilioParams(req, reply)) return reply;
    return twiml(
      reply,
      await renderEmergencyHoldTwiml(deps, parseIds(req.query) ?? undefined),
    );
  });

  return app;
}
