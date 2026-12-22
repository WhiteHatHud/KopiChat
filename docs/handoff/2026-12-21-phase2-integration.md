# Handoff: Phase 2 integration into `faheem` (2026-12-21)

## Branch and commits

- Branch: local `faheem` in the main checkout. **Not pushed**: `origin/faheem` is at `01fd88d`, the pre-integration base.
- Base before integration: `01fd88d` (Phase 2 plan).
- Integration steps, all approved by the owner on 2026-12-21:
  1. Fast-forward to `e625a27`, the Workstream C proposal, so the proposal is preserved.
  2. `929746d`: merge Workstream A, `t3/twilio-voice-hardening` at `b440914`.
  3. `bd7537e`: merge Workstream B, `t3/sendgrid-notifier-hardening` at `b3bc325`. Git auto-merged `packages/store/src/{types,memory,firestore}.ts`: A added `applyKeyedSignal` and `getSignalClaim`, and B added `listFailedOutbox`. There were no conflicts.
  4. A docs commit on top: README, CONSENT_AND_PRIVACY, the AGENTS.md ADR table, the Workstream C update, and this handoff.

## What changed

**Workstream A: Twilio voice.** Implemented by `claude-sonnet-5-5`, reviewed by `gpt-6.2-sol` over 11 rounds. Details are in [the handoff](2026-12-21-twilio-voice-hardening.md), [ADR 0006](../adr/0006-stream-end-reasons-and-emergency-leg-outcomes.md) and [ADR 0008](../adr/0008-connection-attempt-lifecycle.md).
- **Stream endings.** The new ending `stream_dropped` is classified as a service fault.
- **Emergency legs.** Each emergency leg records its outcome per attempt. Answered and acknowledged are recorded separately.
- **Connection attempts.** Each attempt has a unique id, and attempts are reserved durably. Superseded operations are rejected. The after-stream decision is made in one transaction, with emergency precedence, a deadline, and bounded deferral.
- **Silence signals.** Ownership is atomic through `signalClaims`. Resolving or creating the case, claiming the signal, and writing its outbox entries happen in one transaction. The gateway and the analyzer backstop share one claim.
- **Logs.** The changed paths log codes from an allow-list only.

**Workstream B: SendGrid and notifier.** Implemented by `gpt-6-luna`, reviewed by `claude-sonnet-5-5`. Details are in [the handoff](2026-12-21-sendgrid-notifier-hardening.md) and [ADR 0007](../adr/0007-provider-auth-failures-and-recovery.md).
- **Auth failures.** A 401 or 403 is a permanent `provider_auth` failure.
- **Recovery.** Recovery is operator-reviewed and protected by OIDC: `GET /tasks/auth-recovery/review` and `POST /tasks/auth-recovery/apply`.
  - It covers entries up to `AUTH_RECOVERY_MAX_AGE_MIN` old (default 60).
  - The case must still be relevant.
  - Emergency and stale entries need explicit confirmation.
- **Email subjects.** Line breaks are removed from SendGrid subjects.

## Test results (combined, local `faheem` at the merge `bd7537e`)

- `npm run check`: 111 test files passed and 1 skipped; **1,742 tests passed and 36 skipped**. The 36 skipped tests are gated on the Firestore emulator and were also skipped at the Phase 1 baseline of 1,477.
- `npm run build`: passes.
- `npm run build -w @kopichat/web`: passes, with the existing warning for a chunk over 500 kB.
- These are not real provider tests. All tests use mocked providers and the in-memory store. No calls, SMS or emails were sent, nothing was deployed, and no Firebase records were touched.

## Outstanding requirements before live deployment

1. **Firestore transaction verification.**
   - The Firestore implementations of `applyKeyedSignal` and of the after-stream decision transaction are typechecked and reviewed, but have never run. Correction (2026-12-22): an emulator-gated suite does exist (`npm run test:emulator`, `services/api/test/store.contract.test.ts`), but it has no cases for these transactions, and no emulator was run in Phase 2.
   - Verify them against the emulator or a non-production project. Cover:
     - concurrent writers of the same claim;
     - a case closed under the transaction;
     - an outbox id that already exists;
     - candidate-case ordering;
     - that the equality-only queries need no composite index. This is an assumption in ADR 0008.
2. **Twilio WebSocket upgrade signature verification.**
   - Not implemented. Twilio does not document which URL form it signs for `wss`.
   - Recommendation: a report-only mode first, confirmed by one real call the owner approves, then enforcement.

Both requirements are also listed in the README under "What To Do Next", step 0.

Plans for closing them (proposed, not yet run; each step that touches a real service needs separate owner approval):

- [Firestore emulator verification plan](../verification/firestore-emulator-plan.md), for requirement 1.
- [Provider verification plan](../verification/provider-verification-plan.md), for requirement 2 and the other provider behaviour the ADRs record as unobserved.

## Remaining limitations

- **Alert delivery** is at least once and best effort; it is not exactly once. A signal is applied to at most one case for each claim.
- **Candidate cases.** Only the oldest of the first 5 candidate case ids per status (open first) is considered, which is not necessarily the oldest open case. Unkeyed writers can still open two cases of one rule, as before Phase 2.
- **Late retries.** A late retry after an after-stream timeout makes one enqueue attempt. If that attempt fails it is not logged; the earlier timeout is the only record.
- **Older logs.** Some older gateway and analyzer log lines still include error message text, for example `services/analyzer/src/worker.ts:229`. This is a follow-up.
- **Analyzer duplicate cases.** The analyzer can still create a duplicate case outside the silence path. An owner follow-up is needed.
- **Stale placement writes** in telephony are not logged, because there is no logger in `CallDeps`.
- **Workstream B test gaps.** There are no tests for the 200-id cap, invalid `staleOverrideIds`, or `truncated`. Per-channel withdrawn-sharing is pinned through the worker for SMS only.

## Decisions made

- D1 to D4 are as in [the Phase 2 plan](2026-12-21-phase2-plan.md).
- The owner approved the shared connection-attempt lifecycle (ADR 0008).
- The owner approved atomic signal ownership with a canonical claim, and required that merging into an existing open case is kept.
- The orchestrator's design-review amendments:
  - no new composite index;
  - every read before any write;
  - existing outbox entries are skipped, not created again;
  - a defined failure path;
  - the claim is identified by a marker, not by text;
  - gateway and analyzer derive the same claim id.

## Next steps

1. Owner: decide when to push `faheem`. Pushing is not done here.
2. Close the two outstanding verifications above, with owner approval, before any deployment or live test.
3. Workstream C: see [the proposal](2026-12-21-workstream-c-call-outcome-consistency.md). Agree ownership with the API and web owners first.

## Resume instructions

Read `AGENTS.md`, then this file, then run `git log --oneline -8 faheem` and `git status` in the main checkout. Re-verify with `npm ci --ignore-scripts && npm run check && npm run build && npm run build -w @kopichat/web`. The expected result is 1,742 passed and 36 skipped. Do not run `test-phases/*`, `infra/*` or deploys.
