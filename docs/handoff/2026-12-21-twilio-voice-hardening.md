# Handoff: Workstream A, Twilio voice hardening

- Branch: `t3/twilio-voice-hardening` (local only, not pushed)
- Base commit: `01fd88d` (same as local `faheem`)
- Contract: `docs/handoff/2026-12-21-phase2-plan.md`, Workstream A, decisions D2 and D3
- ADR: `docs/adr/0006-stream-end-reasons-and-emergency-leg-outcomes.md`

## What changed

| Task | Status | Change |
| --- | --- | --- |
| A1 | confirmed bug, fixed | `onStart` accepts only `scheduled` and `in_progress` calls. A terminal call opens no Live session and nothing is written to it. |
| A2 | confirmed bug, fixed | Once a call has a Twilio id, a `start` must name it (a start without `callSid` is refused). `MAX_STREAMS_PER_CALL = 3`, taken in the same `updateCall` that increments `streams`, so two simultaneous starts cannot both take the last slot. |
| A3 | characterised (passed first run) | `streamEnd.test.ts`: the parameter names in `renderMediaStreamTwiml` output start a stream in the gateway. |
| A4 | confirmed behaviour change, done | New `ConversationEnd` value `stream_dropped`. See ADR 0006. |
| A5 | new behaviour, done | Alert-call legs carry a signed `statusCallbackUrl`; outcomes recorded record-only; `acknowledgedAt` separate from `answeredAt`. Hold message unchanged. |
| A6 | reproduced, real bug, fixed | A press of 1 was told "already ended" while the call was `scheduled`. Now only a final status or `endedAt` means ended. |
| A7 | reproduced, real bug, fixed | Two simultaneous transfers rang every leg twice (4 calls for 2 legs). Legs are now claimed in the write that reads them (60 s expiry). |
| A8 | characterised (passed first run) | Config bounds, URL schemes, `<Say>` fallback and attribute escaping. |
| WS signature | assessed, not implemented | See ADR 0006 section 3. |

Neither A6 nor A7 was "not reproduced". Both failed their reproduction tests first.

### A4 details
- `onSocketClosed` records `endReason ?? 'stream_dropped'`. A Twilio `stop` still records `resident`.
- `handlePostStreamTwiml` reconnects for `gateway_error` and `stream_dropped` within `MAX_STREAMS` and the breaker check; every other ending hangs up (pinned by a test).
- `reportGateway` is unchanged. It counts only `gateway_error` with a Live failure, so a dropped stream cannot trip the breaker.
- `classifyMissedAttempt`: completed with `stream_dropped` is `service_fault`.
- `voice-gateway/test/app.test.ts:54` was split in two: no `stop` gives `stream_dropped`, a `stop` gives `resident`.
- Context7 did not return a page saying whether Twilio sends `stop` before closing on a real hang-up. The design works either way; the cost if it does not is a false "system fault" entry (ADR 0006 section 1).

### WebSocket signature assessment
Twilio documents that Media Streams handshakes carry `X-Twilio-Signature`. It does not document the signed URL form for `wss://` (its advice is to try a trailing `/`). Enforcing could reject every real call and cannot be proven locally; it also needs the auth token and public URL in the gateway's config. Not implemented. Recommendation (report-only mode first, tested through one approved real staging call): ADR 0006 section 3. The stream token check is untouched.

## Files changed
See `git diff --stat 01fd88d..HEAD`. Source: `packages/store/src/model.ts`, `packages/core/src/missedCheckIn.ts`, `services/voice-gateway/src/session.ts`, `services/telephony/src/bridge.ts`, `services/telephony/src/app.ts`. Everything else is tests and docs.

## Tests
- Baseline: 1477 passed, 36 skipped. Final: 1731 passed, 36 skipped (no new skips). `npm run check` and `npm run build` pass; `npm run build -w @kopichat/web` also passes.
- Retry safety: the stream slot and the leg status result reset their flags at the top of the store callback, because a Firestore transaction can run it more than once (`firestore.ts:88`). A test replays the callback on a stale then a fresh snapshot. Pressing 1 waits at most one second for its record to be written, so tracking cannot delay the bridge; a test with a write that never completes pins this.
- New files: `services/voice-gateway/test/streamEnd.test.ts` (A1, A2, A3, A4), `services/telephony/test/emergencyLegs.test.ts` (A5), `services/telephony/test/voiceContract.test.ts` (A8).
- Extended: `services/telephony/test/bridge.test.ts` (A4 reconnect and breaker, A6, A7), `packages/core/test/missedCheckIn.test.ts` (A4).
- Test-first evidence: A1, A2, A4 failed before the change (7 of 18 in `streamEnd.test.ts`, then one in each of the two other files). A6 and A7 failed their reproduction tests (3 failures). A5's tests were written after the implementation; to compensate I checked them against the pre-A5 `bridge.ts` and `app.ts`, where 19 of 21 failed (the other 2 are negative checks that hold either way).
- Existing assertions changed because behaviour changed: `voice-gateway/test/app.test.ts` (A4), `telephony/test/bridge.test.ts` and `demoDestinations.test.ts` (legs now carry `outcome`/`acceptedAt`/`outcomeAt` and the dial request has a `statusCallbackUrl`).

