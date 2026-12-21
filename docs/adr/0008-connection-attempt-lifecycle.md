# 0008. Connection attempt lifecycle for media streams

- Status: accepted (implemented 2026-12-21)
- Date: 2026-12-21
- Related: ADR 0001, 0002, 0005, 0006, `services/telephony/src/bridge.ts`, `services/telephony/src/calls.ts`, `services/voice-gateway/src/session.ts`, `services/voice-gateway/src/noResponse.ts`
- Number: 0007 is left for Workstream B (auth-failure recovery). This ADR extends 0006 sections 1 and 2.

## Context

Round 4 of review found two faults that ADR 0006 does not cover:

1. **Loops and cross-talk.** `streams` is incremented only when the gateway admits a stream. If the WebSocket upgrade fails, or the socket closes before admission, nothing is counted, and `/twilio/after-stream` renders the same `<Connect>` again until the call hits its limit (a fault that predates this work). The ending that decides what Twilio does next is matched by `conversation.stream >= N`, so with concurrent admissions one socket's ending can decide another socket's call flow.
2. **A superseded stream can raise an alert.** If the after-stream webhook times out and Twilio starts a second stream, the first stream's `finish` still passes the "no later stream has ended" test while the second is talking. `SilenceEscalationHandler.flag` then writes a staff-visible I1 case and queues notifications. Two concurrent flaggers can each create a case (`persistImpactSignals` finds no open case, both `putCase`).

Both come from the same gap: nothing names *which* connection is allowed to act. Slot numbers are assigned only at admission, so they cannot say which socket is current or count attempts that never arrive.

## Decision

One **connection attempt** is one `<Connect><Stream>` that telephony renders. It has a unique id, reserved and counted *before* it is rendered. Exactly one attempt per call is current. Every later step (admission, ending, after-stream decision, silence alert) acts only for the attempt it belongs to.

### 1. Data model (`CallRecord`, `packages/store/src/model.ts`, all optional)

```ts
connection?: {
  attempts: number;        // reservations made so far; counted toward MAX_STREAMS at reservation
  currentId: string;       // the one attempt allowed to act; set at reservation
  admittedId?: string;     // the attempt the gateway admitted (at most one admission per attempt id)
  successorOf?: string;    // the attempt id `currentId` was reserved to follow (idempotency of repeated after-stream requests)
  reservedAt: string;
};
conversation.attemptId?: string;   // the attempt whose ending this is (conversation.stream stays, written for readers)
conversation.silenceAlertAttemptId?: string; // set in the same write as the ending; the right to raise the alert
```

`streams` keeps meaning "streams the gateway admitted" and keeps naming recordings (`-sN.wav`) and `maxLiveSessions` per stream. `MAX_STREAMS` is applied to `connection.attempts`, not `streams`.

### 2. Reservation (telephony, before every `<Connect>`)

New `reserveConnectionAttempt(deps, ids, { after?: attemptId })` in `bridge.ts`, one `updateCall` that:

- refuses if the call is not `scheduled`/`in_progress`, has `mediaExpiredAt`, or `attempts >= MAX_STREAMS`;
- if `after` equals `connection.successorOf`, returns the existing `currentId` unchanged (the same request repeated);
- if `after` is given and is not `currentId` and not `successorOf`, the request follows an attempt that has already been superseded: returns "superseded" (see 4);
- otherwise sets `attempts + 1`, `currentId = deps.newToken()`, `successorOf = after`, and returns the id.

The initial call reserves inside `executeOutboundCall`, just before `placeCall`. A placement retried for the same call reuses an unadmitted first reservation (`attempts === 1`, not admitted) instead of counting twice. The breaker check (ADR 0002) comes first: when the voice gateway is down no attempt is reserved, so a down gateway consumes none of the limit.

Because the count is taken at reservation, a failed upgrade, a lost start, or a socket closed before admission each use up one of the `MAX_STREAMS` attempts. After the last one the existing apology and retry path runs, so the loop ends.

### 3. Identifying the current attempt

- `<Stream>` gets a custom parameter `attemptId`. Next to `residentId`, `callId`, `streamToken` it is covered by the stream token check; the token itself stays per call.
- The `<Redirect>` is `/twilio/after-stream?residentId=…&callId=…&attempt=<id>`. Twilio signs the URL, so the id is authentic. This replaces the unreleased `&stream=N` of ADR 0006.

### 4. Rejecting superseded operations

