# 0009. Twilio Media Streams WebSocket signature verification

- Status: Proposed (draft, 2026-12-22). Not accepted until the owner approves the plan and the observed URL form is recorded here after one approved real call.
- Date: 2026-12-22
- Related: ADR 0002, ADR 0005, ADR 0006 section 3 (which this would supersede in part), ADR 0008, [the implementation plan](../verification/twilio-ws-signature-plan.md), [the provider verification plan](../verification/provider-verification-plan.md) Phase E, `services/voice-gateway/src/app.ts`, `services/voice-gateway/src/session.ts`, `services/telephony/src/twilio.ts`, `infra/deploy-voice-gateway.sh`

## Context

The voice gateway's `/twilio/stream` accepts any WebSocket upgrade. Admission is decided only after the `start` message, by the stream token, call id, attempt id, call status, stream cap and consent checks (ADR 0006 section 2, ADR 0008 section 4). The service is public, because Twilio cannot send Google credentials and Cloud Run IAM therefore cannot be used.

ADR 0006 section 3 assessed a signature check and did not implement it, because the Twilio docs did not say which URL is signed and a wrong guess would reject every real stream. Research for the plan (2026-12-22, official Twilio pages) found:

- Twilio documents that Media Streams handshakes carry `X-Twilio-Signature` and that the application must validate it. **Verified (documented), not observed.**
- The signed URL form (`wss` or `https`, port, trailing slash) is **not documented**. The only hint is to try a trailing `/` for voice WSS handshakes. **Assumed, to observe.**
- `<Stream url>` takes no query string, and custom parameters arrive only in `start`. So the signature can cover only the URL, and is the same for every call until the Auth Token changes. **Verified** (parameters), **assumed** (signed string is URL only).
- The `twilio` Node helper's `validateRequest` compares each candidate in constant time but short-circuits across candidates. In its first pass it tries the URL with the port removed and with a port added: `addPort` keeps a port that is already present, adds `:443` only for `https://` and `:80` for anything else, so a portless `wss` URL is tried as itself and with `:80`. It never swaps scheme or slash, so it does not cover the forms needed. **Verified** against `twilio-node` `main`.
- The primary Auth Token signs until a secondary is promoted. **Verified.**

An unsigned upgrade on a public endpoint is not free either: it can hold a WebSocket slot and reach the Firestore reads in `onStart` before admission. And rejecting an upgrade is not free. A rejected upgrade never reaches the gateway session, so the voice breaker does not see it, while telephony has already counted the attempt (ADR 0008). **If** Twilio continues to `/twilio/after-stream` after a refused upgrade (its docs do not say; assumed by ADR 0008), a wrong enforcement setting would use all `MAX_STREAMS` attempts, play the apology and trigger the daily retry; if it does not, the call simply ends. Either way no emergency is detected while upgrades are rejected, and whether an emergency already raised on the call still bridges depends on that same undocumented behaviour.

## Decision

Proposed, subject to owner approval:

1. **Three modes**, `STREAM_SIGNATURE_MODE` = `off` \| `report` \| `enforce`. **`report` and `off` are for local runs and tests only.** On Cloud Run only `enforce` starts, so no deployed revision ever accepts an unsigned upgrade. The deploy scripts require an explicit mode, because `--set-env-vars` replaces the whole environment.
2. **Configured URL only.** The signed string is built from `PUBLIC_STREAM_URL` (path exactly `/twilio/stream`), the same value as telephony's `VOICE_STREAM_URL`, never from `Host` or `X-Forwarded-*`. Eight candidate forms ({`wss`,`https`} × {slash, none} × {`:443`, none}) are known; `STREAM_SIGNATURE_FORMS` (`+`-separated, because gcloud splits on commas) names the owner-approved subset that is accepted. Each form is tried with the Auth Token (`TWILIO_AUTH_TOKEN`) and, during a rotation, `TWILIO_AUTH_TOKEN_NEXT`, both at pinned secret versions. Every form is evaluated with no early exit and a constant-time comparison.
3. **The raw request target must equal the configured path with no query**, and exactly one `X-Twilio-Signature` header line must be present. A settings header is a mismatch.
4. **`enforce` fails closed** in a hook scoped to `/twilio/stream`: any verdict other than a match against a named form replies 403 before any session, store read, Gemini session, cost reservation or media handling. A refused upgrade also logs, as diagnostics only, which of the eight forms would have matched.
5. **Fail-closed discovery instead of a report window.** In an isolated non-production project with its own Twilio account, enforce against a bounded set the owner approves, record the matched label, narrow the set, then a separate production decision. Each revision change, probe and call is a separate approval. Rollback means a known-good secured revision or withdrawing the endpoint, and teardown is verified at every public URL, including zero-traffic revision tags.
6. **Readiness gates, not config shape.** Gate A before deploy (mode, forms, pinned versions, exact path, one URL definition across both deploy scripts, and a read-only check that the signing secret and dialling credentials belong to the same Twilio account), Gate B after deploy (read-back, URL agreement, tags, queue limit), Gate C after observation (observed form against config, and a **mandatory** approved confirmation call on the exact target configuration before any scheduled traffic).
7. **Logging.** Unadmitted connections are identified by a server-generated request id; client-supplied `start` fields are not ids until admission. Application request logs for the route omit the query and host. Cloud Run platform request logs are handled by policy.
8. **The check is additive.** The stream token, call id, attempt, status, cap and consent checks stay unchanged. A replayed valid signature passes the signature check and is refused by admission. `callSid` adds no independent protection at first bind, which is today's behaviour.
9. **Coordinated token cutover.** Pinned versions, a secret-scoped accessor grant, an isolated Twilio account, and the gateway accepting both tokens during the window. Twilio removes the old primary the instant the secondary is promoted, so recovery splits: before promotion restore the old configuration; after promotion both services keep the new token, a previous revision is a target only if its credentials work with the promoted token, otherwise roll forward or withdraw the endpoint. Telephony must verify with both tokens before any production promotion.
10. **Reuse and placement.** `signTwilioWebhook` and `verifyTwilioWebhook` move to `packages/cloud` and are re-exported from telephony. The `twilio` package is not added.