## Decisions made without asking (please check)
- Outcome vocabulary adds `completed` (answered, then ended) to the D3 list, so an answered call that finishes has a final state. Remove it if unwanted.
- `leg=family|staff` in the callback URL identifies the leg. A call has at most one leg per recipient (`collectEmergencyContacts`).
- Claim expiry is 60 s (`LEG_CLAIM_TTL_MS`). A delivery that finds a recent claim by another answers `retry_later` (HTTP 503) so Cloud Tasks asks again.
- `MAX_STREAMS_PER_CALL` is duplicated in the gateway (3), with a comment pointing at telephony's `MAX_STREAMS`. They are not linked by a shared import because the services do not depend on each other.

## Review round 1 (Codex Sol, REQUEST CHANGES) and fixes
- B1 (SID recheck): the slot write rechecks status, cap, token, media expiry and Twilio id on the current record; a `start` must carry a non-empty `callSid`. Four tests failed first (SID bound after the read, missing `callSid` when unbound, token rotated, media expired).
- B2 (drop during startup): once a slot is taken, a close is recorded as `stream_dropped`, including a close during the slot write itself. Two tests failed first.
- B3 (mixed attempts): claims carry an `attemptId`, sent in the callback URL; callbacks and the placement write require attempt ownership and a compatible SID. Stale writes are ignored and the transfer answers `retry_later`. Tests failed first (delayed old callback, wrong or missing attempt, stale placement over a newer claim). Ignored writes are not logged (no logger in `CallDeps`).
- S1: the press-1 handler reads the call again after the bounded write; `scheduled` is accepted only with an emergency record and the senior's own Twilio id. Two tests failed first.
- Outside this workstream, for the owner: `services/api/src/views.ts` and `apps/web` treat a `completed` call as reached, so they will show a `stream_dropped` call as reached; and Call Now has no `stream_dropped` wording.

## Review round 2 and fixes
- B2 rework: one `start` per socket; no slot is taken, and nothing is written, if the socket ended before the slot write decided; the end reason (stop vs drop) is carried through admission; the ending is written with `conversation.stream` (slot number, new optional field in `model.ts`), so a reconnect records its own drop, a Twilio `stop` stays `resident`, and an older stream's late finish never replaces a newer stream's ending. Six tests failed against the previous `session.ts` (checked by reverting it).
- Callback lookup: legs are found by recipient plus attempt id, so a recipient whose number changed between attempts (two legs) gets the new leg's callback recorded. The route logs `stale` for a callback that matches no leg of its attempt. Failing first.
- Known gap: a stale placement write is not logged (`CallDeps` has no logger).

## Review round 3 and fixes
- Blocker 1 (after-stream not bound to a stream): the URL telephony renders carries `&stream=N` (signed by Twilio with the rest of the URL); `handlePostStreamTwiml(deps, ids, N)` uses only an ending with `stream >= N`, polls up to ten times 200 ms apart when it is missing (`deps.sleep` injectable), then treats a missing ending as a drop. Older URLs and endings without `stream` keep the old behaviour. Failing first: stamped URL, wait-then-use, never-arrives reconnect, initial URL.
- Blocker 2 (stale finish): staleness is decided inside the store write before anything is written; a stale finish changes no conversation field, transcript or `analysisPending`, requests no analysis and makes no no-response case; the case id is attached only while no later stream has ended. Its own recording (named `-sN.wav`) and the breaker report are still done. Failing first: both late-finish tests.
- Left as it is: if a no-response case was made and a newer stream then ended, the case exists but is not attached to the call.

## Round 4: connection attempt lifecycle (ADR 0008, implemented)
- Telephony reserves and counts a connection attempt (`call.connection`) before every `<Connect>`, initial and reconnect; the id travels as a `<Stream>` parameter (`attemptId`) and in the signed after-stream URL (`attempt=`). The unreleased `&stream=N` is removed.
- Gateway admits only the current attempt, once. A finish by an attempt that is no longer current writes nothing and raises no alert. The right to raise the silence alert is claimed in the write that records the ending. The case id is derived from call and attempt.
- After-stream decides only from its own attempt's ending, waits within an elapsed-time deadline (one step for an attempt the gateway never admitted), and counts every connection toward `MAX_STREAMS`, so a connection that never arrives ends in the apology and retry.
- Failing first (against 3383e3e): the loop reproduction (five connects, no apology), the cross-talk reproduction, and the superseded-finish reproduction (the older stream overwrote the conversation).
- Follow-ups for the owner: analyzer I4 duplicate-case risk (ADR 0008, silence alerts); `services/api` and `apps/web` treat `completed` as reached and have no `stream_dropped` wording (Workstream C).

