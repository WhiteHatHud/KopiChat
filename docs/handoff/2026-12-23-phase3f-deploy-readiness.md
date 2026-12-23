# Handoff: Phase 3F, local deployment readiness for the Twilio stream signature check

- Date: 2026-12-23
- Branch: `t3/phase3f-deploy-readiness` (worktree `/home/nitecry7/.t3/worktrees/KopiChat/t3-a0e9d0fe-0de8822cb6748d28`)
- Base: `350622a` (local `faheem`, Phase 3E merged)
- Status: implemented and tested against mocks and stubs only. **Nothing is deployed. No infra script, `test-phases` script, gcloud, curl to a real host, Twilio, Firebase or any live service was run.** Not pushed, not merged. Owner approvals recorded from the task brief: plan Q10 (stream route request log) and Q13 (dial entry points).
- Plan: [twilio-ws-signature-plan.md](../verification/twilio-ws-signature-plan.md) (sections 3.1, 3.7, 4.1, 4.2, 7.2, 8, 9, 14); [ADR 0009](../adr/0009-twilio-media-stream-signature-verification.md) (still **Proposed**).

## Commits

| SHA | Area |
| --- | --- |
| `5301fb7` | Gateway startup: a comma in `STREAM_SIGNATURE_FORMS` is named as the problem; startup tests fed the script-rendered configuration |
| `0eb37f3` | Infra: shared definitions, Gate A in both deploy scripts, pinned token, queue knobs, Gate B helper, A4 helper |
| `bab8405` | `test-phases`: all four dials through the destination guard |
| `f1af5b8` | Gateway: stream route request log is exactly `{method, route}` |
| `8fead88` | README, ADR 0009, plan section 14, `.env.example`, this handoff |
| `0540401` | Advisor review fixes: `--project` on the secret reads, phase 3 pending-stream behaviour, Gate B telephony serving check, A4 usage, evidence and notes below |
| (review round 1) | Independent security review fixes: readiness before the call path, `deploy-code.sh` Gate A bypass, rendered-env validation, Gate B strictness, stub harness, synthetic numbers (section "Review round 1") |

## What changed

**Infra** (`infra/`):
- `streamDeploy.mjs` (+ `.d.mts`): one definition of the stream URL (`wss://kopichat-voice-gateway-<project number>.<region>.run.app/twilio/stream`, default region `us-central1`), A2 URL-shape check, forms validation (`+` only, known labels, no comma, no duplicate), pinned-version rule (`^[1-9][0-9]*$`), call-queue knob validation, Gate A evaluators, and the pure Gate B evaluator. `stream-config.mjs` is its command-line face for the scripts.
- `deploy-voice-gateway.sh`: Gate A part 1 (A1, A5: environment only) is the first thing it does, before any gcloud call; then one read-only `projects describe`, then A2/A3 on the shared URL; then two read-only `secrets versions describe`; only then `config set project` and everything that changes anything. Sets `STREAM_SIGNATURE_MODE=enforce`, `PUBLIC_STREAM_URL`, `STREAM_SIGNATURE_FORMS`; `--set-secrets TWILIO_AUTH_TOKEN=twilio-auth-token:<N>` (and `TWILIO_AUTH_TOKEN_NEXT=twilio-auth-token:<M>` when `TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION` is set); grants `secretAccessor` on that one secret to `kopichat-voice`. The health-check URL and the final `VOICE_STREAM_URL` update of telephony (old `:116`) come from the same definition. `FORCE_LIVE_DROP` is refused by Gate A and its code is removed.
- `deploy-telephony.sh`: Gate A before any change; `VOICE_STREAM_URL` from the shared definition (still only when the gateway service exists); `TWILIO_AUTH_TOKEN` pinned (other three secrets stay `:latest`); `CALL_QUEUE_MAX_ATTEMPTS` (default 10) and `CALL_QUEUE_MAX_RETRY_DURATION` (unset: flag not passed, so an existing queue keeps its value). The project number is read earlier.
- `gate-b-readback.sh`: read-only B1 to B4 over `gcloud ... describe --format=json` documents kept in a mode-700 temp dir; prints check ids, `pass|fail|unconfirmed|skipped` and fixed reason codes only. B4 (with `GATE_B_DRILL=1`) treats an absent `maxRetryDuration` as **unconfirmed**, not a pass.
- `check-twilio-account.mjs` + `twilioAccountCheck.mjs`: the owner-run A4. Credentials from a mode-600 file or stdin only, any other argument refused without being echoed; Account SID + token authenticate both reads (never the key); prints only status codes and match booleans. A4b path `GET /2010-04-01/Accounts/{AccountSid}/Keys/{Sid}.json` is **verified** against the Twilio Key resource v2010 page on 2026-12-23; `--keys-via=iam` is the alternative.
- `vitest.config.ts` and `tsconfig.test.json` include `infra/test` (outside the declared file list, needed so the tests run under `npm run check`).