## Alternatives considered

- **A time-boxed `report` window on a deployed endpoint.** Rejected: an unsigned connection could hold a slot and trigger store reads. Discovery is fail-closed with diagnostics.
- **Enforce straight away with one guessed form.** Rejected, as in ADR 0006; a bounded approved set plus diagnostics is the safe version.
- **Use `twilio.validateRequest`.** It does not try `wss://…:443`, the `https` scheme or the trailing slash, and cannot report which form matched. It also adds a dependency to a Cloud Run image to compute one HMAC.
- **Derive candidates from `Host` and `X-Forwarded-*`.** Client-influenced, and the values behind Cloud Run are not documented here. The configured URL is the URL Twilio is given.
- **A per-attempt URL path** so the signature binds to one attempt. Possible later (Twilio signs the whole URL); it changes the TwiML and the route and does not remove the token check.
- **Credentials in the `wss` URL.** The docs do not say Twilio honours them for `<Stream>`.
- **IP allowlisting or Cloud Armor.** Twilio documents connections "from any public IP address". A load balancer is its own design.
- **Let rejections trip the voice breaker, or use an aggregate rejection count to decide rollbacks.** Anyone with the public URL could stop every check-in, and an aggregate cannot tell legitimate failures from probes. Rollback decisions use per-call signals.

## Implementation status

Status stays **Proposed**: the observed URL form is not known, and only one approved real call can settle it. As of Phase 3F (2026-12-23, local only, nothing deployed or run against a real service):

- **Implemented and tested against mocks and stubs:** the gateway check (Phase 3E); the deploy scripts' Gate A (explicit `enforce`, `+` separated forms, pinned token versions, one shared stream URL definition, exact `/twilio/stream` path, no `FORCE_LIVE_DROP`) before any change; the pinned token mount and the secret-level accessor grant; the `CALL_QUEUE_MAX_ATTEMPTS` / `CALL_QUEUE_MAX_RETRY_DURATION` knobs; the read-only Gate B read-back helper; the owner-run A4 account check helper; the `test-phases` destination guard wired into all four dial paths; the stream route request log reduced to method and route name (Q10 approved); dispatch kept paused by every deploy script and enabled only by `infra/enable-dispatch.sh` against an operator-composed, revision-bound Gate C confirmation that is re-checked after the job is enabled; the Gate C call run on the paused queue (`infra/run-gate-c-call.sh`). Integrated into `faheem` on 2026-12-23.
- **Not built:** the Gate C1 offline helper (observed label against the target configuration).
- **Not verified:** the scripts on real gcloud and Cloud Run; Cloud Run's behaviour for a revision that fails to start; the A4 account check against Twilio; the Gate B read-back JSON shape against a real `gcloud run services describe` (the annotation `run.googleapis.com/urls` is assumed); whether `0s` is accepted as a queue `max-retry-duration`.

## Consequences

- A constant signature is a gate on who may open a socket, not a per-call credential. The stream token remains the per-call binding.
- A mis-set `enforce` is a product outage that the breaker does not detect (ADR 0002's intent is not met for this failure). Mitigations are operational (isolated first, rollback drill, per-call signals) and an open owner question about a telephony-side signal.
- Detection of an emergency needs a stream, so none occurs while upgrades are rejected. Work queued separately (transfer task, alert legs, notifier) never uses `/twilio/stream`. That an emergency already on the call still reaches the conference through `decideAfterStream` holds **only if** Twilio reaches `/twilio/after-stream` after a refused upgrade, which is undocumented.
- The gateway gains the Twilio Auth Token as a secret and the deploy script gains secret and IAM handling. Rotating the token breaks telephony webhooks too unless they also accept a second token (open question).
- Whether Twilio continues to the next TwiML after a refused upgrade is assumed (ADR 0008 already relies on it) and is to be observed once.
- Mocked tests share the signing function with the code; only the published Twilio vector and the one real call are independent evidence. The observed form is recorded here when known, and the status then moves to Accepted.
- **On acceptance:** add a supersede note in ADR 0006 section 3 and list this ADR in the `AGENTS.md` docs table.
