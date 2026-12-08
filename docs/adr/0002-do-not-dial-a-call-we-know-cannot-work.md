# 0002. Do not dial a call we already know cannot work

- Status: accepted
- Date: 2026-10-08
- Related: ADR 0001, `packages/core/src/voiceBreaker.ts`, `packages/core/src/missedCheckIn.ts`, `services/telephony/src/calls.ts`, `services/telephony/src/bridge.ts`

## Context

During a Vertex AI outage, seniors received three calls in a single day that answered into silence and then played Twilio's fallback message:

> "I'm sorry, we're having a technical problem. We will call you back in a few minutes. Goodbye."

The root cause was external to the repository. Cloud Logging for `kopichat-voice-gateway` showed:

```text
msg=Gemini Live session closed unexpectedly
reason=closed: 1008 Spend cap breached for project: projects/<PROJECT_NUMBER>
        for service: aiplatform.googleapis.com
```

A Google Cloud **Spend Cap** on Vertex AI had tripped. Nothing in the application code or configuration had changed: over the preceding days every `conversation ended` log read `agent`, `resident`, or `emergency`, while during the outage every call ended with `gateway_error`.

The architectural lesson is not the spend cap itself—it is that **Twilio dialling does not depend on Gemini**. Twilio rang the senior's phone normally while Vertex AI was rejecting every Live session, so the senior picked up, heard nothing, and was apologised to by Twilio's `<Say>` fallback.

Worse, the retry ladder compounded the fault: three Live sessions per media stream (`maxLiveSessions`), three media streams per call (`MAX_STREAMS`), and three call attempts per day (`maxAttempts`)—twenty-seven doomed attempts at the same failing endpoint, causing an older adult's telephone to ring three separate times just to apologise.

The operational principle is clear:

> If we already know there is a technical fault preventing a conversation, we should not be calling the senior.

Ringing and apologising repeatedly is worse than not ringing. An older adult cannot easily distinguish a failing check-in from an urgent callback, and multiple aborted rings in one day cause unnecessary distress.

Two additional gaps surfaced alongside the outage:

- **No clinical case was created—and none should be.** **I4** (`evaluateSilenceSignal` in `packages/core/src/silenceSignal.ts`) triggers only on `silent_after_greeting` or `stopped_responding`. A platform outage is not a senior's health event, and recording it as a case would pollute their clinical history.
- **AAC staff saw nothing.** The call's `failure` field was saved to Firestore but surfaced nowhere in the staff UI. A daily check-in service that quietly stops reaching seniors violates its core safety promise.

## Decision

### Classify the fault, not merely the call

The Gemini Live API surfaces both a spend-cap rejection and a momentary socket drop as a WebSocket close event. The close reason is what determines whether retrying justifies ringing a phone. `categorizeVoiceError()` in `packages/core/src/voiceBreaker.ts` classifies each close reason as either `systemic` (spend cap, billing, quota, `resource_exhausted`, `permission_denied`, `unauthenticated`, `not_found`, `closed: 1008`) or `transient`. Unrecognised reasons default deliberately to `transient`: erring toward `transient` costs at most a few attempts before the transient threshold trips, whereas erring toward `systemic` would silently halt check-ins over an unfamiliar one-off blip.

### Share breaker state across Cloud Run services

`kopichat-telephony` (in `asia-southeast1`) and `kopichat-voice-gateway` (in `us-central1`) are separate horizontally scaled Cloud Run services. A fault observed by one gateway instance must be visible to every telephony instance before the next dial. The circuit breaker is therefore stored as a single Firestore document, `service/gateway`. Reading breaker state and claiming a recovery probe happen atomically inside one Firestore transaction (`acquireVoiceCallPermit()`), using the same transactional pattern as `holdBudgetMicros()`.

Only `kopichat-voice-gateway` records failures and recoveries (`logVoiceFailure()` / `resetVoiceBreaker()`), because only the gateway talks directly to Vertex AI. Only `kopichat-telephony` reads the breaker before dialling, because only telephony places calls.

### Halt routine check-ins, never emergencies

The breaker sits alongside the monthly spend ceiling with the exact same safety invariant: `executeOutboundCall()` returns `skipped / gateway_unavailable` and records `failure.code = 'gateway_unavailable'` on the attempt, just like `budget_exhausted`. **I1** acute emergency detection, next-of-kin and AAC staff alerts (SMS, email, push, voice), and the three-way emergency conference bridge (`initiateEmergencyBridge()`) are never blocked by the breaker.