**Gateway** (`services/voice-gateway`): the startup variables the scripts set are exactly the ones the gateway reads (a contract test feeds the recorded `--set-env-vars` / `--set-secrets`, plus `K_SERVICE`, to the real `readGatewayConfig` and checks every set name appears in the gateway or breaker source). One gap found and fixed: a comma in the forms list. No other change to `config.ts` or `streamSignature.ts` was needed. New: `logging.ts` (`gatewayLogger`), used by `server.ts`; the serializer in `app.ts` drops `remoteAddress` for the stream route.

**test-phases**: `lib/dialArgs.mjs` (+ `.d.mts`) builds each script's dial arguments from its own config (including the raw `TEST_DESTINATION_ALLOWLIST`); the three scripts call `dialPhase1Minimal`, `dialPhase1Client`, `dialPhase2`, `dialPhase3` through it and no longer contain a `Calls.json` request or a `placeCall` call. Phase 1 catches the guard refusal, prints it and exits 1; phase 3 also clears the pending stream on a refusal. `TEST_DESTINATION_ALLOWLIST` is documented in `test-phases/README.md` and `phase1.env.example` (synthetic numbers).

## Failing-first evidence (AGENTS.md section 5)

| Area | Red | Green |
| --- | --- | --- |
| Deploy scripts | Run against the **unmodified** scripts under stubs: `deployScripts.test.ts` **33 failed, 6 passed** of 39 (no mode still reached `services enable`, telephony mounted `:latest`, no `PUBLIC_STREAM_URL`, etc.; the 6 passes are regressions that must keep passing: default queue limits, region handling, no gateway) | 39 pass |
| `streamDeploy` module | whole file failed: `Cannot find module '../streamDeploy.mjs'` (module-missing red, the weakest kind) | pass |
| Review fixes (`--project`, Gate B telephony serving, secret-version failure) | tests added with the fixes (not run red first); covered by the mutations above | pass |
| Gate B, A4, Gate B script | **Not run red first.** These tests were written together with the module, then run for the first time against it (green). To show they bite, five mutations were applied and reverted (each fails 1 or 2 tests): an absent `maxRetryDuration` counted as a pass; the telephony token-pin check dropped; the telephony serving check dropped; A4 authenticating with the key SID instead of the account SID; the telephony secret read without `--project` | pass |
| Gateway startup | 1 failed (`comma` message) of 12 | 12 pass |
| test-phases wiring | module-missing for `dialArgs.mjs`; then, with the builders present and the scripts unwired, the 3 source-scan tests failed (32 of 35 passed) | 35 pass |
| Request log | with `logging.ts` as a no-op seam: 2 failed (plain request carried `remoteAddress`; `server.ts` still `logger: true`). The real-loopback test was added afterwards; a mutation (stream route logs `remoteAddress` again) fails it and the plain-request test, then reverted | pass |

