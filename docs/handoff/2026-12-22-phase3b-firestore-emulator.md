# Handoff: Phase 3B, Firestore emulator verification (2026-12-22)

- Branch: `t3/phase3b-firestore-emulator` (worktree `/home/nitecry7/.t3/worktrees/KopiChat/t3-phase3b-firestore-em-cb9d2d6c9f0133ad`)
- Base commit: `d0a5297` (integrated `faheem`, Phase 3A)
- Commits: see `git log d0a5297..HEAD` (the pin commit `3170ccf`, then the tests commit, then the docs commit). Nothing pushed.
- Plan followed: [firestore-emulator-plan.md](../verification/firestore-emulator-plan.md), results in its section 9.
- No product code changed (`packages/store/src`, `services/*/src` untouched). No product bug found.

## How to run

```
PATH=/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH npm run test:emulator         # whole suite, Firestore + Auth emulators
PATH=/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH npm run test:emulator:store   # contract + contention + after-stream only (~70 s)
npm run build   # needed once before test:emulator: the infra-script tests import dist/
```
`firebase-tools` is pinned at exactly 16.0.1 (devDependency) and needs Java 25; the system `java` is deliberately left on 21, so the Java 25 `PATH` prefix is per command. The first run downloads the emulator jar. The npm scripts were not changed to select a JDK.

## Safety

- Guard: `packages/store/test/emulator/emulatorDb.ts` `assertEmulatorOnly`, applied before the first request or child process. It refuses unless `FIRESTORE_EMULATOR_HOST` is `127.0.0.1`, `localhost` or `[::1]` with a port; the project id matches exactly `/^demo-[a-z0-9-]+$/`; `FIREBASE_AUTH_EMULATOR_HOST` is local when set (and required to be set when the test uses Auth); `GOOGLE_CLOUD_PROJECT` and `GCLOUD_PROJECT`, when set, match the same pattern; and `FIREBASE_CONFIG`, when set, is JSON whose `projectId` matches it (a file path is refused, not followed). Unit-tested in `emulatorDb.test.ts` (no emulator needed), including prefix-only, suffix, case, punctuation, trailing-newline, path and wrong-key cases.
- App reuse: every test connection goes through `getEmulatorApp` (`emulatorDb.ts`): a dedicated app named `kopichat-emulator-<project>-<client>`, created with `initializeApp({ projectId }, name)`; an existing app of that name is reused only after its `options.projectId` is checked, and the default app and other apps are never used. `store.contract.test.ts` and `migrateOrganizations.test.ts` use it too (the contract no longer takes `getApps()[0]`).
- Child processes: `migrateOrganizations.test.ts` calls the guard (with Auth required) in `beforeAll`, before the Firestore and Auth `DELETE` requests, and spawns the infra scripts with `emulatorChildEnv`: only `FIRESTORE_EMULATOR_HOST`, `FIREBASE_AUTH_EMULATOR_HOST`, and `GOOGLE_CLOUD_PROJECT`/`GCLOUD_PROJECT` set to `demo-kopichat-migration`. Nothing else of the parent environment (credentials, other project variables) is forwarded. Shown: with a remote `FIREBASE_AUTH_EMULATOR_HOST` the suite refuses in `beforeAll` and sends nothing.
- Every connection in the tests uses a `demo-kopichat*` project id. The `server.ts` files that call `initializeApp()` with no project are imported by no test. `kopichat-cfb13` appears only in docs. No test uses Auth except the existing migration test. No credential file was read; no `test-phases/*` or `infra/*` was run by me.
- Note: the existing migration test (part of `npm test` under the emulator) spawns `infra/*.mjs` scripts as child processes, pointed at the emulator and `demo-kopichat-migration`. That is the existing baseline behaviour, not new.

## Counts

| Run | Result |
| --- | --- |
| Baseline 1, `npm run test:emulator` unchanged, no `dist/` | 16 failed, 1811 passed (1827). 10 in `migrateOrganizations.test.ts` (infra scripts import `packages/*/dist`, not built yet), 6 in `voice-gateway/test/app.test.ts` |
| Baseline 2, after `npm run build` | 6 failed, 1821 passed (1827). The 6 are all `voice-gateway/test/app.test.ts` ("Unexpected server response: 400" from the WebSocket upgrade) |
| `voice-gateway` file alone, no emulator | the same 6 fail. **Correction (orchestrator):** they are not pre-existing on `faheem` (`d0a5297` passes all 7). Installing `firebase-tools` (which needs `ws ^8.23.0`) raised the hoisted `ws` from 8.22.0 to 8.23.4. `ws` 8.23 compares `Sec-WebSocket-Version` as a string, while `@fastify/websocket` 11.3.1 `injectWS` sends the number `13`, so the test-only injected handshake got 400. Real HTTP upgrades send strings and are unaffected. Fixed by updating `@fastify/websocket` to 11.3.8 within the existing `^11.3.1` range (lockfile only), whose `injectWS` sends `'13'` |
| Final `npm run test:emulator` | 6 failed (the same 6), 1855 passed (1861); 115 of 116 files pass |
| Final `npm run test:emulator:store` | 4 files, 80 passed, 0 failed (~71 s) |
| Final `npm run check` (no emulator) | typecheck clean; 6 failed (the same 6), 1797 passed, 58 skipped (1861) |
| After the `@fastify/websocket` 11.3.8 lockfile fix, `npm run check` | 113 files passed, 3 skipped; 1803 passed, 0 failed, 58 skipped (1861). `npm run build` clean |
| `npm run build`, `git diff --check` | clean |
| After review round 1 (this change), `npm run check` | typecheck clean; 113 files passed, 4 skipped; 1808 passed, 0 failed, 64 skipped (1872) |
| After review round 1, `npm run test:emulator` | 117 files passed; 1872 passed, 0 failed |
| After review round 1, `npm run test:emulator:store` | 5 files; 91 passed, 0 failed |

