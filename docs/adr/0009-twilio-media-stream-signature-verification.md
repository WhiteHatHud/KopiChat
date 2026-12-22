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
- The `twilio` Node helper's `validateRequest` adds `:443` only to `https://` URLs (`:80` otherwise) and never swaps scheme or slash, so it does not cover the forms needed. **Verified** against `twilio-node` `main`.
- The primary Auth Token signs until a secondary is promoted. **Verified.**

Rejecting an upgrade is not free. A rejected upgrade never reaches the gateway session, so the voice breaker does not see it, while telephony has already counted the attempt (ADR 0008). A wrong enforcement setting would use all `MAX_STREAMS` attempts, play the apology and trigger the daily retry for every senior, and no emergency would be detected during that time.

## Decision

Proposed, subject to owner approval:

1. **Three modes**, `STREAM_SIGNATURE_MODE` = `off` (code default, local only) \| `report` \| `enforce`. A deployed gateway never runs `off`; the deploy script requires an explicit value, because `--set-env-vars` replaces the whole environment.
2. **Configured URL only.** The signed string is built from `PUBLIC_STREAM_URL`, the same value as telephony's `VOICE_STREAM_URL`, never from `Host` or `X-Forwarded-*`. Eight candidate forms ({`wss`,`https`} × {slash, none} × {`:443`, none}) are evaluated, each with the Auth Token (`TWILIO_AUTH_TOKEN`) and, during a rotation, `TWILIO_AUTH_TOKEN_NEXT`. Comparison is constant-time, with every form evaluated and no early exit.
3. **The raw request target must equal the configured path with no query.** A tampered query is rejected in `enforce`.
4. **`report` never blocks**, including when the verifier fails. It logs one line per connection at `start` with ids and a label only (`matched:<label>`, `none`, `no_header`, `malformed`, `settings_header`, `bad_target`, `error`), never the signature, token, URL, host, phone number or Twilio call id.
5. **`enforce` fails closed** in a hook scoped to `/twilio/stream`: any verdict other than a match against a form named in `STREAM_SIGNATURE_FORMS` replies 403 before any session, store read, Gemini session, cost reservation or media handling. `enforce` cannot start without the token, the URL and a named form, so it cannot be switched on without the observed evidence.
6. **The check is additive.** The stream token, call id, attempt, status, cap and consent checks stay unchanged. A replayed valid signature passes the signature check and is refused by admission.
7. **Rollout** in order: local tests, deploy `report` to a non-production project, one owner-approved real call to read the matched form, `enforce` in non-production with a rollback drill, then a separate production decision. Each live step needs its own owner approval.
8. **Reuse and placement.** `signTwilioWebhook` and `verifyTwilioWebhook` move to `packages/cloud` and are re-exported from telephony. The `twilio` package is not added.

## Alternatives considered

- **Enforce straight away.** Rejected, as in ADR 0006: the URL form is unobserved.
- **Use `twilio.validateRequest`.** It does not try `wss://…:443`, the `https` scheme or the trailing slash, and cannot report which form matched. It also adds a dependency to a Cloud Run image to compute one HMAC.
- **Derive candidates from `Host` and `X-Forwarded-*`.** Client-influenced, and the values behind Cloud Run are not documented here. The configured URL is the URL Twilio is given.
- **A per-attempt URL path** so the signature binds to one attempt. Possible later (Twilio signs the whole URL); it changes the TwiML and the route and does not remove the token check.
- **Credentials in the `wss` URL.** The docs do not say Twilio honours them for `<Stream>`.
- **IP allowlisting or Cloud Armor.** Twilio documents connections "from any public IP address". A load balancer is its own design.
- **Let rejections trip the voice breaker.** Anyone with the public URL could stop every check-in.

## Consequences

- A constant signature is a gate on who may open a socket, not a per-call credential. The stream token remains the per-call binding.
- A mis-set `enforce` is a product outage that the breaker does not detect (ADR 0002's intent is not met for this failure). Mitigations are operational (non-production first, rollback drill, log alert) and an open owner question about a telephony-side signal.
- Detection of an emergency needs a stream, so none occurs while upgrades are rejected. An emergency already on the call still reaches the conference, because `decideAfterStream` checks it first and the conference, transfer task, alert legs and notifier never use `/twilio/stream`.
- The gateway gains the Twilio Auth Token as a secret and the deploy script gains secret and IAM handling. Rotating the token breaks telephony webhooks too unless they also accept a second token (open question).
- Whether Twilio continues to the next TwiML after a refused upgrade is assumed (ADR 0008 already relies on it) and is to be observed once.
- Mocked tests share the signing function with the code; only the published Twilio vector and the one real call are independent evidence. The observed form is recorded here when known, and the status then moves to Accepted.
- Follow-ups outside this draft: a supersede note in ADR 0006 section 3, and listing this ADR in `AGENTS.md`.