## Results

- `npm run typecheck`: clean.
- `npm run check`: **126 files passed, 4 skipped; 2249 tests passed, 64 skipped** (Phase 3E: 2037 / 64).
- `npm run build`: passes. `npm run build -w @kopichat/web`: passes.
- `npm run test:emulator` (Java 25 by PATH prefix, no credentials): **130 files, 2313 tests passed, none skipped**.
- `node --check` on the three phase scripts (parse only, nothing executed): clean.

## Deviations and decisions to confirm

1. **`FORCE_LIVE_DROP` is refused** by the gateway script (plan 3.7 A1: "no `FORCE_LIVE_DROP`"), and its script block is removed. The old script comment pointed at `docs/VERIFY_LIVE_AND_LEDGER.md`, **which does not exist in this tree** (no file under `docs/` mentions the variable), so no documented procedure is known to break; the hook itself is still in the gateway (`config.ts`, `session.ts`) and the only way to deploy it now is not through this script. The owner should decide whether a deliberate, separately approved drill path is wanted.
2. **Telephony has no explicit-mode requirement.** Plan section 12 says "both deploy scripts cannot run without an explicit mode", but the brief asked it only of the gateway script and telephony reads no mode. Telephony requires the pinned token and validates the queue knobs.
3. **Gate A is not a hard match between the gateway and telephony token versions.** Both read `TWILIO_AUTH_TOKEN_SECRET_VERSION`, but a hard cross-check would deadlock a rotation, so agreement is compared in **Gate B** (`telephony_token_pin`).
4. **A caller-exported `PUBLIC_STREAM_URL` or `VOICE_STREAM_URL` is not an input.** If present and different from the shared definition, A3 refuses; if equal it is ignored.
5. **Request logging** (Q10): the serializer lives in `app.ts` (where Phase 3E put it); `server.ts` changed only to build its logger through `gatewayLogger()`. The "server construction path" tested is `createGatewayServer({ logger: gatewayLogger(stream) })`, plus a scan that `server.ts` uses `gatewayLogger()` and not `logger: true`. `server.ts` itself cannot be imported (top-level `listen`). Non-stream routes still log `remoteAddress`.
6. **`gcloud tasks queues update` with no `--max-retry-duration`** leaves an existing queue's value; to **restore** after a drill set both knobs explicitly (for example `CALL_QUEUE_MAX_ATTEMPTS=10 CALL_QUEUE_MAX_RETRY_DURATION=<previous value>`). The previous value is not recorded in the repository.
7. **Added a read** `gcloud secrets versions describe <N> --secret twilio-auth-token` (read-only, before any change) to both scripts so a wrong pinned number fails early. This needs the caller to be able to read secret metadata.

## Review round 1 (independent security review, changes requested)

Fixed test-first (AGENTS.md section 5): the new tests were written and run against the unmodified scripts and modules first.

**Failing-first evidence.** Against the round-0 scripts and modules (`0540401`) the new and extended tests gave **105 failed of 293** (`infra/test`: `deployScripts` 42 failed, `gateB` 19, `streamDeploy` 44; 188 passed). The two decisive reds: with `STUB_HEALTH_FAIL=1` the unmodified gateway script **exited 0 and still updated telephony** (`expected +0 not to be +0`), and the unmodified scripts never read the gateway back before attaching telephony (`expected -1 to be greater than 18`, no pause or read-back call in the log). The stub harness was red first on its own: `harness.test.ts` **7 failed of 17** against the old `stubs.ts` (`run deploy describe`, `secrets versions access`, `tasks queues update --description list` all counted as reads; `PATH` still held `/usr/bin:/bin`).