Skipped in `npm run check`: 36 before (README figure), 58 now. The 22 new gated tests are 10 shared contract tests run on `FirestoreStore`, 7 in `contention.emulator.test.ts` and 5 in `afterStream.emulator.test.ts`.

## Scenarios

| # | Scenario | Where | How |
| --- | --- | --- | --- |
| 1 | N concurrent calls for one silence claim: one claim, one case change, one set of outbox entries | contract `applies one signal once however many callers race for its claim` (8 callers, both stores); `contention.emulator.test.ts` (8 callers x 4 rounds) | exactly one non-replayed result, one case, one detection, claim `outboxIds` equal the stored entries |
| 2 | Claim, case and outbox committed together; replay returns stored ids and writes nothing | contract `commits the claim, the case and the entries together...`; `replays a racing claim after its case closed...` (emulator) | replay does not call `compose`, case and outbox are byte-equal before and after, a different `newCaseId` is never created |
| 3 | Existing outbox id skipped, not aborted, not duplicated | contract `skips an outbox entry that already exists...` | the planted `sent` entry in another case is unchanged, the other entry is created, the claim lists both, one document per id |
| 4 | Case closes during the transaction | contract `opens a new case instead of joining one that is closed`, `joins an in-progress case only when no open one exists`; emulator `describe('a case close and a signal, in a chosen order')` (deterministic), then `serialises a case close against signals arriving` (randomized, supplementary) | Deterministic, using a transaction hook (`interleave.ts`) that stops `applyKeyedSignal` after a chosen read: (a) stopped after it read the open case, a second client's close is issued, the transaction is released: the signal merges into the case, the case ends `closed` with both detections, one case in all; (b) stopped after the claim read, before the case query, the close commits at once, release: the signal opens a new case and the closed case keeps only its own detection. Randomized: `mutateCase(close)` against 4 signals, 6 rounds: the close is never overwritten, every signal is in exactly one case. The emulator holds a write to a document behind a transaction that has read it (pessimistic locking: in (a) the close finished only after the release), so the close in (a) commits after the merge, not between the read and the write |
| 5 | After-stream decision vs competing updates, emergency precedence | `services/telephony/test/emulator/afterStream.emulator.test.ts` (real `handlePostStreamTwiml` on `FirestoreStore`, telephony fixtures) + contract `applies concurrent updates of one call one after the other` | Deterministic: the handler's first `getCall` is held after it returns a call without an emergency, a second client commits the emergency, the handler is released: the answer is a conference, the emergency is stored, and the connection, conversation and stream count are unchanged (no successor reserved). Randomized and supplementary: repeated identical requests reserve one successor and all get that attempt; emergency written with delays 0 to 160 ms: 3 rounds conference, 5 rounds reconnect-then-emergency, the emergency is never lost and every later request is bridged; an emergency on the record is never followed by a reservation; emergency racing the failure record at the stream cap |
| 6 | Candidate selection and ordering | contract `chooses among the first five candidate ids of status open` and `... of status in_progress` (ids `9 A B C D` window, `E`, `F`, `a`, plus other rule, other resident, closed, and for `open` an older in-progress case); emulator query-level `reads up to five candidates... in __name__ byte order` (includes `é`, `_x`) | the same expected case on `MemoryStore` and `FirestoreStore` (parity). The expected winner `D` is the 5th id by byte order, hard-coded; `C` (the winner if the window were 4) and `E` (6th id, older than `D`, the winner if it were 6) make both a limit of 4 and of 6 fail; the query test lists the five and ten ids literally |
| 7 | A failed transaction leaves no partial state | contract `writes nothing when composing fails...`, `aborts as a whole when the new case id is already taken` (both fail before any write is staged); emulator `rollback.emulator.test.ts` (fails after staging) | (a) an injected failure on the second outbox `create`, after the case, the claim and the first entry were staged; (b) two composed entries with one id, so the server refuses the commit. In both: no case, claim or outbox document exists, and the same signal then applies cleanly. The contention tests also require the two expected outbox ids (spelled out from the claim id), not just equal lists |