## Round 5: single-transaction after-stream decision (see ADR 0008, Round 5)
- Blocker, S1, S3, S4 done; 15 tests added in `services/telephony/test/connectionAttempts.test.ts` (14 failed against 506c360, all pass now).
## Round 6
- S2 done (owner-approved, additive): `Store.createCaseIfAbsent` (types/memory/firestore), `signalKey` in `persistImpactSignals`, `StoredCase.signalKeys`. Tests: `packages/store/test/signalKey.test.ts`, `services/voice-gateway/test/noResponse.test.ts`.
- Blocker: a timeout defers (`Pause` + signed `Redirect`, `&deferred=1..2`) instead of hanging up; emergency on any read or in the transaction gives the conference.
- S1: `connection.priorEnding` fingerprint replaces the `reservedAt` clock comparison. Stale breaker, late enqueue, and staff refusal (fail the call, release the line) tested; staff cooldown slot in `services/api` is a Workstream C / owner follow-up.

## Round 7
- Emergency observed anywhere (read or transaction callback) is kept in handler state and wins over a stalled or failed commit; rejected reads/transactions defer instead of 500. Route tests in `services/telephony/test/app.test.ts`.
- S2 keyed persistence: key checked across all the resident's cases (closed too); a case closed under the transaction gets a new keyed case; the change always names an existing case.

## Round 8: atomic signal ownership (implemented)
- `signalClaims/{sha256(orgId|residentId|source|callId|attemptId)}` plus `Store.applyKeyedSignal`: claim, case and outbox entries commit in one transaction; a replay writes nothing and returns the stored case and entries. Equality-only queries (`open`, then `in_progress`), so no index and no `firestore.indexes.json` change.
- Removed `StoredCase.signalKeys`, `persistKeyed`, `createCaseIfAbsent`, `derivedIds`. Added `Store.getSignalClaim`, `silenceClaimFor`, `buildSignalClaimId`.
- Gateway `flag` takes `claim`; the analyzer's silence backstop uses the same claim; after-stream has `onDiagnostic` (`timeout` versus `store_error`).
- **Not exercised:** the Firestore implementation (no emulator run). Follow-up: an emulator-gated contract test.

## Round 9
- Analyzer backstop now skips evidence dedup (B1); diagnostics and silence-path logs carry a code only, `queue_error` added (B2); replay dispatch uses stored attempt counts (S1); shared open-case tie-breaker `chooseOpenCase` with 5 equality-only candidates in both stores (N1). Details in ADR 0008, "Round 9 amendments".

## Round 10
- `errorCode` is a closed allow-list (two identical copies, same test table); the retry is split into `retry_prepare` (store) and `retry_enqueue` (queue); memory ordering matches Firestore's byte order of document ids; open-case policy documented as the oldest among the first 5 candidates. Follow-up for the owner: older `err.message` logs outside these paths.

## Round 11
- `errorCode` cannot throw (try/catch, `unknown`); a late `retry_prepare` still queues the retry once; store wording for a `retry_prepare` failure; ADR recovery paragraph matches the code-only payload.

## Known limitations and deferred
- A transfer task that dies after Twilio accepted a call and before the call id is written can still ring that leg twice. Delivery stays at-least-once. `placeCall` timeout reconciliation remains deferred.
- Status callbacks are best effort. A lost callback leaves a leg at its last outcome.
- Not done, needs the owner or another owner's files:
  - `apps/web/src/callNow.ts` has no wording for `stream_dropped` (it shows the generic "Call ended after…").
  - No analyzer test pins "`stream_dropped` produces no I4 detection" (analyzer is outside A's ownership; asked-first rule).
  - `README.md`, `docs/CONSENT_AND_PRIVACY.md` and `AGENTS.md` are not updated (orchestrator). The README's Firestore schema section should mention `conversation.endedBy = stream_dropped` and the new `EmergencyLeg` fields.
  - Gateway-side stream signature verification (see above).
  - Independent review (AGENTS.md section 6) for A1, A2, A4–A7 has not been done.
- Not verified against real Twilio: whether `stop` precedes a hang-up close, and the exact callback `CallStatus` values for alert calls. Both follow Twilio's documented values and need one approved real call to confirm.

## Resume
1. Read `AGENTS.md`, this file, `docs/adr/0006-*`, then `git log` and `git status` on `t3/twilio-voice-hardening`.
2. `npm ci --ignore-scripts && npm run check && npm run build`.
3. Review the diff with `git diff 01fd88d..HEAD`, then integrate into `faheem` (owner).