| # | Finding | Fix | Where |
| --- | --- | --- | --- |
| B1 | A failed health check (`curl ... && echo`) did not stop the script; a passing one attached telephony before any read-back; `deploy-telephony.sh` created the every-minute job on a fresh install | Health failure is fatal (`\|\| exit 1`, both scripts). Gateway script order: Gate A and every rendered string; **dispatch (Cloud Scheduler) and the `outbound-calls` queue confirmed PAUSED**; build and deploy; fatal health check; **gateway-side Gate B read-back**; only then `VOICE_STREAM_URL`; then Gate B over both services (`infra/gate-b-readback.sh`). The pause comes before the deploy because on a redeploy telephony already points at this URL. A failure at any read-back exits non-zero with dispatch and the queue still paused. `deploy-telephony.sh` enables the scheduler API, pauses an existing job (confirmed `PAUSED`), creates and pauses the queue, and only then builds and rolls out; it updates the job only while paused and does **not create** a missing job. A failed scheduler read, or a job that reports no state, is not taken for "no job" (`dispatch_state` fails closed). The only place that enables anything is `infra/enable-dispatch.sh`: it refuses without `GATE_C_CONFIRMED=gate-c-passed-owner-approved` (a statement, not a check), re-reads Gate B, **refuses unless the call queue reads `RUNNING`**, then resumes or creates the job. | `infra/deploy-voice-gateway.sh`, `deploy-telephony.sh`, `enable-dispatch.sh`, `lib.sh`, `streamDeploy.mjs` (`gatewayOnly`), `stream-config.mjs` (`gate-b-gateway`) |
| B2 | `deploy-code.sh voice-gateway` skipped Gate A | `voice-gateway` is rejected during target validation, before any call, with a message naming `infra/deploy-voice-gateway.sh` | `infra/deploy-code.sh` |
| I3 | A comma in an interpolated value could add keys (`FORCE_LIVE_DROP`) to `--set-env-vars` | Each rendered env/secrets string is built in Node (`render gateway-env`, `gateway-secrets`, `telephony-env`, `telephony-secrets`, `telephony-attach`), every value held to `[A-Za-z0-9._:/@+-]`, the **complete** string parsed back as gcloud would and compared with the intended items (no unknown, duplicate or missing key, no `^X^` prefix, no line break, `FORCE_LIVE_DROP` never), and refused with the variable name only. Operator inputs are also checked in Gate A, so a hostile value stops before any gcloud call. The scripts render before the first change and pass the validated string. No alternate delimiter is used because no legitimate value contains a comma. | `infra/streamDeploy.mjs`, both deploy scripts |
| I4 | Gate B accepted a plaintext `TWILIO_AUTH_TOKEN_NEXT` when none was expected, and a URL inventory it could not read | When no secondary token is expected the whole entry must be absent; when one is, it must be exactly one secret reference (never a plaintext `value`); the primary and telephony token entries must also be single secret references. An unreadable or empty `run.googleapis.com/urls` annotation makes B2 and B3 **unconfirmed** (the gate is not ok); a hard failure still wins | `infra/streamDeploy.mjs` |
| I5 | The stub `PATH` included `/usr/bin:/bin` and any `describe`/`list`/`access` argument counted as a read | `PATH` is the stub directory plus a directory of symlinks to 12 named utilities (`HOST_UTILITIES`); a test proves `ls`, `awk` and `python3` are not reachable. `isMutating` matches the exact leading words of the 11 read-only commands (`run services describe`, `secrets versions describe`, `tasks queues describe`, `scheduler jobs describe\|list`, ...); `secrets versions access` is deliberately not a read | `infra/test/stubs.ts` |
| Doc | A plausible real Singapore mobile number was used as a "synthetic" example | Replaced with non-dialable `+65` plus letter placeholders in `test-phases/phase1.env.example`, `test-phases/README.md` and the phase 1 error message, and with `+650000000N` fixtures in `testPhasesWiring.test.ts` | see below for what was not touched |

