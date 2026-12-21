# 0006. Stream end reasons, stream admission and emergency leg outcomes

- Status: accepted (owner decisions D2 and D3, 2026-12-21). Superseded in part by ADR 0008: the stream-number logic in section 1 (after-stream binding) and section 2 (stale finish by `conversation.stream`) is replaced by connection attempts. `conversation.stream` is still written but decisions use `connection` and `conversation.attemptId`.
- Date: 2026-12-21
- Related: ADR 0001, ADR 0002, ADR 0005, `services/voice-gateway/src/session.ts`, `services/telephony/src/bridge.ts`, `packages/core/src/missedCheckIn.ts`, `packages/store/src/model.ts`, `docs/handoff/2026-12-21-phase2-plan.md`

## Context

**An unclean close was recorded as the senior leaving.** `VoiceCallSession.onSocketClosed` recorded `resident` whenever the media-stream socket closed without an ending the gateway had chosen. `handlePostStreamTwiml` hangs up for every ending except `gateway_error`. So a network drop between Twilio and the gateway, a Cloud Run instance being replaced, or any other close that was not the senior's choice ended the call with a hang-up. The check-in was classified as reached (`classifyMissedAttempt` returns `null` for a completed call that did not end in `gateway_error`). Nobody was told that the senior had not been checked on.

**The gateway accepted streams it should not have.** `onStart` checked the stream token, the resident and consent, and the Twilio call id, but:

- it did not look at the call's status, so a finished call (`completed`, `failed`, `no_answer`) could still open a Gemini Live session, and the stream token never expires;
- it skipped the Twilio call id check when the `start` event carried no `callSid`;
- it had no cap of its own on streams per call. Only telephony's `MAX_STREAMS` stopped asking for more.

**Alert calls in an emergency were not observable.** `initiateEmergencyBridge` kept only the Twilio call id of each alert call to family and staff. Whether the phone rang, was picked up, was busy or never answered was not recorded, nor was whether a person pressed 1. Two further faults were found while testing it:

- A press of 1 was told "the call has already ended" whenever the call's status was not exactly `in_progress`. The status callback can be late or lost while the senior is already in the stream.
- Cloud Tasks delivers at least once. Two deliveries of the same transfer task at the same time each read the call before either had written its legs, so both rang every leg.

## Decision

### 1. Stream end reasons

`ConversationEnd` gains `stream_dropped`: the socket closed with no `stop` from Twilio and no ending the gateway had already chosen. Four situations are kept apart:

| Situation | Recorded | What happens next |
| --- | --- | --- |
| Temporary network drop (socket closes, no `stop`) | `stream_dropped` | `handlePostStreamTwiml` reconnects, within `MAX_STREAMS` and only if the voice breaker allows it. When reconnects are spent, the senior hears the apology and the daily check-in is retried. |
| Intentional end (Twilio `stop`, or the gateway or agent ended it: `agent`, `time_limit`, `silent_after_greeting`, `stopped_responding`, `emergency`) | `resident` for `stop`; otherwise the reason the gateway chose | Hang up, or the emergency conference. |
| Terminal call state | no stream is accepted (section 2) | Nothing is written to the call. |
| Unauthorised connection (bad token, wrong call id, no consent, call not live, cap reached) | nothing | The socket is closed. The call record is not touched. |

`stream_dropped` is never an unresponsive senior:

- **Breaker.** `reportGateway` counts only `gateway_error` with a recorded Live failure as a failure. A dropped stream is not one, so it cannot trip the voice breaker. A stream that had a working Live session still resets the breaker, as `resident` did.
- **Reconnect.** `handlePostStreamTwiml` treats it like `gateway_error`: it reconnects while `streams < MAX_STREAMS` and the breaker check passes. Otherwise it speaks the apology, which no longer promises a call back when the breaker is open.
- **Classification.** `classifyMissedAttempt` returns `service_fault` for a completed call that ended in `stream_dropped`. It is not a reached check-in, and the staff dashboard shows it as a system fault (`service_fault`).
- **I4.** The analyzer reads only `silent_after_greeting` and `stopped_responding` (`services/analyzer/src/analysis.ts:278`), so a dropped stream produces no I4 detection. This is by reading the code; no analyzer test pins it yet (see Consequences).

