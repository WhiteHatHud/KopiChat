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

- Guard: `packages/store/test/emulator/emulatorDb.ts` `assertEmulatorOnly`. It refuses unless `FIRESTORE_EMULATOR_HOST` is `127.0.0.1`, `localhost` or `[::1]` with a port, the project id matches `demo-*`, `FIREBASE_AUTH_EMULATOR_HOST` (if set) is local, and `GOOGLE_CLOUD_PROJECT`, `GCLOUD_PROJECT`, `FIREBASE_CONFIG` (if set) name a `demo-` project. Unit-tested in `emulatorDb.test.ts` (runs without an emulator). Every emulator test opens Firestore through it, including the existing contract suite, which now calls it (`store.contract.test.ts`, the firestore factory).
- Every connection in the tests: `initializeApp({ projectId: 'demo-kopichat*' })` in `emulatorDb.ts` and `store.contract.test.ts`, and `services/api/test/migrateOrganizations.test.ts:40` (existing, project `demo-kopichat-migration`). The `server.ts` files that call `initializeApp()` with no project are imported by no test. `kopichat-cfb13` appears only in docs. No test uses Auth except the existing migration test. No credential file was read; no `test-phases/*` or `infra/*` was run by me.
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

Skipped in `npm run check`: 36 before (README figure), 58 now. The 22 new gated tests are 10 shared contract tests run on `FirestoreStore`, 7 in `contention.emulator.test.ts` and 5 in `afterStream.emulator.test.ts`.

## Scenarios

| # | Scenario | Where | How |
| --- | --- | --- | --- |
| 1 | N concurrent calls for one silence claim: one claim, one case change, one set of outbox entries | contract `applies one signal once however many callers race for its claim` (8 callers, both stores); `contention.emulator.test.ts` (8 callers x 4 rounds) | exactly one non-replayed result, one case, one detection, claim `outboxIds` equal the stored entries |
| 2 | Claim, case and outbox committed together; replay returns stored ids and writes nothing | contract `commits the claim, the case and the entries together...`; `replays a racing claim after its case closed...` (emulator) | replay does not call `compose`, case and outbox are byte-equal before and after, a different `newCaseId` is never created |
| 3 | Existing outbox id skipped, not aborted, not duplicated | contract `skips an outbox entry that already exists...` | the planted `sent` entry in another case is unchanged, the other entry is created, the claim lists both, one document per id |
| 4 | Case closes during the transaction | contract `opens a new case instead of joining one that is closed`, `joins an in-progress case only when no open one exists`; emulator `serialises a case close against signals arriving` | race of `mutateCase(close)` against 4 signals, 6 rounds: the close is never overwritten, every signal is in exactly one case, a closed case holds only signals whose claims name it. The race went both ways: 4 signals merged before the close, 20 opened a new case |
| 5 | After-stream decision vs competing updates, emergency precedence | `services/telephony/test/emulator/afterStream.emulator.test.ts` (real `handlePostStreamTwiml` on `FirestoreStore`, telephony fixtures) + contract `applies concurrent updates of one call one after the other` | repeated identical requests reserve one successor and all get that attempt; emergency written with delays 0 to 160 ms: 3 rounds conference, 5 rounds reconnect-then-emergency, the emergency is never lost and every later request is bridged; an emergency on the record is never followed by a reservation; emergency racing the failure record at the stream cap |
| 6 | Candidate selection and ordering | contract `chooses among the first five candidate ids per status...` (8 open candidates, ids `a E F D B A 9 C`, plus other rule, other resident, closed, in-progress); emulator query-level `reads up to five candidates... in __name__ byte order` (includes `é`, `_x`) | the same expected case on `MemoryStore` and `FirestoreStore` (parity) |
| 7 | A failed transaction leaves no partial state | contract `writes nothing when composing fails...`, `aborts as a whole when the new case id is already taken` | no claim, case or entry; the same signal then applies cleanly |

Extra: contract `keeps every signal when distinct signals merge into one open case at the same time` (parity); emulator `puts each of 6 distinct signals in exactly one case when no case exists yet`; and a negative control (`UnsafeStore`, same operation without a transaction) that the invariants must catch, which shows the suite can see a race.

## Findings (observed, not product bugs)

- With 6 distinct signals racing and no case yet, 4 of 4 rounds produced a single case. ADR 0008 does not rely on that (phantom reads) and the tests assert only "each signal in exactly one case", so the single-case result is an observation about the emulator, not a guarantee.
- Contention is slow on the emulator: 8 callers on one claim took about 3 to 4 s, 10 updates of one call document about 3.5 s. No transaction was rejected as aborted in any run, but the retry budget under real Firestore load is not known. The contention contract tests carry a 60 s timeout for that reason.
- The default vitest 5 s timeout was hit once in a first draft before the timeouts were raised (not a failure of the store).

## Failing-first evidence

The product code already implements these behaviours, so the new tests passed on first run (no product-first failure to show). To show they can fail (plan section 2): with a deliberately wrong expectation in 4 contract tests (race count 2, `sent` for a pending entry, `updated` for a new case, wrong candidate `E`) and 1 telephony test (`attempts: 3`), a run produced 9 failures (4 on each store plus the telephony one), then the expectations were restored and the suites went green. Separately, the negative control (`UnsafeStore`) demonstrably loses or doubles signals without a transaction.

## Emulator limitations

- **Indexes:** the emulator does not enforce composite indexes, so a missing index (for example for the `cases` equality query) would not fail here. **Production index verification was not done and is not claimed.** The plan's section 3 and step I1 remain open and need owner approval.
- **Contention fidelity:** the emulator's locking, retry counts, timeouts and latency are not production's. Interleavings cannot be forced, so tests race repeatedly and assert invariants. A pass shows no violation in the interleavings that occurred.
- **Timing:** latency under contention is far above production's; the tests rely on invariants, not on timing.
- `singleProjectMode` is true in `firebase.json`; per-file project ids (`demo-kopichat-contention`, `demo-kopichat-afterstream`) worked alongside the default one.

## Verified versus assumed

Verified (run): everything in the Scenarios table passes on the emulator; the guard rejects non-local hosts and real project ids; both stores agree on candidate selection and ordering; the 6 voice-gateway failures came from this branch's `ws` upgrade and are fixed (see Counts).
Assumed: behaviour on real Firestore (indexes, retry exhaustion, lock fairness); that the emulator's `__name__` ordering equals production's (documented for Firestore in `signalClaims.ts`, matched by the emulator here).

## Next steps

1. Independent review of the diff (AGENTS.md section 6): telephony decision and alert routing tests.
2. Owner-approved, non-production Firestore run for index verification (plan section 3, step I1) and a controlled contention run.
3. Done: the 6 `voice-gateway/test/app.test.ts` failures are fixed by the `@fastify/websocket` 11.3.8 lockfile update (see Counts). Re-run `npm run test:emulator` after merge to confirm the combined count.
4. Correct the "no emulator suite" wording in the Phase 2 handoff and ADR 0008:264, and update the test counts in the README table (see plan section 0).

## Resume instructions

Read `AGENTS.md`, this file, `git log d0a5297..HEAD`, `git status`. `npm ci`, `npm run build`, then `npm run check` (6 known failures) and the emulator commands above with the Java 25 `PATH` prefix. Do not push or merge without owner approval.