**Round 1 follow-up (advisor review of the first fix).** Four gaps in B1, found by reading the first fix, fixed test-first: against the first fix commit the new tests gave **15 failed of 307** in `infra/test`. (a) The final Gate B in the gateway script read the **gateway in the telephony region**: bash expands a prefix list left to right, so `REGION="$TASKS_REGION" GATEWAY_REGION="$REGION"` gave `GATEWAY_REGION` the telephony region (red: `expected 'asia-southeast1' to be 'us-central1'`); the stub ignored `--region`, so no test saw it. Fixed by naming `GATEWAY_REGION` first, and every read-back and the scheduler call are now asserted to carry the right region. (b) The gateway script paused dispatch **after** the deploy and, on a health failure, left it enabled; it now pauses before the build and deploy and the failure message says what this run did and did not change. (c) The telephony script paused before the scheduler API was enabled (fresh project: the read would fail first); it now pauses after `services enable`, before the build. (d) Call placement was not gated: see decision 3. `dispatch_state` also failed open on a job that reported no state; it now fails closed.

**Decisions to confirm.**
1. The **telephony script now also reads an existing gateway back** (gateway-side Gate B) before it re-points `VOICE_STREAM_URL`, so a telephony redeploy needs `STREAM_SIGNATURE_FORMS` while a gateway exists. Same hazard as the gateway script, so the same gate.
2. **Redeploying either script pauses an enabled job and the call queue** and leaves them paused; scheduled calls then resume only through `infra/enable-dispatch.sh` after an operator queue resume. That is a behaviour change for a production redeploy and is intended: a redeploy of the gateway puts an unverified revision on a call path telephony already points at.
3. **The call queue (`outbound-calls`) is paused with dispatch and left paused.** "Call now" is not separate from it: `services/api/src/app.ts:605` enqueues `buildManualDialTask` on the queue named by `CALL_QUEUE` (default `outbound-calls`, `services/api/src/config.ts:100`), and retries do the same (`services/telephony/src/calls.ts:273,299`), so pausing the queue gates manual and scheduled dials alike. Verified by reading those lines; not run. The Gate C confirmation call needs the queue, so after Gate B the operator resumes it **deliberately**, after checking the backlog (resuming releases everything queued): `gcloud tasks queues resume outbound-calls --location <telephony region>`. `infra/enable-dispatch.sh` refuses unless the queue reads `RUNNING`. The emergency queue is never paused or resumed by any script here. The deploy scripts print the resume command.
4. `GATE_C_CONFIRMED` is an attestation by the operator, not a verification; the script cannot know Gate C passed.
5. The notifier and analyzer scripts still create their own sweep jobs (`deploy-notifier.sh`, `deploy-analyzer.sh`); those are the outbox sweep and the retention purge, not call dispatch, and were not changed.

**Not changed / not verified.**
- Still not run against real `gcloud`: `gcloud scheduler jobs pause|resume|create http|update http|list`, `--format 'value(state)'` returning `PAUSED`, and that `jobs update http` leaves a paused job paused are **assumed** from gcloud's documented behaviour, not observed. The `run.googleapis.com/urls` annotation is still assumed; with the stricter rule a describe without it makes B2 and B3 **unconfirmed**, so the deploy would stop at the gateway read-back (a safe failure, but one a real run could hit).
- Synthetic-number cleanup is limited to this diff. `infra/set-demo-destinations.mjs` and `infra/seed-test-resident.mjs` (usage examples) and `services/telephony/test/testPhasesDestination.test.ts` (Phase 3E, outside the 3F scope) still use the plausible-looking `+65` example numbers from the original review finding; they are disclosed, not fixed here.
- No re-review of this round has been done.

**Results (round 1).** `npm run check`: 127 files passed, 4 skipped; **2397 tests passed**, 64 skipped (round 0: 2249). `npm run build` and `npm run build -w @kopichat/web` pass (exit codes checked, not piped). `npm run test:emulator` (Java 25 by PATH prefix, no credentials, exit 0): 131 files, **2461 tests passed**, none skipped.

