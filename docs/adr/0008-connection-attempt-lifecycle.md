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
- *Superseded by Round 8.* `SilenceEscalationHandler.flag` takes the call and attempt, builds a signal claim from them, and persists the case, the claim and the outbox entries in one store transaction. Earlier text here (an `idempotencyKey` hashed into a case id that two flaggers `putCase`) did not stop the signal from entering two cases, and is removed.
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

Round 8 adds a store method and a claim collection, so this no longer holds: see Round 8 for the files. `putCase` is an unconditional set by id (`packages/store/src/memory.ts:113`, `firestore.ts:163`) and is not what the silence alert relies on any more; it remains for callers without a signal claim.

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

- The no-response case id is `silence-<claim id>` where the claim id is the full SHA-256 of the scoped key (Round 8; the earlier `silence-<hash of callId:attemptId>` plus a counter is replaced).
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
- **S2 (superseded by Round 8).** Round 6 added `Store.createCaseIfAbsent`, `RecordDetectionsOptions.signalKey` and `StoredCase.signalKeys`, and round 7 added a `persistKeyed` loop. Review found that per-case keys cannot make a signal land in one case (a replayed later key, an unkeyed caller opening a case between listing and creation). They are replaced by an authoritative claim record, below, and removed.

## Round 8: atomic signal ownership

Status: implemented (2026-12-21), design reviewed with amendments A1 to A6 folded in below. Replaces the per-case `signalKeys` approach of rounds 6 and 7.

### Problem

The silence alert is raised by two writers that can run for the same call: the Voice Gateway (`services/voice-gateway/src/noResponse.ts`) and the analyzer's backstop (`services/analyzer/src/analysis.ts:281-283`, which returns an unkeyed I1 when `noResponseCaseId` is not on the call). Persisting a signal today is several separate store calls: list the resident's cases (`packages/store/src/detections.ts`), then `putCase` or `mutateCase`, then `enqueueOutbox`. Between them another writer can open a case, close one, or process the same signal. Round 7 left two holes: a key that had been merged into a case which then closed was answered with a change for a case that was never saved, and a flagger that listed no open case could create its own case after an unkeyed caller had opened one and a second flagger had merged the key there, so one signal sat in two cases.

### Decision

1. **Existing behaviour is kept.** A relevant signal merges into the resident's open case of the same rule (`mergeSignalsIntoCases`, `packages/core/src/caseWorkflow.ts:36`); otherwise it opens one.
2. **One authoritative claim per signal.** A server-only collection `signalClaims/{claimId}` maps a signal to the case that owns it. A claim is written in the same transaction as the case it points to, and the outbox entries composed for it. Nothing else decides whether a signal was applied.
3. **One store method does it all in one transaction**, with no provider calls inside it.

### 1. The claim record

`claimId = sha256(orgId|residentId|source|callId|attemptId)` as hex, fields joined with `|`; none of them can contain `|` (org and resident ids are store ids, `callId` is `YYYY-MM-DD-n` or `...-now-n`, `attemptId` is `[\w.-]{1,128}` per `services/telephony/src/app.ts:168` validation, `source` is a fixed label). Scoped by organization, resident, call and connection attempt, so a retried call (a new `callId`) or a later attempt on the same call is a new, distinct signal that merges normally into the open case, and another organization can never collide. `source` is `silence` for the no-response alert (both writers use it); other sources can use the mechanism later.

- **Legacy call without `attemptId`.** The gateway already falls back to `s<streamNo>` (`services/voice-gateway/src/session.ts:1050`). The analyzer uses the same rule from the call record: `conversation.attemptId`, else `s<conversation.stream>`, else the fixed `legacy`, so a call from before attempts has at most one silence claim per stream, or one per call when no stream was recorded.

Document `signalClaims/{claimId}`:

```
{ id, orgId, residentId, source, callId, attemptId,
  caseId,                       // the case that owns the signal
  change: { type, from, to },   // the transition as first applied: created | updated | escalated
  outboxIds: string[],          // every entry composed for it, whether or not it already existed
  createdAt }
```

No raw key is stored. The id is a hash, so the document name reveals nothing.

**Access.** `firestore.rules:5-9` denies every client read and write to every path (`match /{document=**} { allow read, write: if false; }`), so `signalClaims` is already server-only and no rule change is needed. The Admin SDK used by the Cloud Run services bypasses security rules and is governed by IAM, as for `outbox` and `cases`; that is the only access path. The README schema gets a `signalClaims/{claimId}` row (approved). No index is added.

### 2. One store method

```ts
// packages/store/src/types.ts, next to createCaseIfAbsent's slot (which is removed), away from B's methods
applyKeyedSignal(input: KeyedSignalInput): Promise<KeyedSignalResult>;

interface KeyedSignalInput {
  claimId: string; orgId: string; residentId: string;
  source: string; callId: string; attemptId: string;
  detection: Detection;
  newCaseId: string;                                // deterministic: `${source}-${claimId}`
  compose: (change: CaseChange) => OutboxEntry[];   // pure; ids are hashOutboxKey(idempotencyKey)
  now: string;
}
interface KeyedSignalResult {
  caseId: string; change: CaseChange; replayed: boolean;
  outbox: OutboxEntry[];   // the claim's entries in their stored state right now
}
```

Inside one transaction (`db.runTransaction`, as `mutateCase` does at `packages/store/src/firestore.ts:188`), reads first, then writes:

1. `tx.get(signalClaims/claimId)`. Present: go to Replay (section 3), write nothing.
2. Absent: read the resident's open case of the rule with **equality-only** transactional queries, `residentId == R`, `rule == X`, `status == 'open'` with `limit 1` (amended in Round 9: up to `OPEN_CASE_CANDIDATES` = 5 per status, chosen by `chooseOpenCase`), and only if that finds nothing the same with `status == 'in_progress'`. An open case is preferred, and the read stays bounded to one document per query, never the resident's history. Firestore serves equality-only queries by merging its automatic single-field indexes, so **no composite index is required and `firestore.indexes.json` is not changed**: deploy order cannot make the transaction fail with FAILED_PRECONDITION and lose the alert. A composite `(residentId, rule, status)` index would be an optional optimisation only. (Assumed from Firestore's documented index-merging for equality filters, not exercised against the emulator here.)
3. Compose: if a case was found, `mergeSignalsIntoCases([found], [d], () => newCaseId)`; the merged case keeps its own id (the transaction read it as open, so it cannot create another). If none, the same function opens a new case with `newCaseId`. `compose(change)` then yields the outbox entries (`composeCaseAlerts`, `buildMinimalNokEmergencyAlert`, consent and `skipChannels` all live in the closure `persistImpactSignals` passes in; they are pure).
4. Read every composed outbox document up front (`tx.getAll`), and `cases/newCaseId` when creating. Firestore requires all reads before any write, and `tx.create` on an existing document aborts the whole transaction on every retry, so an entry that already exists must be known before writing. A collision on the case id is an error, not an overwrite.
5. Write together: the case (set when merged, create when new), the claim (`tx.create`, so a second writer for the same claim fails the whole transaction), and only the outbox entries that do not exist yet (`tx.create`). The existing ones are left exactly as they are. `outboxIds` records every composed id, existing or created, so a replay returns them all.

The callback has no side effects and may be run again: it builds everything from its inputs and the documents it just read, and keeps nothing between runs.

**A case that closes under the transaction.** The case was read inside the transaction, so a concurrent close is a data contention on that document and Firestore retries the callback, which then finds no open case and opens a new one (or finds the claim, if a competing writer got there first). There is no special case in the code. The transaction's reads are the claim, the query and the case documents; a write that lands on any of them delays or retries it (`docs.cloud.google.com/firestore/native/docs/transaction-data-contention`: locks are on the documents read; client libraries retry on contention). **Assumed, not verified:** that a new document appearing in the *query range* is also detected. The design does not depend on it, see section 5.

`MemoryStore` implements the method with no `await` between its reads and writes, so it is atomic for the same reason `mutateCase` is (`packages/store/src/memory.ts:125`). Both stores run identical rules; the contract test below runs against MemoryStore, and a Firestore emulator version is gated.

### 3. Replay

If the claim exists the transaction writes nothing and returns `caseId`, the stored `change` (its type, `from` and `to`, with the caller's detection attached) and the claim's `outboxIds` read in their current stored state (some may already be `sent`, `failed`, `held`). It does not recompose: composing again would give a different transition for a signal that was first applied as `created` but is now merged into a different state, and it would change the alert dedup keys (`buildAlertDedupKey`, `packages/core/src/alertPlanner.ts:45`). Replay therefore keeps the original transition and the original `idempotencyKey`s, because it returns the stored entries untouched. This also removes round 7's confusion between a case's first key and its creation key.

`persistImpactSignals` returns `outbox` as the entries still `pending`, and the caller enqueues them with `enqueueAlertDispatches` (`packages/cloud/src/notify.ts:17`). The Cloud Tasks name is `outbox-<id>-a<attempt>` (`notify.ts:10-11`), so enqueuing the same entry again is deduplicated, not an error.

**Recovery after a failed enqueue.** The entries are already committed, and they reference a case that exists, because the case and the entries commit together. A failed enqueue leaves them `pending`. Two things pick them up: a replay of the signal (the analyzer backstop runs for the call, or the gateway is retried) and the notifier's sweep, which exists today: `requeueStaleOutboxEntries` (`services/notifier/src/worker.ts:173`), served at `POST /tasks/sweep` (`services/notifier/src/app.ts:47`), scheduled every minute by `infra/deploy-notifier.sh:92`, re-queueing `listPendingOutbox` entries untouched for `sweepAgeSec` (120 s, `services/notifier/src/config.ts:104`). The sweep is read-only to this design and is not changed.

**When `applyKeyedSignal` throws** (contention exhausted after the SDK's retries, or a store error): nothing is written, because the case, claim and entries commit together or not at all. In the gateway, `finish` catches it, logs the call ids and a code from the closed allow-list (`errorCode`, see Round 9), never the error message, and does not set `conversation.noResponseCaseId`. The escalation marker (`noResponseEscalated`) is already on the ending, so the analyzer's backstop later applies the same claim, or replays it if a retry got through. The signal is lost only if neither runs. `errorCode` cannot throw (it returns `unknown` for an object that cannot be inspected), so reporting a failure cannot itself prevent the socket from closing.

### 4. The analyzer backstop uses the same claim

In `services/analyzer/src/worker.ts` (around line 280) the detections go to `persistImpactSignals` together. A detection is the silence escalation if it is an I1 whose `noResponse` marker is set (the marker `createSilenceEscalation` writes) and the ending carries `noResponseEscalated`; it is never recognised by its summary text. It is persisted separately with `silenceClaimFor({callId, attemptId, stream})`, the helper the gateway also uses, so the two derive the same claim id by construction. Every other detection, including a speech-based I1 from the same call, keeps its current unkeyed path. `analysis.ts:281-283` is unchanged: it still returns the escalation only when the gateway recorded no case. If the gateway is slow rather than absent, both writers now go through the same claim, so concurrent processing yields one case and one set of outbox entries.

Analyzer files touched: `services/analyzer/src/worker.ts` and `services/analyzer/test/worker.test.ts`. `analysis.ts` is unchanged.

### 5. Callers without a claim

`services/voice-gateway/src/emergency.ts:98` (the live emergency) and the analyzer's other rules keep `listCasesByResident` followed by `putCase` or `mutateCase`. The remaining interleaving: such a caller lists no open case of a rule, a keyed transaction commits a new case of that rule, then the unkeyed caller creates its own, so two open cases of one rule exist. That race is the one that already exists between any two unkeyed writers today; the claim does not make it worse. It matters here only if the signal could be in both, and it cannot: the signal's only record is the claim, which names one case. Two flaggers for the same claim cannot both commit, because the claim is created with `tx.create` in the same transaction as the case, so the loser fails, is retried, and replays. This is the interleaving Sol found, and it ends with one case, the one the first transaction wrote, plus the unkeyed caller's own. Two open cases of one rule are tolerated by staff queues today; closing the unkeyed race (routing those callers through the same transactional resolve without a claim) is possible later and is not part of this round.

### 6. Interfaces and removals

- `Store.applyKeyedSignal` (above), implemented in `memory.ts` and `firestore.ts`.
- `model.ts`: `SignalClaim` type. `Store.getSignalClaim(id)` is a small read added so tests and diagnostics can see a claim. **Removed:** `StoredCase.signalKeys`, `Store.createCaseIfAbsent` and its two implementations, `RecordDetectionsOptions.signalKey`, and the `persistKeyed` loop; nothing else uses them (grep before removal) and none was deployed.
- `persistImpactSignals(store, resident, detections, opts)`: `opts.signalClaim?: { source; callId; attemptId }`, valid only with exactly one detection (throws otherwise). With it, the method builds `claimId` from `resident.orgId`, `resident.id` and the parts, calls `applyKeyedSignal` with `compose` closing over `resident`, `skipChannels` and `appBaseUrl`, and returns `{ changes: [change], outbox: pendingEntries, replayed }`. Without it nothing changes. `RecordDetectionsResult` gains `replayed: boolean` (false for unkeyed).
- `SilenceEscalationInput`: `idempotencyKey` is replaced by `claim: { callId; attemptId }`. `flag` calls `persistImpactSignals` with the claim, then `enqueueAlertDispatches` on the returned pending entries. The `listOutboxByCase` fallback is no longer needed. `noResponse.ts`'s `derivedIds` is removed. `session.ts` passes `{ callId, attemptId: this.attemptId ?? 's'+streamNo }`.
- `buildSignalClaimId(parts)` and `silenceClaimFor({callId, attemptId?, stream?})` (the attempt, else `s<stream>`, else `legacy`) live in `packages/store/src/signalClaims.ts` and are used by the persist function, the gateway and the analyzer, so none of them can disagree about a claim id. The case opened by a claim has the id `silence-<claim id>`.

### 7. After-stream diagnostics

`within` (`services/telephony/src/bridge.ts`) returns one sentinel for a timeout and a rejection, so the cause is lost. It will return distinct outcomes and `handlePostStreamTwiml` will report a diagnostic, `{ reason: 'timeout' | 'store_error', step, error? }`, through a new optional `CallDeps.onDiagnostic`, called by a local `bounded(step, ...)` around each store call (`first_read`, `wait_read`, `resident`, `breaker`, `decision`, `retry_enqueue`) and wired in `services/telephony/src/app.ts` to the request logger (warn, with the call ids, the step and the error message only). The TwiML the caller gets is unchanged: both still defer, then give the no-promise apology. A permanent store failure is visible in logs as `store_error`, not hidden among timeouts.

### 8. Test plan (failing first, public interfaces, MemoryStore)

All run on `MemoryStore` through `persistImpactSignals`, `SilenceEscalationHandler.flag`, `Store.applyKeyedSignal` and the route/handler entry points. None needs network.

1. `replays a processed signal without writing`; `replays a signal merged later (k2) after its case closed and returns the stored case, never a new id`; `keeps the original transition and outbox ids on replay`.
2. `gateway and analyzer processing the same silence concurrently yield one case and one set of outbox entries` (analyzer first with a later gateway replay, and truly concurrent), and for a legacy call with no `attemptId` (the gateway uses `s<stream>`, the analyzer reads `conversation.stream`) both derive the same claim id, asserted against the literal `s2` on each side.
3. `a signal never enters two cases`: Sol's interleaving (flagger A paused after its first look, an unkeyed caller opens an I1 case, flagger B merges there, A resumes) ends with the claim naming one case and the signal in exactly one case's detections; `two claims are independent`.
4. `a failure before notification creation writes nothing` (and `an outbox id composed for the signal that already exists`: the call still commits, the existing entry is left as it was and appears in `outboxIds`): `compose` throws once, then the store has no case, claim or outbox entry; the retry succeeds and the outbox ids are the same.
5. `committed outbox, failed enqueue, replay re-enqueues`: `flag` with a queue that fails; entries are `pending` and the case exists; replay enqueues them; entry count is unchanged; a second replay creates no duplicate task name.
6. `distinct valid signals merge into an existing open case`: two attempts and an unkeyed open case; one case, several detections, two claims.
7. `a superseded attempt produces no claim, no case change and no outbox entry, through the session`: the gateway session's `finish` for a stream whose attempt was replaced writes nothing and never calls `flag` (`supersededOn`, session.ts), so there is no claim for the stale or the current attempt, no case and no entry. *Store-layer note only, not the behaviour asserted:* a signal that reached `applyKeyedSignal` under a stale attempt's id would be its own claim, since the attempt id is part of the key.
8. `after-stream diagnostics`: a stalled read reports `timeout`, a rejected one reports `store_error`, the TwiML is unchanged.
9. Existing keyed-and-unkeyed behaviour tests still pass unchanged.

**Firestore-emulator-gated:** none were written. Correction (2026-12-22): the repo does have an emulator-gated suite: `firebase.json` has an `emulators` block, `npm run test:emulator` runs it, and `services/api/test/store.contract.test.ts` runs its contract on `FirestoreStore` when `FIRESTORE_EMULATOR_HOST` is set. Local work in this round did not run an emulator, and no case for the new transactions was added to that suite; see [the emulator plan](../verification/firestore-emulator-plan.md). The Firestore implementation (`packages/store/src/firestore.ts`, `applyKeyedSignal`) is therefore typechecked and reviewed but **not exercised**; the cases an emulator test should cover are concurrent same-claim writers, a case closing under the transaction, and an existing outbox id.

### 9. Files, risks, guarantees

Files: `packages/store/src/{types,model,memory,firestore,detections,signalClaims,index}.ts`; `packages/store/test/*`; `services/voice-gateway/src/{noResponse,session}.ts` and tests; `services/analyzer/src/worker.ts` and tests; `services/telephony/src/{bridge,app,calls}.ts` and tests; `README.md` (schema row); this ADR and the handoff. `firestore.rules` and `firestore.indexes.json` need no change.

Risks: the Firestore path is untested against an emulator (above); a Firestore transaction aborts after its retries under heavy contention, which surfaces as an error to the caller with nothing written; the new transaction reads and writes up to about a dozen documents, well under the limits; the phantom-read assumption in section 2 is unverified and not relied on.

Guarantees: alerts stay **at-least-once and best-effort**. A signal is applied to one case at most once per claim; a notification entry exists at most once per `hashOutboxKey`. Sending an entry can still repeat (Cloud Tasks and provider retries) and the enqueue can fail and be recovered late. Nothing here claims exactly-once delivery or dialling.

### Round 9 amendments (review of the implementation)

- **The analyzer's silence backstop skips evidence dedup.** `filterDuplicateSignals` (`services/analyzer/src/worker.ts`) drops a detection when a case of the same rule already holds evidence from the call. The silence escalation has no evidence of its own, but an open I1 holding speech evidence from the same call (or a speech I1 committed on an earlier try, before the keyed write failed) would have filtered it, and no claim would ever be written. The escalation (recognised by the marker, as above) is now partitioned out before the filter; its claim handles its own replay.
- **Logs carry a code, never a message.** After-stream diagnostics are `{reason, step, code}` with `reason` one of `timeout`, `store_error`, `queue_error`. The retry is two steps: `retry_prepare` reads the resident (a failure is a `store_error`) and `retry_enqueue` calls the queue (a failure is a `queue_error`). If the resident read outlives the deadline the caller still gets the no-promise answer, and if the read later resolves the handler makes one enqueue attempt (as before the split); a rejection of that late attempt is caught without a further diagnostic, the earlier timeout being the only record. `code` comes from a closed allow-list (`errorCode`, kept identical in `services/telephony/src/errorCode.ts` and `services/voice-gateway/src/errorCode.ts`, tested with the same table): a gRPC status name from its number 0 to 16, an exact known status or system code string (`UNAVAILABLE`, `ABORTED`, `ECONNRESET`, `ETIMEDOUT`, `ECONNREFUSED`, `EPIPE`, `ENOTFOUND`, ...), or the name of a built-in error class decided with `instanceof` (`TypeError`, `RangeError`, `SyntaxError`, `ReferenceError`, `Error`); everything else is `unknown`. A message, a mutable `name`, or an arbitrary `code` can hold a phone number or an address and is never read into a log. The route's log text says which kind of failure it was. The gateway's logs on the silence path (`failed to flag the unanswered checks`, `failed to save transcript`, `failed to queue analysis`, `failed to record a stream that ended while starting`) now log `code` instead of `err`. Other, older log lines in the gateway and analyzer still carry messages; they are outside this change.
- **A replay is queued under each entry's stored attempt count**, `buildAlertDispatchTask(id, attempts)`, as the notifier's sweep does (`services/notifier/src/worker.ts`), so a replayed entry that already failed once is not dispatched under the `-a0` name. Entries that were never tried still use `-a0`, and a repeated name is deduplicated by Cloud Tasks.
- **Which open case a claim joins.** With the tolerated unkeyed race there can be two open cases of one rule. Both stores read at most `OPEN_CASE_CANDIDATES` (5) cases with equality filters only (`open` first, then `in_progress`), in document-id order, and `chooseOpenCase` picks the earliest `firstDetectedAt`, then the lowest id. The policy is therefore **the oldest among the first 5 candidate ids per status (open first), not necessarily the oldest open case.** Firestore orders an equality-only query by the implicit `__name__` ascending (`google/firestore/v1/query.proto`, `StructuredQuery.order_by`), which compares the UTF-8 bytes of the id; `MemoryStore` sorts with `Buffer.compare` for the same order, not locale collation (so `A`..`E` come before `a`). More than five open cases of one rule for one resident is not expected; if it happened, only the first five by id would be considered, identically in both stores. No `orderBy`, so no composite index.
- **Claim ids.** For the id formats in use no part contains `|`, so the delimiter join is not ambiguous; a new id format that could contain `|` must be encoded first. This is about the join only: SHA-256 collisions are negligible, not impossible.

## Alternatives considered

- **Count at admission only (status quo).** Cannot count attempts that never arrive.
- **Time-based leases on the stream.** A lease has to expire to recover, which is exactly when two streams overlap.
- **Change the `Store` interface** with a dedicated reservation method: rejected, because `updateCall` transactions already give the atomicity and the interface is shared with Workstream B.
- **Let the gateway allocate the attempt.** It cannot, since the attempt must exist before Twilio connects, and telephony is the one that renders the `<Connect>`.

## Consequences

- One more field set per `<Connect>` and a write before each render; negligible.
- A failed connection costs one of three attempts, so a call with a bad gateway URL now ends in the apology and retry instead of looping. A daily retry still gets its own call and its own three attempts.
- The silence alert still runs after the ending write. Under Round 8 the alert itself is applied once per claim, so a crash between the ending write and the flag loses the alert (the analyzer backstop applies it under the same claim) but cannot duplicate it.