Extra: contract `keeps every signal when distinct signals merge into one open case at the same time` (parity); emulator `puts each of 6 distinct signals in exactly one case when no case exists yet`; and a negative control (`UnsafeStore`, same operation without a transaction) that the invariants must catch, which shows the suite can see a race.

## Findings (observed, not product bugs)

- With 6 distinct signals racing and no case yet, 4 of 4 rounds produced a single case. ADR 0008 does not rely on that (phantom reads) and the tests assert only "each signal in exactly one case", so the single-case result is an observation about the emulator, not a guarantee.
- The emulator serialises a writer behind a transaction that has read the document (a second client's write waited until the first transaction was released, observed), so a write cannot be committed between a transaction's read and its commit there. Production's locking is assumed to be similar for server SDKs but was not verified.
- Contention is slow on the emulator: 8 callers on one claim took about 3 to 4 s, 10 updates of one call document about 3.5 s. No transaction was rejected as aborted in any run, but the retry budget under real Firestore load is not known. The contention contract tests carry a 60 s timeout for that reason.
- The default vitest 5 s timeout was hit once in a first draft before the timeouts were raised (not a failure of the store).

## Failing-first evidence

The product code already implements these behaviours, so most new tests passed on first run (no product-first failure). To show they can fail, each was run against a temporary mutation that was reverted (`git status` shows no change under `packages/store/src` or `services/*/src`):
- First round: a deliberately wrong expectation in 4 contract tests and 1 telephony test gave 9 failures; restored, green.
- Candidate limit (review round): `OPEN_CASE_CANDIDATES` set to 4 failed both new limit tests on both stores (4 failures, `expected 'C' to be 'D'`); set to 6 failed the same 4 (`expected 'E' to be 'D'`).
- Rollback after staging: with the case `create` moved out of the transaction (`void caseRef.create(...)`), both `rollback.emulator.test.ts` tests failed (a case document was left behind).
- Guard: with the project-id check weakened to `includes('demo-')`, the new exact-match unit test failed (1 of 6); restored, 6 of 6. The migration suite with a remote `FIREBASE_AUTH_EMULATOR_HOST` refuses in `beforeAll` before any request.
- Not shown failing first: the two deterministic interleavings (scenarios 4 and 5) passed on first run. No product mutation was made for them; the negative control (`UnsafeStore`) still shows that the suite can see a race.

## Emulator limitations

- **Indexes:** the emulator does not enforce composite indexes, so a missing index (for example for the `cases` equality query) would not fail here. **Production index verification was not done and is not claimed.** The plan's section 3 and step I1 remain open and need owner approval.
- **Contention fidelity:** the emulator's locking, retry counts, timeouts and latency are not production's. Two orderings are now forced deterministically (scenarios 4 and 5, by gating a read); the remaining contention tests race repeatedly and assert invariants, so a pass shows no violation in the interleavings that occurred.
- **Timing:** latency under contention is far above production's; the tests rely on invariants, not on timing.
- `singleProjectMode` is true in `firebase.json`; per-file project ids (`demo-kopichat-contention`, `demo-kopichat-afterstream`) worked alongside the default one.

## Verified versus assumed

Verified (run): everything in the Scenarios table passes on the emulator; the guard rejects non-local hosts and real project ids; both stores agree on candidate selection and ordering; the 6 voice-gateway failures came from this branch's `ws` upgrade and are fixed (see Counts).
Assumed: behaviour on real Firestore (indexes, retry exhaustion, lock fairness); that the emulator's `__name__` ordering equals production's (documented for Firestore in `signalClaims.ts`, matched by the emulator here).

## Next steps

1. Independent re-review of the diff (AGENTS.md section 6). The first review's findings (guard strength, migration-test guard, deterministic interleavings, rollback after staging, five-item limit) are addressed in the commit after `a2f7cf5`.
2. Owner-approved, non-production Firestore run for index verification (plan section 3, step I1) and a controlled contention run.
3. Done: the 6 `voice-gateway/test/app.test.ts` failures are fixed by the `@fastify/websocket` 11.3.8 lockfile update (see Counts). Re-run `npm run test:emulator` after merge to confirm the combined count.
4. Correct the "no emulator suite" wording in the Phase 2 handoff and ADR 0008:264, and update the test counts in the README table (see plan section 0).

## Resume instructions

Read `AGENTS.md`, this file, `git log d0a5297..HEAD`, `git status`. `npm ci`, `npm run build`, then `npm run check` (no known failures: 1808 passed, 64 emulator-gated skipped) and the emulator commands above with the Java 25 `PATH` prefix (`test:emulator` 1872 passed, `test:emulator:store` 91 passed). Do not push or merge without owner approval.