## Not verified (say so, do not assume)

- Nothing was run on real `gcloud`, Cloud Run, Cloud Tasks, Secret Manager or Twilio. The scripts ran only under `env -i` with stub `gcloud` and `curl` (asserted first on `PATH`; `gcloud` is not installed here).
- Gate B reads a `gcloud run services describe --format=json` shape taken from the existing `deployed_env` helper (`spec.template.spec.containers[0].env`, `valueFrom.secretKeyRef`, `status.traffic`, `latestReadyRevisionName`). The `run.googleapis.com/urls` annotation used to list every service URL is **assumed**; confirm against a real describe before relying on B2/B3.
- Whether `gcloud tasks queues update --max-retry-duration 0s` is accepted is **assumed** (plan 4.2). `0` in Cloud Tasks means the task age is unlimited, so the attempt count alone ends retries; the Gate B read-back may omit a zero duration, which is reported unconfirmed.
- The A4 helper against Twilio (Account fetch with an Auth Token, Key fetch under the account) is unproven; the Key path is **verified** from Twilio's docs only.
- Whether Cloud Run keeps traffic off a revision that fails startup (the hazard from the Phase 3 handoff) is still unverified.
- The Gate C1 offline helper (observed label against target config) is **not built**; it was not in the brief.

## Deploy sequence hazards (read before any approval)

- **Superseded by review round 1.** `infra/deploy-voice-gateway.sh` no longer attaches telephony right after the health check: the health check is fatal, dispatch is confirmed paused, the gateway is read back (Gate B, gateway side) and only then is `VOICE_STREAM_URL` set, followed by Gate B over both services. `infra/deploy-code.sh` no longer accepts `voice-gateway`. Neither deploy script enables Cloud Scheduler dispatch; `infra/enable-dispatch.sh` does, behind `GATE_C_CONFIRMED`. See "Review round 1".
- **B3 only sees URLs in the describe output.** Custom domain mappings may not appear there, so the owner must check domain mappings separately.
- A gateway revision built from this branch refuses to start on Cloud Run without the configuration these scripts now supply; deploying it by any other path still hits that hazard.

## Other notes

- Phase 3 `POST /api/dial`: the pending stream is dropped only on a guard refusal (nothing was dialled). Any other dial failure, for example the 15 s timeout, keeps it registered, as before the change.
- The secret-version reads pass `--project "$PROJECT_ID"` explicitly, because they run before `gcloud config set project` and would otherwise check the owner's active project. A test asserts every call before `config set project` names the project.
- A4 usage that ties the check to the pinned version is in the header of `infra/check-twilio-account.mjs` (a `gcloud secrets versions access` pipeline into `--stdin`, nothing on disk or argv). **Not run.**
- Plan section 8.3's note that the provider plan's section 0 item 1 is closed was **not** made (outside the brief's file list).

## What still needs owner approval

Every live step in the plan: Q1 to Q9, Q11 (the isolated queue drill values), Q12 (running A4 from your own shell with the Account SID and token, using `infra/check-twilio-account.mjs`), Q14; the first approved isolated deploy; Gate B against it; the discovery call (E3); pushing or merging this branch. Independent review (AGENTS.md section 6) of the deploy scripts, A4 helper, destination guard wiring and the log change was done once (round 1, below) and its findings are fixed; **a re-review of the round 1 changes has not been done**.

## Resume

1. `git switch t3/phase3f-deploy-readiness`; read `AGENTS.md`, this file, the plan section 3.7.
2. `npm ci && npm run check && npm run build && npm run build -w @kopichat/web`; emulator: `export PATH="/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH"; unset GOOGLE_APPLICATION_CREDENTIALS; npm run build && npm run test:emulator`.
3. Next: a re-review of review round 1 (give the reviewer the brief and `git diff 0540401..HEAD`), then the owner's decisions above. Do not run `infra/*` or `test-phases/*.mjs` without approval.
