# Plan: Firestore emulator verification of the Phase 2 transactions

- Status: proposed. This is a plan only. Nothing here has been run, and no code was changed.
- Date: 2026-12-21
- Base: `fad9b75` (integrated `faheem`)
- Closes: requirement 1 in [the Phase 2 handoff](../handoff/2026-12-21-phase2-integration.md#outstanding-requirements-before-live-deployment) and step 0 in the [README](../../README.md#what-to-do-next-actionable-checklist-for-collaborators--agy)
- Companion: [provider verification plan](provider-verification-plan.md) (real Twilio, SendGrid and WebSocket checks)
- Rules this plan follows: `AGENTS.md` sections 2, 4, 5, 6 and 10, and the "Local by default" safety rules.

Citation convention: `file:line` at base `fad9b75`. Every claim is marked **verified** (read in the repo) or **assumed** (not checkable offline, or an expectation about Firestore, the emulator or a tool). A step that touches a real service is marked **REQUIRES SEPARATE OWNER APPROVAL**. Every other step is local: an emulator on localhost with the demo project id, no network, no credentials.

## 0. Findings that change the brief

These contradict wording in the handoff, ADR 0008 and the task brief. The plan follows the repo, not the wording.

1. **An emulator suite already exists.** The handoff says "The repo has no emulator suite" (`docs/handoff/2026-12-21-phase2-integration.md:40`), and ADR 0008 says the same (`docs/adr/0008-connection-attempt-lifecycle.md:264`). Both are wrong, or at best mean "no emulator tests for Phase 2". **Verified:**
   - `firebase.json` has an `emulators` block (`firebase.json:26-30`).
   - `package.json` has a `test:emulator` script (`package.json:18`).
   - `services/api/test/store.contract.test.ts` runs one `contract()` suite against `MemoryStore`, and against `FirestoreStore` when `FIRESTORE_EMULATOR_HOST` is set (`store.contract.test.ts:60`, `:422-440`).
   - `migrateOrganizations.test.ts` is gated the same way (`:11-12`, `:30`).
   - What is missing is coverage of the Phase 2 methods, not the harness. This plan does not edit those two sentences. The owner should decide whether to correct them.
2. **ADR 0008 section 2 is stale about the candidate limit.** It says `limit 1` (`docs/adr/0008-connection-attempt-lifecycle.md:207`). The code reads up to 5 per status: `.limit(OPEN_CASE_CANDIDATES)` (`packages/store/src/firestore.ts:193`), with `OPEN_CASE_CANDIDATES = 5` (`packages/store/src/signalClaims.ts:32`). The Round 9 amendment agrees with the code (ADR 0008:279). The matrix below tests the code.
3. **`firebase-tools` is not a dependency.** `npm run test:emulator` calls a `firebase` binary (`package.json:18`), but there is no `firebase-tools` entry in `package-lock.json` (grep count 0, **verified**). The root `firebase` dependency (`package.json:34`) is the client SDK, not the CLI. The binary must come from a global install. The Firestore emulator also needs a JDK (**assumed**: standard emulator requirement, not checked offline).
4. **The emulator does not enforce composite indexes** (**assumed**, from the brief and Firebase documentation; not checked offline). The index question therefore cannot be closed by any emulator test. See section 3.

## 1. Setup

### 1.1 What exists today (verified)

| Item | Today | Source |
| --- | --- | --- |
| `emulators` block | `firestore` on 8080, `auth` on 9099, `singleProjectMode: true` | `firebase.json:26-30` |
| npm script | `firebase emulators:exec --only firestore,auth --project demo-kopichat "npm test"` | `package.json:18` |
| Project id | `demo-kopichat` (the `demo-` prefix is what keeps the emulator offline, **assumed** from Firebase documentation) | `package.json:18`, `store.contract.test.ts:428,437` |
| Rules | deny everything. Server SDKs bypass them, so the emulator exercises the Admin path the services use | `firestore.rules:5-10` |
| Gate | `describe.skipIf(!emulator)` on `FIRESTORE_EMULATOR_HOST` | `store.contract.test.ts:422-423` |
| `ignoreUndefinedProperties` | set by the contract test's factory, as `FirestoreStore` requires | `store.contract.test.ts:428-434`, `firestore.ts:26` |
| Admin SDK | `firebase-admin ^14.5.0` | `packages/store/package.json:20` |
| Parallelism | vitest config sets no `fileParallelism` or pool option, so the default applies (**assumed**: files run in parallel workers) | `vitest.config.ts:14-25` |

### 1.2 The 36 skipped tests

The handoff expects "1,742 passed and 36 skipped" (`docs/handoff/2026-12-21-phase2-integration.md:84`). The count is accounted for statically (**verified** by counting `it(` lines; the tests were not run here):

| File | Gate | Tests | Source |
| --- | --- | --- | --- |
| `services/api/test/store.contract.test.ts` | `FIRESTORE_EMULATOR_HOST` | 23 (the `contract()` body, run once more for Firestore) | `:422-423`; 23 `it(` at 4-space indent |
| `services/api/test/migrateOrganizations.test.ts` | `FIRESTORE_EMULATOR_HOST` and `FIREBASE_AUTH_EMULATOR_HOST` | 13 | `:11-12`, `:30` |
| Total | | 36 | |

The phase 1 baseline handoff says the same (`docs/handoff/2026-12-21-phase1-baseline.md:33`). `emulators:exec` sets both variables for the child process (**assumed**: documented emulator behaviour, and the tests rely on it).

### 1.3 Gaps to close in setup (all local, no approval needed)

| Gap | Proposal | Status |
| --- | --- | --- |
| No pinned CLI | Add `firebase-tools` to `devDependencies` and the lockfile so `npm run test:emulator` is reproducible. This changes `package.json` and `package-lock.json`, so it is a dependency change that needs the owner's nod under `AGENTS.md` section 12. Install is a network operation: not done in this plan | proposed |
| JDK | Document the JDK requirement in the README "Running Tests & Checks" section (`README.md:194-199`) | proposed |
| `singleProjectMode: true` vs a second project id | `migrateOrganizations.test.ts` already uses `demo-kopichat-migration` (`:12`) while `singleProjectMode: true`. The emulator may warn about or refuse a request for a second project id (**assumed**, unknown). **First-run check:** run the existing suite once and note it. If it fails, set `singleProjectMode: false` in the emulators block | open |
| Contract tests wipe the database | The Firestore `make()` factory calls the emulator's "clear all documents" endpoint for `demo-kopichat` before every test (`store.contract.test.ts:437`). Any other file using `demo-kopichat` in parallel would be wiped mid-test. New concurrency tests (section 2.2) therefore use their own project id, as the migration test does (`migrateOrganizations.test.ts:8-10`), or run in a serialized vitest project | proposed |
| Test is not cheap to run alone | `npm run test:emulator` runs the whole suite inside the emulator. Propose a narrower script, `test:emulator:store`, that runs only the store tests (the files in 2.1 and 2.2) | proposed |

### 1.4 Proposed config and scripts

`firebase.json`: no change to the `emulators` block unless the first-run check above forces `singleProjectMode: false`. If it does:

```json
"emulators": {
  "firestore": { "port": 8080 },
  "auth": { "port": 9099 },
  "singleProjectMode": false
}
```

Proposed new scripts in `package.json` (new names; none of these exist today, **verified** by reading the `scripts` block):

```json
"test:emulator:store": "firebase emulators:exec --only firestore --project demo-kopichat \"vitest run --configLoader runner packages/store/test/firestore.emulator.test.ts packages/store/test/firestore.concurrency.emulator.test.ts services/telephony/test/afterStream.emulator.test.ts services/api/test/store.contract.test.ts\""
```

Notes:
- `--only firestore` skips the Auth emulator, which the store tests do not need. `migrateOrganizations.test.ts` needs Auth and stays in `test:emulator`.
- The emulator runs on localhost only. The `demo-` project id means no real project is contacted (**assumed**). Never pass a real project id and never run `firebase login` for this.
- The file names in the script are the proposed homes for the tests in section 2. They do not exist yet.

## 2. Test matrix

Both stores implement `Store`. `MemoryStore` is the executable specification: its `applyKeyedSignal` runs the same pure planning code (`planKeyedSignal`, `chooseOpenCase`) with no `await` between read and write (`packages/store/src/memory.ts:120-147`). The Firestore version wraps the same code in a transaction (`firestore.ts:174-216`). What the emulator adds is real transaction behaviour: lock and retry semantics, `tx.create` aborting on an existing document, query ordering, and the all-reads-before-writes rule.

Per `AGENTS.md` section 5 the tests are written first and must be seen failing or skipping for the right reason before anything is implemented. Here no production code is expected to change, so "failing first" means: add a deliberately wrong expectation once to confirm the test can fail, then correct it. Any real failure the tests find is a defect to triage, not something this plan fixes.

### 2.1 Deterministic tests (parity: run on both stores)

These go in `store.contract.test.ts` inside `contract()`, so they run on `MemoryStore` in `npm run check` and on `FirestoreStore` under the emulator. This answers the parity question (section 4). Names are proposed.

| # | Test name | Setup | Assertion | Source under test |
| --- | --- | --- | --- | --- |
| K1 | `applyKeyedSignal creates one case, one claim and the composed outbox entries` | Empty store. One `KeyedSignalInput` whose `compose` returns 2 entries | `replayed: false`; `getSignalClaim(claimId)` has `caseId` equal to the `newCaseId` given, `outboxIds` equal to the 2 entry ids; `getCase` exists; `getOutbox` returns both | `firestore.ts:174-216`, `signalClaims.ts:71-94` |
| K2 | `applyKeyedSignal replays a processed claim and writes nothing` | Run K1, then run the same input again. Before the second call, mark one outbox entry `sent` | Second call `replayed: true`, same `caseId` and `change` from the claim; the `sent` entry is returned in its stored state; case, claim and entry counts unchanged; the case document is byte-identical | `firestore.ts:177-188`, `signalClaims.ts:97-99` |
| K3 | `applyKeyedSignal skips an outbox id that already exists` | Pre-create an outbox document (status `sent`) with the id `compose` will produce. Run | Call succeeds (no abort); that entry is unchanged (still `sent`); the other entry is created; `claim.outboxIds` lists both; result `outbox` lists both | `firestore.ts:202-213` (the `snap.exists` branch) |
| K4 | `applyKeyedSignal merges into an existing open case and keeps its id` | An open case of the same resident and rule, created with `putCase` | Result `caseId` is the existing id; the signal is in `detections` once; no `silence-...` case is created | `firestore.ts:189-200`, `signalClaims.ts:78` |
| K5 | `applyKeyedSignal prefers an open case over an in-progress one` | One `in_progress` and one `open` case, same resident and rule | The open one is chosen | `firestore.ts:197` |
| K6 | `applyKeyedSignal ignores another resident's or rule's cases` | Open cases for another resident and for another rule | A new case is created | `firestore.ts:193` (the three equality filters) |
| K7 | `applyKeyedSignal opens a new case when the only candidate is closed` | One `closed` case | New case, closed one untouched | `firestore.ts:193` (`status ==`) |
| K8 | `applyKeyedSignal writes nothing when compose throws` | `compose` throws on the first call | Promise rejects; `getCase`, `getSignalClaim` and `getOutbox` for every id the input would have produced are null; a second call with a good `compose` succeeds with the same outbox ids | ADR 0008:226 (the "When `applyKeyedSignal` throws" paragraph, located by text) |
| K9 | `applyKeyedSignal writes nothing when the new case id is already taken` | Pre-create a case document with id `newCaseId`; no open case of the rule | Rejects with `Case <id> already exists`; no claim and no outbox entry written | `firestore.ts:201`, `memory.ts:137` |
| K10 | `candidates are chosen by document id, not by age, and capped at 5` | See below | Same case chosen by `MemoryStore` and `FirestoreStore` | `signalClaims.ts:31-48`, `firestore.ts:193`, `memory.ts:130-135` |

K10 in detail (the "more than 5 candidates" case):
- Seed 7 open cases for one resident and rule. Give them ids chosen so that byte order differs from locale order and from creation order, for example `A1`, `B1`, `C1`, `D1`, `E1`, `a1`, `a2`.
- Set `firstDetectedAt` so that the oldest case is `a2`, which is 7th by id and therefore outside the first 5 candidates.
- Expected: the claim joins the oldest of the first five by id (`A1`..`E1`), not `a2`, and the result is the same in both stores. This pins the documented policy "the oldest among the first 5 candidate ids per status, not necessarily the oldest open case" (ADR 0008:279, `signalClaims.ts:37-44`).
- Add a variant where the first 5 are all `in_progress` and a 6th, an `open` case, sits at id position 6 across both statuses: the `open` query is separate, so it must still be found first (`firestore.ts:197`).
- The point of running it on both stores: `MemoryStore` sorts with `Buffer.compare` (`signalClaims.ts:35`, `memory.ts:133`); Firestore orders an equality-only query by `__name__`, which is byte order (**assumed**: `signalClaims.ts:41-43` cites `google/firestore/v1/query.proto`). K10 is what turns that assumption into a fact for the emulator. It is still the emulator, not production.

K11 `listFailedOutbox returns only failed entries, honours the limit and is empty when none` (Workstream B, `firestore.ts:292-294`, `:300-305`). It is not in the contract today (**verified** by grep of the contract file for `listFailedOutbox`: no hit). Add it next to the `listPendingOutbox` test (`store.contract.test.ts:244-245`): entries in each status; only `failed` returned; `limit` respected. A second part uses `listOutboxAwaitingApproval(orgId)`, which adds `orgId` to the same query (`firestore.ts:296-298`), and is covered by the existing test (`:88-90`).

K12 `getSignalClaim returns null for an unknown id and the stored claim otherwise` (`firestore.ts:218-221`). Not in the contract (**verified** by grep).

### 2.2 Contention tests (Firestore only)

These go in `packages/store/test/firestore.concurrency.emulator.test.ts`, gated on `FIRESTORE_EMULATOR_HOST`, with **their own project id** (for example `demo-kopichat-concurrency`) so the contract suite's database wipe cannot hit them.

A real interleaving inside one SDK transaction cannot be forced exactly: `compose` is synchronous (`signalClaims.ts:57`), so it can start a competing write but cannot await it, and the callback may be retried by the SDK. So these tests do **not** assert one exact interleaving. They repeat a race many times and assert **invariants** that every serial order satisfies. The harness uses two `Firestore` instances (two Admin apps with the same project id) to get genuinely concurrent clients (**assumed** to give real contention against the emulator).

| # | Test name | Race | Invariants asserted after each iteration |
| --- | --- | --- | --- |
| C1 | `concurrent writers of one claim produce one claim, one case and one set of outbox entries` | N writers (start at 2, then 4, then 8) call `applyKeyedSignal` with the same `claimId`, split across the two instances, started in one `Promise.all` | Exactly one result has `replayed: false`; the others `replayed: true`; all report the same `caseId`; `signalClaims` holds one document; `cases` holds one case for the resident and rule, with the detection exactly once; `outbox` holds exactly the composed ids, each once. Writers that fail with a retry-exhausted error (gRPC `ABORTED`, **assumed** code) are re-run by the test and counted. The abort count is reported, not asserted to be zero, because ADR 0008:270 accepts that heavy contention can surface as an error with nothing written. Nothing may be half-written after an abort |
| C2 | `a case closed during the transaction leaves the signal in exactly one case` | An open case `C` exists. Writer A calls `applyKeyedSignal`. Inside A's `compose`, which runs after the case read and before the commit (`firestore.ts:197-199`, then `getAll` at `:203`), start `mutateCase(C, close)` from the second instance without awaiting it. Repeat 50 times with fresh data | Serial-order oracle. Final state must match one of two orders. **Order 1, apply then close:** the claim names `C`, `C` contains the detection once and `C` is closed. **Order 2, close then apply:** `C` is closed without the detection, and the claim names the new case from `newCaseId`, which holds it. Any other state fails: the claim naming a case without the detection, the detection in two cases, or an outbox entry with no claim. Also record, as evidence only, how many iterations ran `compose` more than once (shows the SDK retried the callback) |
| C3 | `a competing unkeyed writer cannot put one signal in two cases` | Writer A applies a claim. Concurrently an unkeyed caller opens an I1 case for the same resident with `putCase` (the interleaving ADR 0008 section 5 names) | The claim names one case; the detection is in exactly one case. Two open I1 cases may exist (the tolerated unkeyed race, ADR 0008:279 and handoff `:56`); that is not a failure. Assert only that the signal is in exactly one of them |
| C4 | `two different claims for one resident join the same open case` | Two writers, different `claimId`s, run concurrently with no existing case | Two claims, and either one case with two detections (second joined the first) or two cases only if the first transaction had not committed when the second read (assert the documented, weaker invariant: each claim names a case holding its own detection once, no detection in two cases). Log which happened |
| C5 | `an outbox id created by another writer between the read and the write does not abort the claim` | In `compose`, start `enqueueOutbox([entry with the same id])` from the second instance | Either the entry was created first (then K3 behaviour: skipped, claim still committed), or the transaction retried. Either way: claim committed, one entry with that id, no rejection |

Pass rule for C1 to C5: the invariants hold in every one of the iterations. An iteration that throws is acceptable only if it leaves no partial writes; count them and report the rate.

Whether the emulator's lock and retry semantics match production Firestore is **assumed**, not verified. The Admin SDK is believed to use pessimistic locking for server clients, so a competing write waits for the transaction rather than failing it (**assumed**). The emulator is a different implementation. These tests raise confidence but are not proof for production (see exit criteria, "residual risk").

### 2.3 After-stream decision transaction (telephony)

The decision is `updateCall(...)` at `services/telephony/src/bridge.ts:337-350`, with the pure decision in `decideAfterStream` (`bridge.ts:156-205`). `handlePostStreamTwiml` has `afterStreamDeadlineMs` and `monotonicMs` injectable (`services/telephony/src/calls.ts:35-37`). Proposed file: `services/telephony/test/afterStream.emulator.test.ts`, own project id, gated on `FIRESTORE_EMULATOR_HOST`. It builds `CallDeps` with `FirestoreStore` as `store` and the existing fakes from `services/telephony/test/fixtures.ts` for the queue and provider (**assumed** reusable; not read in detail).

**Deadline:** the real deadline is 8,000 ms (`bridge.ts:221`). Emulator latency under load could push a test into the defer path and make it flaky. Every test sets `afterStreamDeadlineMs` generously (for example 60,000) unless it is testing the deadline.

| # | Test name | Setup | Expected |
| --- | --- | --- | --- |
| T1 | `an emergency recorded before the request always gets the conference` | Call with `emergency` set before `handlePostStreamTwiml` starts | TwiML contains `<Conference` and the room name; the call record is not changed by the decision (`bridge.ts:159`). 100% of iterations |
| T2 | `an emergency that commits during the decision never loses to a reconnect or a hang-up` | Race: `handlePostStreamTwiml` for an attempt whose ending is `gateway_error` (so the decision would reserve a reconnect) against `updateCall` that sets `emergency`, from the second instance. Repeat 50 times | Serial-order oracle. **Emergency first:** TwiML is the conference, and the record has no new `connection.currentId`. **Decision first:** TwiML is `<Connect>` for the new attempt, the record has the reserved attempt and the `emergency` set afterwards is on the record (the emergency is never lost); the next after-stream request would then bridge it. Forbidden: a `<Hangup>` or `<Connect>` answer while the final record shows the emergency committed *before* the decision's write; a record with an emergency but with the decision's write overwriting it. This follows `bridge.ts:260-262` and `:341-351` (`emergencySeen`, `notifySeen`) |
| T3 | `two concurrent after-stream requests for one attempt reserve one successor` | Two `handlePostStreamTwiml` calls with the same `attemptId` | One reserved attempt; the second answers as `repeated` with the same attempt id and writes nothing (`bridge.ts:169`, `:184`). Streams counter increments once |
| T4 | `the decision respects MAX_STREAMS under contention` | A call with `streams` at the cap | Apology, no new attempt (`bridge.ts:202-204`) |
| T5 | `a stale attempt gets a hang-up and changes nothing` | `attemptId` that is neither `currentId` nor `successorOf` | `<Hangup/>`, record unchanged (`bridge.ts:170`) |
| T6 | `the decision transaction reads its own fresh record` | Change the call's `status` to `completed` between the pre-reads and the write | The write sees `completed` and answers hang-up (`bridge.ts:160`), proving the decision uses the transaction's read, not the earlier one |

Emergency leg transactions (`initiateEmergencyBridge` claim at `bridge.ts:472-491`, `recordLegStatus` at `:611-634`, `acknowledgeLeg` at `:679-683`) all use `updateCall`. The same harness can add two tests later: `two deliveries of one transfer ring each leg once` (ADR 0006:93, section 5 A7) and `a late callback from a replaced attempt is ignored` (ADR 0006:83). They are listed here as follow-ups, not part of the minimum exit criteria, because the Phase 2 requirement names only `applyKeyedSignal` and the after-stream decision.

### 2.4 Existing transactional methods without emulator concurrency coverage

The contract suite runs the following on Firestore already (**verified** by grep of `store.contract.test.ts`): `updateResident`, `createCallIfAbsent`, `updateCall`, `mutateCase` (with one two-writer race at `:176-190`), `enqueueOutbox`, `updateOutbox`, `mutateSpendLedger`, `mutateGatewayBreaker`, `acceptInvitation`, `mutateMembership`, `updateMembershipsOfUser`, audit paging. Those are single-writer behaviour checks except the `mutateCase` race. Without concurrency coverage, briefly:

- `mutateSpendLedger` (`firestore.ts:317-327`): the design claim is that two workers cannot both take the last call's budget. Add: N concurrent reservations against a ledger with room for exactly N-1; assert N-1 succeed.
- `mutateGatewayBreaker` (`firestore.ts:343-352`): two concurrent probes after the cooldown. Assert exactly one is admitted (ADR 0002:46-48, line numbers by text).
- `createCallIfAbsent` (`firestore.ts:74-82`): two creators of one id. Assert exactly one `true`.
- `addCalls` with an imported call (`firestore.ts:107-125`): the cursor rewind and `importRevision` increment are one transaction. Assert a concurrent sweep cannot restore the old cursor.
- `acceptInvitation`, `createInvitation` guard, `mutateMembership` last-owner rule (`firestore.ts:414-440`, `:468-485`): a concurrent demote of two owners must leave one owner.

None of these is required by the Phase 2 requirement. They are listed so the owner can decide. Estimated at 0.5 day if added.

## 3. Index verification

### 3.1 What needs checking

The equality-only queries below are intended to run without a composite index, relying on Firestore merging its automatic single-field indexes for equality filters. ADR 0008:207 records this as "assumed from Firestore's documented index-merging for equality filters, not exercised against the emulator here".

| Query | Where | Filters | Composite in file? | Verdict needed |
| --- | --- | --- | --- | --- |
| Candidate cases | `firestore.ts:193` | `residentId ==`, `rule ==`, `status ==`, `limit 5`, no `orderBy` | No (`firestore.indexes.json:1-37`) | **Assumed** to run via index merging. Must be checked |
| Failed outbox | `firestore.ts:300-305` via `listFailedOutbox` (`:292`), used by the notifier recovery path (`services/notifier/src/recovery.ts:27`) | `status ==`, `limit 1000` | n/a (single field) | Single-field, **assumed** fine |
| Outbox awaiting approval | same helper with `orgId ==` (`firestore.ts:296-298`, `:302`) | `status ==`, `orgId ==` | Yes: `outbox (status, orgId)` (`firestore.indexes.json:11-18`) | Covered by the file |
| Pending outbox | same helper (`firestore.ts:288-290`) | `status ==` | n/a | Single-field |
| Open cases per org | `firestore.ts:224` | `orgId ==`, `status in [...]` | Yes: `cases (orgId, status)` (`:3-10`) | Covered by the file |
| Cases by resident / outbox by case | `firestore.ts:229`, `:266` | one equality | n/a | Single-field |

The notifier recovery path adds no new query beyond `listFailedOutbox` plus document reads: `getCase`, `getResident`, `updateOutbox` (`recovery.ts:27-33`, `:66`). **Verified** by reading `recovery.ts:1-60` and grepping `store\.` in the file. The rest of `recovery.ts` (after line 60) was not read for new queries, so it is **assumed** to add none. Re-grep before running the sweep.

`firestore.indexes.json` has `"fieldOverrides": []` (`firestore.indexes.json:36`), so no single-field exemption is declared in the file that would block index merging. Exemptions set in the console, if any, are **unknown** and are outside the file.

### 3.2 Why the emulator cannot settle this

The emulator does not enforce composite indexes (**assumed**; stated in the brief). A query that would fail in production with `FAILED_PRECONDITION` ("the query requires an index") runs and returns results on the emulator. A green emulator run therefore proves nothing about indexes, and this plan does not claim it does.

### 3.3 Step I1: query sweep against a non-production project (REQUIRES SEPARATE OWNER APPROVAL)

This is the check that can fail the right way.

1. The owner names a **non-production** Firebase project (not `kopichat-cfb13`; AGENTS.md "Safety and integration constraints" forbids touching it without approval) with an empty Firestore database in Native mode. **REQUIRES SEPARATE OWNER APPROVAL.**
2. The owner approves deploying only the current `firestore.indexes.json` to that project. Deploying is a write to a real service. **REQUIRES SEPARATE OWNER APPROVAL.** A deploy may offer to delete indexes in the project that are not in the file (**assumed**); decline.
3. Credentials come from the owner's own `gcloud` or ADC login or a service-account file, referenced by name only. They are never pasted, committed or logged (AGENTS.md Secrets).
4. Seed a few synthetic documents (no real names or numbers) and run one small script that executes every query in section 3.1 once through `FirestoreStore`: candidate cases with 3 equality filters, plus the transaction itself via one `applyKeyedSignal`. The queries only read, but the seeding and `applyKeyedSignal` write to the non-production project, which the approval in this section's heading covers. Run it with the document counts that matter: one resident with 1 case, then with 7 cases of one rule.
5. Pass: no `FAILED_PRECONDITION` and no "requires an index" error. A failure message includes an index creation link; capture the **error code only**, not the link, in the evidence.
6. Also run `applyKeyedSignal` through a real transaction in the non-production project, because the transaction path returns the same error if the index is missing, and that loses the alert (ADR 0008:207).

Optional, assumed to exist but not checked: Firestore Query Explain through the Admin SDK (`explain` options) to see the index used and the documents scanned. It is an option for deciding on an optimisation (3.4), not for the correctness check.

About `firebase firestore:indexes`: it is assumed to **list** a project's deployed indexes as JSON. It does not run a query. Use it only to compare deployed indexes with the file. It needs login and the network, so it also **REQUIRES SEPARATE OWNER APPROVAL**. The discriminating check is step 4.

### 3.4 Decision rule for adding a composite index

Add a composite index to `firestore.indexes.json` only if **both** hold:

1. Step I1 (or any real run) shows `FAILED_PRECONDITION` for a query this plan lists, **or** Query Explain on production-sized data shows an index-merge plan whose scanned-document count is far above the returned count (the owner sets the threshold, for example 10 times) and the query is on a latency-sensitive path; and
2. The owner approves the index build and a `firebase deploy --only firestore` (infra, **REQUIRES SEPARATE OWNER APPROVAL**).

Otherwise do not add one. Other rules:
- An index added for the candidate query would be `cases (residentId ASC, rule ASC, status ASC)`. It is an optimisation only (ADR 0008:207): the transaction must still work without it, because index builds are asynchronous and deploy order must never be able to lose an alert. Do not add an `orderBy` to the candidate query, since that would turn the optional index into a required one and change the candidate order that `MemoryStore` mirrors (`signalClaims.ts:37-44`).
- If a query turns out to need a required index, fix the order: the index must finish building before the code that depends on it is deployed.
- Any change to `firestore.indexes.json` updates the README "Composite Indexes" list (`README.md:118-121`) in the same change.

## 4. MemoryStore and FirestoreStore parity

The pattern exists and works: `contract(name, make)` runs one behavioural suite against any `Store & AccountStore` (`store.contract.test.ts:60-418`), registered for `MemoryStore` (`:420`) and, when the emulator is up, for `FirestoreStore` (`:422-440`). **Verified.**

Proposal:
- Add the deterministic tests K1 to K12 (2.1) to the same `contract()` body. They cover both stores, run in `npm run check` for `MemoryStore`, and run on the emulator for `FirestoreStore`. This gives "one shared suite, two stores" with no new framework.
- Keep the contention tests (2.2, 2.3) outside `contract()`. They need two clients and a Firestore-specific harness. `MemoryStore` cannot race, because its body is atomic (`memory.ts:120-147`). Its concurrency behaviour is already covered by the `persistImpactSignals` tests, for example `packages/store/test/keyedSignal.test.ts:90-130`, which says in a comment that a real interleaving "needs the emulator" (`:109`).
- Existing quirk to note: the contract factory wipes the whole `demo-kopichat` database on each `make()` (`:437`). That is fine for the contract file only; see 1.3.
- Not proposed: a test that compares the two stores' raw documents. `MemoryStore` returns clones of the same objects, and the interface is the contract (`AGENTS.md` section 5).

## 5. Exit criteria

All of these, in this order:

1. Section 1 setup gaps resolved: `npm run test:emulator` runs the existing 36 tests green, with a note on the `singleProjectMode` result. If the owner does not approve adding `firebase-tools`, the run uses a global install and that is recorded.
2. K1 to K12 pass on `MemoryStore` (in `npm run check`) and on `FirestoreStore` (under the emulator), with each test seen failing once on a deliberately wrong expectation.
3. C1 to C5 and T1 to T6 pass with their invariants over at least 50 iterations (C2, T2) and the C1 sizes 2, 4 and 8. Abort counts are reported.
4. Step I1 run once, with owner approval, on a non-production project, with no `FAILED_PRECONDITION`. If it fails, the index decision rule (3.4) applies and the owner decides.
5. `npm run check` is green (the emulator tests skip without the variable) and the numbers in the handoff resume line (`docs/handoff/2026-12-21-phase2-integration.md:84`) are updated, since the count of skipped tests will change.
6. Docs updated in the same change (`AGENTS.md` section 8): the handoff and ADR 0008 lines named in section 0 are corrected, ADR 0008:207 is updated to the verified result, `README.md` step 0 notes what was closed.
7. Independent review (`AGENTS.md` section 6): the tests touch alert routing and the telephony decision, so someone other than the author reviews them. Give the reviewer the brief and the diff.

**Residual risk after the exit criteria:** the emulator is not production. Lock behaviour, retry counts and latency can differ. The gap is closed only by the non-production run in step I1 plus a controlled contention run there, which this plan does not require and which would also need owner approval.

## 6. Effort estimate

Engineer-days, one person, including review turnaround not counted:

| Work | Estimate |
| --- | --- |
| Setup gaps, first run, `singleProjectMode` check, scripts, README note | 0.5 |
| K1 to K12 in the contract suite | 1.0 |
| C1 to C5 harness and tests (two clients, oracles, iteration) | 1.5 |
| T1 to T6 for the after-stream decision | 1.0 |
| Step I1 query sweep script and run (owner approval and a non-production project needed) | 0.5 |
| Optional section 2.4 extras | 0.5 |
| Doc corrections and handoff | 0.5 |
| **Total** | **about 5 days** (4.5 without the optional extras) |

## 7. Risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| The emulator's transaction semantics differ from production | Tests pass and production still contends differently | State the residual risk; run the contention suite once in the non-production project with approval |
| Contention tests are probabilistic | False passes (race never happens) or flakiness | Invariant oracles, many iterations, evidence of retries (compose count). Do not use sleeps as the oracle |
| Emulator latency vs the 8 s after-stream deadline | T-tests fall into the defer path | Inject `afterStreamDeadlineMs` (`calls.ts:37`) |
| Shared database wipe | A contract test erases another file's data in parallel | Separate project ids per file (1.3) |
| `singleProjectMode: true` with multiple project ids | The migration suite or new tests fail on first run | First-run check; set to `false` if needed |
| `firebase-tools` and a JDK are not pinned or documented | The suite cannot be reproduced by a teammate | Pin and document (1.3) |
| ABORTED errors under heavy contention in C1 at N=8 | Looks like a failure | Documented acceptable outcome if nothing is half-written (ADR 0008:270); report the rate |
| Index sweep needs a real project | Cost and exposure | Owner approval, non-production project, synthetic data, no real identifiers in evidence |
| Tests add a dependency on `firebase-admin` in new test files | None expected; `packages/store` already depends on it (`packages/store/package.json:20`) | none |
| Fixing a defect found by these tests changes behaviour | Needs a plan under `AGENTS.md` section 2 | Treat findings as new tasks |

## 8. Unverified assumptions in this plan

1. The `demo-` project id keeps the emulator offline.
2. The emulator does not enforce composite indexes.
3. Equality-only queries run through index merging in production Firestore.
4. Firestore orders an equality-only query by `__name__` in byte order (cited in `signalClaims.ts:41-43`, not checked here).
5. The Admin SDK uses pessimistic locking and retries a contended callback; the retry-exhausted error is gRPC `ABORTED`.
6. `emulators:exec` sets `FIRESTORE_EMULATOR_HOST` and `FIREBASE_AUTH_EMULATOR_HOST` for the child process.
7. A global `firebase` binary and a JDK are present wherever `npm run test:emulator` is run.
8. vitest runs test files in parallel by default.
9. `singleProjectMode: true` tolerates the second project id the migration test uses.
10. `services/telephony/test/fixtures.ts` can build `CallDeps` with `FirestoreStore`.
11. `firebase firestore:indexes` lists indexes and does not execute queries.
12. The Admin SDK exposes Query Explain.
13. The 36-test split (23 plus 13) was counted statically, not by running the suite.


## 9. Results (Phase 3B, 2026-12-22)

Run on the emulator only: `FIRESTORE_EMULATOR_HOST` on localhost, project ids `demo-kopichat*`, Java 25 on a per-command `PATH`, `firebase-tools` 16.0.1. Full detail, counts and evidence are in [the Phase 3B handoff](../handoff/2026-12-22-phase3b-firestore-emulator.md).

**Deviations from this plan**
- `firebase-tools` 16.0.1 needs Java 25. The runs used `PATH=/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH npm run test:emulator`; the system `java` stays on 21.
- The contention tests are in `packages/store/test/emulator/contention.emulator.test.ts` and `services/telephony/test/emulator/afterStream.emulator.test.ts`, not as the T and C ids of section 2. They race fewer iterations than the 50 asked for in exit criterion 3 (4 to 8 rounds, 4 to 10 callers) because contention on the emulator is slow (3 to 4 s for 8 callers on one document). Abort counts: no transaction was rejected in any run.
- Section 3 (index verification, step I1) was **not run** and is not claimed. The emulator does not enforce composite indexes.
- The deterministic tests K-series were written as 10 shared contract tests (section 2.1 names differ). "Seen failing" was shown with a deliberately wrong expectation, once, on both stores (handoff, "Failing-first evidence").
- After an independent review, the guard was tightened, scenarios 4 and 5 got deterministic (gated) tests next to the randomized rounds, a failure after staging and a five-item-limit test for both statuses were added (handoff).
- The suite was green at the first run: no product bug was found, and no product code was changed.