- **Admission** (`onStart`, inside the slot write, re-run safe): requires `connection.currentId === attemptId`, `connection.admittedId` unset, plus the existing checks (status, token, Twilio id, media, cap). It sets `admittedId` and increments `streams` in the same write. A second `start` for the same attempt id, or for a superseded attempt, is refused with nothing written.
- **Finish / early end** (`finish`, `recordEndBeforeStart`): in the write, before any field changes, stale means `connection.currentId !== this.attemptId`. A stale finish writes nothing to `conversation`, `transcript` or `analysisPending` and starts no analysis or alert. Its recording is still saved (named by its own stream number). This replaces the `conversation.stream` comparison, which only noticed a newer stream *after it ended*.
- **After-stream** (`handlePostStreamTwiml(deps, ids, attemptId)`): uses the ending only if `conversation.attemptId === attemptId`. If `attemptId` is no longer `currentId` and is not the predecessor of `currentId`, the request belongs to a superseded attempt: it returns `<Hangup/>` without reserving anything and without touching the call (a live call is following its newer attempt's own flow).
- Ordering rule: the ending is looked up by id, never "any ending at least as new".

### 5. After-stream flow and idempotency

1. Emergency on the call: conference TwiML, as before, no reservation, never limited by the cap or the breaker.
2. The ending for this attempt is on the record: use it. Intentional endings hang up. `gateway_error` / `stream_dropped` go on to step 4.
3. Not yet written: wait, within the deadline below. If it never arrives, treat as `stream_dropped`.
4. Reconnect: resident active, consent valid, call live, breaker not down, then `reserveConnectionAttempt(after = attemptId)`. If it is refused (cap, expired media), go to the apology and retry path.
5. A repeated request for the same attempt returns the same TwiML: step 2's decision is a pure read, and reservation is idempotent through `successorOf`. The apology path is already idempotent: `failure` is overwritten with the same value and `enqueueCheckInRetry` is deduplicated by task name.

Twilio call status callbacks are unchanged (terminal states are never overwritten; the leg callbacks of ADR 0006 section 4 already match by attempt).

**Wall-clock deadline.** The wait is bounded by elapsed time, with a read count as a second limit for a clock that does not move: it starts at handler entry (`deps.now()`), polls every 200 ms while the time left is at least one step, and every read is raced against the time left (`readWithin`). An attempt the gateway never admitted (`admittedId` is not its id) waits one step and reads once, so a connection that never arrived is not held for two seconds. After the deadline the handler does only: breaker read, reservation (one write), and returns. Both are single reads/writes, so the worst case is well inside Twilio's webhook timeout (15 s). `deps.sleep` and `deps.now` stay injectable for tests.

### 6. Silence alerts

- The right to alert is claimed in the finish write that records the ending: if `connection.currentId === attemptId` and the reason is `silent_after_greeting` / `stopped_responding` with `silenceEscalated`, the same write sets `conversation.silenceAlertAttemptId = attemptId`. Only that committed write may call `flag()`; a superseded attempt fails the current check and never reaches it. So a superseded stream never creates a detection, case or outbox entry, and an attempt flags at most once. The claim is exact; the later `flag()` runs after commit, so a crash between the two can lose the alert. That gap already exists.
- **Backstop.** The analyzer's I4 path (`services/analyzer/src/analysis.ts`, `i4Detection`) creates the escalation when `noResponseEscalated` is set and no `noResponseCaseId` is attached to the call. A claim that was made and never flagged is therefore still picked up by analysis.
- **Remaining duplicate risk.** If the gateway's `flag()` commits its case and the gateway crashes before attaching `noResponseCaseId`, the analyzer sees no case id and may create a second case with a different id. Neither the claim nor the derived case id can prevent that, because the analyzer does not use them. Follow-up for the owner (analyzer is outside this workstream): have `i4Detection` look for a case derived from the same call and attempt, or have the gateway attach the id in the claiming write.
- `SilenceEscalationHandler.flag` takes an `idempotencyKey` (`callId:attemptId`). Its `newId` is derived from that key (`hash(key)` plus a counter), so two concurrent flaggers for one attempt `putCase` the same document id rather than two cases. Outbox entries are already idempotent per case, urgency, recipient, channel and address (`hashOutboxKey`), so alerts for the same case are not duplicated.
- The attach step keeps its check, now `currentId === attemptId`.
- Not fixed here: two different attempts of the same call both being current cannot happen (one current attempt), and the race between a daily-analysis I4 case and a gateway I1 case is untouched.

### 7. Preservation

- `MAX_STREAMS` (now counted at reservation) and the gateway's `MAX_STREAMS_PER_CALL` (now equal to attempts by construction) stay at 3. `maxLiveSessions` per stream (ADR 0001) is unchanged.
- Consent, active-resident and sandbox checks stay at admission and at reconnect (ADR 0005, `isCallConsentValid`).
- Terminal and media-expired calls never reserve and never reconnect.
- The emergency conference path is unchanged and checked first.
- Wording: reservation and callbacks are at-least-once and best effort. This design stops one attempt from acting twice or acting while superseded. It does not claim a call is placed or a stream admitted exactly once.

### 8. Compatibility and migration

- All new fields are optional. A call record with no `connection` is a legacy call (placed before this change). A legacy `start` without an `attemptId` is admitted under the 0006 rules only if the call has no `connection`; a call with a `connection` refuses a start without the matching id.
- A legacy after-stream URL (no `attempt`) reads `conversation.endedBy` as it did before 0006 (no wait, no reservation: it reconnects as before while `streams < MAX_STREAMS`).
- `conversation.stream` stays written for readers and is no longer used for decisions when `connection` exists. Unreleased `&stream=N` code is removed.

## Files to change

- `packages/store/src/model.ts`: new optional fields above.
- `services/telephony/src/bridge.ts`: `reserveConnectionAttempt`, `handlePostStreamTwiml` (attempt matching, deadline), `MAX_STREAMS` applied to attempts.
- `services/telephony/src/calls.ts`: initial reservation; `afterStreamUrl` carries `attempt`.
- `services/telephony/src/twilio.ts`: `renderMediaStreamTwiml` and its input carry `attemptId`.
- `services/telephony/src/app.ts`: read the `attempt` query parameter.
- `services/voice-gateway/src/session.ts`: read `attemptId`, admission and finish checks, silence claim.
- `services/voice-gateway/src/noResponse.ts`: idempotency key, derived case id.
- Tests: `services/telephony/test/*`, `services/voice-gateway/test/*`, `packages/core/test/missedCheckIn.test.ts` only if a classification changes (none expected).
- Docs: ADR 0006 (supersede notes), this ADR, the handoff.

No change to `packages/store/src/types.ts`, `detections.ts`, `memory.ts` or `firestore.ts`. Assumption to confirm: `putCase` is a set by id in both stores (it is: `memory.ts:113`, `firestore.ts:163`).

## Test plan (reproduction tests first)

Blocker 1, loop and cross-talk:
- Upgrade never reaches the gateway: after-stream renders a reconnect until `attempts === MAX_STREAMS`, then the apology and one retry task (today: loops past the cap). Fails first.
- A socket closed before admission still counts: attempts rise with `streams` unchanged.
- Two sockets for two attempts admitted concurrently: attempt A's after-stream reads A's ending and not B's. Fails first.
- Duplicate after-stream for one attempt: same TwiML, `attempts` increases once, one retry task.
- After-stream for a superseded attempt: hangup, nothing reserved or written.
- Wall-clock deadline with an injected clock: the wait stops at 2 s even when reads are slow.

Blocker 2, superseded alert:
- First stream's finish after a second attempt is reserved: no `flag()`, no case, no outbox, no analysis, transcript untouched. Fails first.
- Genuine silence on the current attempt: exactly one case and one outbox set; a second finish or a concurrent `flag()` for the same attempt creates no second case.

Admission and lifecycle:
- Duplicate `start` for one attempt id; start for a non-current attempt; start with no `attemptId` on a call with `connection`; legacy call with no `connection` still admits a legacy start.
- Terminal, media-expired and consent-withdrawn calls: no reservation, hangup.
- Breaker down: no reservation, existing apology; emergency still bridges at the cap.
- Reconnect limits: `MAX_STREAMS` attempts total, `maxLiveSessions` unchanged.
- Firestore re-run safety: reservation and admission closures replayed on stale then fresh snapshots.
- Legacy after-stream URL keeps the old behaviour.

## Deviations from the first design, made while implementing

- The no-response case id is `silence-<hash of callId:attemptId>` (plus a counter), so an existing test that expected an injected id now matches the pattern.
- A call from before attempts that reconnects has no `connection`; its first reservation counts from its admitted `streams`, then it carries attempt ids.
- A repeated after-stream request for the attempt that was already replaced returns the successor's `<Connect>` (the same answer as the first request) rather than a hang-up. A request for an attempt older than that hangs up and writes nothing.
- The gateway still refuses a start when `streams` has reached `MAX_STREAMS_PER_CALL`, in addition to the attempt check.
- Superseded by round 5 (below): a terminal call hangs up; a live daily call whose media expired, or one at the cap, gets the apology and an eligible fresh retry.

## Round 5: one transaction decides, S1 to S4

- **Single decision.** After-stream reads the call, the resident and the breaker first (all bounded), then one `updateCall` decides among conference, hang-up, connect and apology on the record as it is when written. Inside it: emergency (conference, never limited), this attempt's own ending (intentional: hang up), live status, attempt ownership, then reserve or record the failure. The apology's failure write happens only for the current attempt or its recorded predecessor's first request; a repeated predecessor request gets the successor's connect and writes nothing. A retry is enqueued only if the transaction authorised it. Breaker and resident values read earlier are inputs, not decisions.
- **Legacy and mixed versions (S1).** A call from before attempts is reserved once with `successorOf: 'legacy'`; a replay of the unstamped request is recognised inside the transaction and gets the same TwiML. An unstamped request on a record that already has attempts hangs up. An unstamped ending from an old gateway is the current attempt's only if it differs from the ending that was on the record when that attempt was reserved (`connection.priorEnding`, a fingerprint `at|endedBy`). This replaces a time comparison with `reservedAt`, which broke under clock skew between regions in either direction. **Deploy the gateway first, then telephony.** Telephony first leaves old-gateway endings unstamped, which the rule above handles on a best-effort basis.
- **Deadline and deferral (S3).** A monotonic deadline from handler entry (default 8 s) bounds the first read, the resident and breaker reads, the decision write and the enqueue. An unknown state is never answered with a hang-up, because an emergency may have committed meanwhile: the response is `<Pause length="1"/>` then `<Redirect>` to the same signed after-stream URL with `&deferred=N` (N is at most `MAX_DEFERRALS` = 2, so the worst case is about 27 s of silence). The re-entry runs the same decision: an emergency gives the conference, a reservation that committed late is answered as a repeated request (the same connect, no write), and no second reservation is made. A replay can rewrite the failure record and submit the retry task again under the same task name, which Cloud Tasks deduplicates; the failure rewrite carries the same content. An emergency seen by any read, or by the decision transaction's callback, is kept in handler-local state and always returns the conference, even if the commit then stalls or fails. A rejected read or transaction is treated as an unknown state, the same as a timeout, never as a 500. Only after the last deferral does the senior hear "technical problem, goodbye", with no promise, no failure record and no retry. Work still running when a request gave up (a reservation, a failure record, a retry task) can land afterwards; a late retry task is therefore possible after an apology that promised nothing. A reservation that commits late is an attempt nobody connected unless a re-entry finds it. Best-effort.
- **Breaker staleness.** The breaker and resident are read before the transaction. If the breaker goes down in that window the decision can reserve one more connection into a gateway that has just failed; the next after-stream request sees it. Accepted. Emergency precedence is unaffected: it is checked in the transaction.
- **Placement (S4).** With streaming enabled, initial placement is gated on a successful reservation (refused: `skipped/already_handled`, lease released, no `<Connect>`). A refused staff call is marked failed (`not_connectable`) and its line hold released through `releaseSeniorLine`, so it does not wait for the hold to expire. The staff-request slot kept in `services/api` (`lastStaffCall`, cooldown) is untouched; that is for Workstream C or the owner. Test-message mode has no stream and reserves nothing.
- **S2 (owner-approved store additions).** `Store.createCaseIfAbsent`, an optional `signalKey` in `RecordDetectionsOptions` (`persistImpactSignals`) and an optional `StoredCase.signalKeys`. With a key, a new case is created if absent and a signal already applied under the same key is not merged again; callers without a key are unchanged. The key is looked for in every case of the resident, closed ones included, so a replay after the case closed applies nothing. If the chosen case is closed before the transaction reads it, the signal goes to a new case that carries the key and the closed case is left alone. The silence alert passes `residentId|callId|attemptId` (full SHA-256 for the case id). A crash between the claim and the flag still leaves the documented backstop.

## Alternatives considered

- **Count at admission only (status quo).** Cannot count attempts that never arrive.
- **Time-based leases on the stream.** A lease has to expire to recover, which is exactly when two streams overlap.
- **Change the `Store` interface** with a dedicated reservation method: rejected, because `updateCall` transactions already give the atomicity and the interface is shared with Workstream B.
- **Let the gateway allocate the attempt.** It cannot, since the attempt must exist before Twilio connects, and telephony is the one that renders the `<Connect>`.

## Consequences

- One more field set per `<Connect>` and a write before each render; negligible.
- A failed connection costs one of three attempts, so a call with a bad gateway URL now ends in the apology and retry instead of looping. A daily retry still gets its own call and its own three attempts.
- The silence alert still runs after the ending write, so it stays at-least-once only in the crash direction (it can be lost, not duplicated); the next analysis sweep covers a lost one as before.