### One ring per outage, not twenty-seven

- A `systemic` Live close terminates the call immediately instead of opening additional Live sessions.
- `handlePostStreamTwiml()` (`services/telephony/src/bridge.ts`) checks `checkVoiceAvailability()`; when the breaker is `down`, it skips media-stream reconnection and skips scheduling daily retries.
- Subsequent seniors are not dialled while the breaker is open.
- Every fifteen minutes (`GATEWAY_COOLDOWN_SEC`, default 900s), at most one due call is admitted as a probe. A single call that successfully holds a conversation clears the breaker outright via `resetVoiceBreaker()`, proving recovery immediately.

### Why not a preflight health check

A dedicated preflight endpoint was rejected. `/health` on `kopichat-voice-gateway` remained healthy throughout the outage—the container was fine while Vertex AI was refusing sessions. A preflight capable of proving a conversation would work would need to open a real Gemini Live session before every call, adding cost and latency while exercising the exact failing dependency. Using a single scheduled check-in after cooldown as the recovery probe is simpler and honest.

### Accepting one ring on the first failing call

No service can know Vertex AI has begun rejecting requests until the first attempt fails. With the breaker in place, an outage costs one initial ring (which discovers the fault) plus at most one probe per cooldown window while it persists. When that call ends due to a `down` breaker, Twilio's closing message no longer promises a callback in a few minutes; instead it tells the senior plainly that the system is not working right now and that their care team can see they were not reached.

### Surface unreached seniors prominently to staff

Because triage cases represent clinical findings (I1–I5), a senior nobody spoke to produces no case. The staff triage queue now includes a dedicated unreached-seniors section (`packages/core/src/missedCheckIn.ts` and `presentMissedCheckIns()` in `services/api/src/views.ts`), clearly distinguishing platform/service faults (`service_fault`, `budget`, `provider_fault`) from seniors who did not pick up (`no_answer`). Server-side labels and explanations (`MISSED_LABELS`, `MISSED_MEANINGS`) keep copy consistent across clients.

## What was verified, and what was not

| Item | Status |
|---|---|
| Close reason classification, breaker trip, cooldown, single probe, and recovery | Verified — `packages/core/test/voiceBreaker.test.ts` |
| Open breaker prevents dialling and records `gateway_unavailable` | Verified — `services/telephony/test/calls.test.ts` |
| I1 emergency path remains unaffected while breaker is open | Verified — telephony, bridge, and voice-gateway unit tests |
| No stream reconnect, no retry, and accurate apology when breaker is open | Verified — `services/telephony/test/bridge.test.ts` |
| Unreached seniors surface on the staff triage queue with clear reason labels | Verified — `services/api/test/app.test.ts` |
| Stopping live rings during an actual Vertex AI outage | **Requires live outage or controlled fault injection** |
| Coverage of all Vertex AI close strings | **Partial** — the `1008` spend-cap string is verbatim from production; quota, permission, and not-found patterns match documented Vertex AI status names |
| Firestore transaction behaviour under high multi-instance contention | Not load-tested against live contention beyond unit/emulator tests |

Any previously unseen systemic close reason defaults to `transient`, tripping after `GATEWAY_TRANSIENT_FAILURES` (3) rings rather than 1—the intentional fail-safe direction.

## Alternatives considered

**Treat `gateway_error` as a plain hangup inside `bridge.ts`.** Stops intra-call reconnection loops, but still lets daily retries fire and allows every subsequent senior to ring into the same outage.

**Lower `MAX_STREAMS` and `maxAttempts`.** Reduces ring count slightly while still dialling into known outages and weakening recovery from genuine transient network drops.

**Open a triage case for every unreached senior.** Rejected because cases represent clinical signals about a senior (I1–I5); filing platform outages into clinical case history blurs operational faults with health events.

**Poll Cloud Billing / Budgets API directly.** Only covers billing caps, requires granting billing-account permissions to runtime service accounts, and misses quota, IAM, or upstream Vertex AI outages.

## Consequences

- A Vertex AI outage costs one discovery ring plus one probe per cooldown instead of three aborted rings per senior per day.
- Unreached seniors surface at the top of the AAC staff queue with clear attribution of whether the issue was on KopiChat's side or a missed answer.
- `Store` adds gateway breaker persistence via Firestore document `service/gateway`.
- A misclassified transient error could pause routine calls for at most one cooldown window (`GATEWAY_COOLDOWN_SEC`), after which the automatic probe restores normal service without manual intervention.