**What Twilio does on a real hang-up (checked against Twilio's documentation via Context7 on 2026-12-21).** The pages returned describe the `X-Twilio-Signature` handshake header and `Connect` action callbacks, but none of them states whether a `stop` message is always sent before the socket closes when the called party hangs up. This ADR therefore does not rely on it. If Twilio does send `stop` first, a hang-up is recorded as `resident`, as before. If it does not, a hang-up is recorded as `stream_dropped`. That is harmless for the call: Twilio requests `/twilio/after-stream` only while the call is still live, so a call the senior ended is never reconnected. It does have one visible effect: the call is classified as a service fault. Whether that happens in practice needs one observation of a real call, which this repository does not make (it dials nothing). Until then the cost is an occasional false "system fault" entry, which the owner accepted in D2 over the alternative of recording a fault as a completed check-in.

**(Superseded by ADR 0008: the request is bound to a connection attempt id, not a stream number; the `&stream=N` described here was never released.) The after-stream request is bound to the stream it follows.** Telephony renders `/twilio/after-stream?...&stream=N`, where N is the slot the stream will take (1 for the first, `streams + 1` for a reconnect). Twilio signs the whole URL. `handlePostStreamTwiml` uses the stored ending only if it is stream N's or a later one's (`conversation.stream >= N`). If it is not there yet, because Twilio asked before the gateway's write landed, it re-reads the call up to ten times, 200 ms apart (about two seconds; `deps.sleep` is injectable). If the ending still has not arrived, an earlier stream's ending is not used: Twilio only asks while the call is still live, so the missing ending is treated as a drop, and the call reconnects if `streams < MAX_STREAMS` and the breaker allows, and otherwise takes the apology and retry path. An emergency on the call goes to the conference at once, without waiting. A URL with no `stream` (an older one) reads the record as it is. An ending written with no `stream` number (an older gateway) counts as written, so a mixed deployment does not wait for nothing.

### 2. Stream admission

A `start` event is accepted only when all of these hold. Otherwise the socket is closed and nothing is written to the call.

- The call status is `scheduled` or `in_progress`.
- The stream token matches, the resident is active, consent is valid and media is not expired (unchanged).
- If the call already has a Twilio call id, the `start` event names the same one. A `start` that names none is refused.
- The `start` event names a Twilio call id (a non-empty `callSid`), even before the call has one recorded.
- The call has fewer than `MAX_STREAMS_PER_CALL` (3) streams. The slot is taken in the same `updateCall` that increments `streams`, so two simultaneous starts cannot both take the last one. `MAX_STREAMS_PER_CALL` mirrors telephony's `MAX_STREAMS`, which stays the limit telephony reconnects to.

The status, stream token, media expiry and Twilio call id are checked again inside the same write that takes the slot, on the current record, not only on the first read. The status webhook can bind a Twilio id, and the token or media state can change, between the two. The write may be run more than once by the store, so its flags are reset on every run.

A socket takes one `start`. If it has ended before the slot write decides, whether during the initial reads or while the write waits, no slot is taken and nothing is written.

A stream's `finish` decides, in the same write and before changing anything, whether a later stream has already ended (`conversation.stream` greater than its own slot). If so it writes nothing to the conversation, the transcript or `analysisPending`, and starts no analysis or no-response case. Its recording is still saved, because the file is named for its own stream (`-sN.wav`) and is added to the call's list. The voice breaker report is also still made: it describes the health of Gemini Live, not of this call's record. A no-response case id is attached only while no later stream has ended. If one has, the case that was made stays unattached.

Once the slot is taken, the socket's ending is always recorded. A close while the start is still reading its context, or while the slot is being taken, is written as `stream_dropped`. The reason the socket ended is kept until then, so a Twilio `stop` seen during admission is recorded as `resident`, not as a drop. The ending is written with the stream's slot number (`conversation.stream`): it replaces an earlier stream's ending (a reconnect that is dropped records its own), and it is never written over a later stream's, which holds for a late `finish` from an older stream too. Otherwise the call would show a used stream and no ending, and a later Twilio `completed` would read as a reached check-in.

Reconnection limits from ADR 0001 (`maxLiveSessions` per stream) and ADR 0002 (`MAX_STREAMS`, the breaker) are unchanged.

### 3. `/twilio/stream` signature verification: assessed, not implemented

Twilio's documentation says Media Streams WebSocket handshakes carry `X-Twilio-Signature` and that applications "must" validate it (firewall configuration page; security page). It also says: for voice WSS handshakes, if verification fails, try adding a trailing `/` to the URL given to the validator.

**Not implemented, for these reasons:**

- The documentation does not say which URL Twilio signs for a `wss://` stream (scheme, port, trailing slash). Its own advice is to try variants. A wrong guess would reject every real check-in and emergency stream.
- It cannot be verified locally. Local tests could only sign synthetic requests with the same assumption the code makes, which proves nothing about Twilio.
- The gateway would need the Twilio auth token as a new secret and its own public URL as new configuration. Deployment config is outside this change and needs owner approval.
- The existing controls are not weakened and still apply: a per-call random stream token compared in constant time, the Twilio call id binding (now mandatory once known), the call-status check, the stream cap and consent.

**Recommendation (not done):** add a verification that accepts any of the plausible signed URLs (`wss://` and `https://` forms, with and without a trailing `/`), first in a report-only mode that logs a mismatch and never rejects. Run it through one real staging call, which the owner must approve because it dials. Switch to enforcing only after the logs show a match. Keep the stream token check either way.

### 4. Emergency leg outcomes (D3, record-only)

- Each alert call is placed with a `statusCallbackUrl` for `/twilio/leg-status?residentId=…&callId=…&leg=family|staff`. A call has at most one leg per recipient, so `leg` identifies it and no phone number appears in any URL.
- The route verifies Twilio's signature like every other Twilio route. It answers 204 and only records.
- Each dial attempt has an id (`attemptId`), written on the leg when it is claimed and carried in the callback URL (`&attempt=`). The leg a callback is for is found by its attempt id (and recipient), not by recipient alone, because a recipient can have two legs when a number changed between attempts. A callback is recorded only if its attempt id is the leg's, and its Twilio call id is the leg's (or the leg has none yet). The write that records what an attempt dialled does the same. So after a claim expires and a retry takes the leg over, a late callback or a late placement from the earlier attempt is ignored, and cannot clear the newer claim or replace its call id. A transfer that finds it lost a leg this way answers `retry_later`. A leg written before attempt ids existed accepts only a callback with no attempt id and its own call id. A callback that matches no leg of its attempt is answered with 204 and reported as `stale` in the route's log line (ids and status only). A stale placement write is not logged, because `CallDeps` has no logger; this is a gap.
- `EmergencyLeg.outcome` is one of `accepted` (Twilio returned a call id), `ringing`, `answered`, then a final state: `completed` (answered, then ended), `no_answer`, `busy`, `failed` (with `errorCode` when given) or `canceled`. Times are kept as `acceptedAt`, `ringingAt`, `answeredAt`, `endedAt`, `outcomeAt`.
- Outcomes only move forward. A final state is never overwritten. A late or repeated callback (ringing after answered, say) changes nothing, except that a time not yet known is filled in. A callback that names a different Twilio call id than the leg's is ignored.
- `acknowledgedAt` is set when the person on the alert call presses 1. It is separate from `answeredAt`, which a voicemail greeting also sets. The press is recorded even if the senior's call has already ended, and a failure to record it never stops them being connected, and the write is given one second at most, so a slow one cannot delay it either.
- Nothing in `initiateEmergencyBridge` or the hold flow waits on a callback or reads an outcome. A callback that never arrives leaves the leg at its last recorded outcome. Recording is best effort.
- The hold message the senior hears when nobody could be rung is **not** changed here. It still follows `nobodyRung`, as before. Changing it needs separate approval.

### 5. Two faults fixed on the way (A6, A7)

- **A6.** A press of 1 connects the caller when the senior's call is `in_progress`, or `scheduled` with an emergency record and its own Twilio id, and has no `endedAt`. Only a final status or an end time says it is over. The call is read again after the bounded acknowledgement write, so a hang-up during the wait is seen.
- **A7.** `initiateEmergencyBridge` claims the legs it is going to dial in the same write that reads them (`claimedAt`). A recent claim (under 60 s) held by another delivery is left alone, and that delivery answers `retry_later`, so Cloud Tasks asks again rather than reporting a transfer it did not make. An older claim is taken over, in case its owner died. The claim narrows the window for ringing a leg twice. It does not remove it: a delivery that dies after Twilio accepted the call but before writing the call id leaves a claim that expires, and the leg is then dialled again. Delivery stays at-least-once; nothing here promises a leg is dialled exactly once.

## Alternatives considered

- **Keep recording `resident` for an unclean close.** Rejected by the owner (D2): it hides a fault as a completed check-in.
- **Record `gateway_error` for a drop.** It would reconnect and classify correctly with no new value, but it conflates a network drop with a Gemini fault in logs, the staff view and the breaker. A new value keeps them apart and lets `reportGateway` stay as it is.
- **Count `stream_dropped` toward the breaker.** The breaker answers whether Gemini Live works. A socket that closes says nothing about Gemini.
- **Hang up on a drop and rely on the retry ladder.** Loses the senior mid-conversation on a transient network fault when a reconnect is allowed and cheap.
- **Enforce the stream signature now.** See section 3.
- **Poll Twilio for leg status.** A callback is simpler and costs nothing on the bridge's path. Polling would add a dependency to the emergency flow.
- **Make the leg claim a distributed lock with an owner token.** Heavier, and the leg's own state already says whether it has been dialled.

## Consequences

- Staff see `stream_dropped` calls as system faults. If Twilio does not send `stop` on a hang-up, some senior-initiated hang-ups show there too (section 1).
- `apps/web/src/callNow.ts` has no wording for `stream_dropped` yet, so it falls through to the generic text. The web app is outside this change; it needs a line.
- `EmergencyLeg` and `ConversationEnd` gain optional fields and one value. Existing records stay valid. Anything that switches on `ConversationEnd` exhaustively needs the new value (none does today).
- The status callbacks add one signed route and one request per alert-call event. They never run on the emergency path.
- Not covered: a transfer task that dies after Twilio accepts a call and before the call id is written can still ring that leg twice (section 5). Reconciling a `placeCall` timeout with Twilio is deferred.
- An analyzer regression test for "`stream_dropped` produces no I4 detection" was not added, because the analyzer is outside this change's file ownership. It is listed in the handoff.
