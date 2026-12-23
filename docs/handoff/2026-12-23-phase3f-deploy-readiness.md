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
| (docs commit) | README, ADR 0009, plan section 14, `.env.example`, this handoff |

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
| Gate B, A4 | same module-missing red (written together with the module tests; not separately run red) | pass |
| Gateway startup | 1 failed (`comma` message) of 12 | 12 pass |
| test-phases wiring | module-missing for `dialArgs.mjs`; then, with the builders present and the scripts unwired, the 3 source-scan tests failed (32 of 35 passed) | 35 pass |
| Request log | with `logging.ts` as a no-op seam: 2 failed (plain request carried `remoteAddress`; `server.ts` still `logger: true`). The real-loopback test was added afterwards; a mutation (stream route logs `remoteAddress` again) fails it and the plain-request test, then reverted | pass |

## Results

- `npm run typecheck`: clean.
- `npm run check`: **126 files passed, 4 skipped; 2244 tests passed, 64 skipped** (Phase 3E: 2037 / 64).
- `npm run build`: passes. `npm run build -w @kopichat/web`: passes.
- `npm run test:emulator` (Java 25 by PATH prefix, no credentials): **130 files, 2308 tests passed, none skipped**.
- `node --check` on the three phase scripts (parse only, nothing executed): clean.

## Deviations and decisions to confirm

1. **`FORCE_LIVE_DROP` is refused** by the gateway script (plan 3.7 A1: "no `FORCE_LIVE_DROP`"). This **blocks the forced-drop procedure** in `docs/VERIFY_LIVE_AND_LEDGER.md`, which sets it through this script. The plan wins; the owner must decide whether a deliberate drill path is wanted (a separate approved variable would be a new design item).
2. **Telephony has no explicit-mode requirement.** Plan section 12 says "both deploy scripts cannot run without an explicit mode", but the brief asked it only of the gateway script and telephony reads no mode. Telephony requires the pinned token and validates the queue knobs.
3. **Gate A is not a hard match between the gateway and telephony token versions.** Both read `TWILIO_AUTH_TOKEN_SECRET_VERSION`, but a hard cross-check would deadlock a rotation, so agreement is compared in **Gate B** (`telephony_token_pin`).
4. **A caller-exported `PUBLIC_STREAM_URL` or `VOICE_STREAM_URL` is not an input.** If present and different from the shared definition, A3 refuses; if equal it is ignored.
5. **Request logging** (Q10): the serializer lives in `app.ts` (where Phase 3E put it); `server.ts` changed only to build its logger through `gatewayLogger()`. The "server construction path" tested is `createGatewayServer({ logger: gatewayLogger(stream) })`, plus a scan that `server.ts` uses `gatewayLogger()` and not `logger: true`. `server.ts` itself cannot be imported (top-level `listen`). Non-stream routes still log `remoteAddress`.
6. **`gcloud tasks queues update` with no `--max-retry-duration`** leaves an existing queue's value; to **restore** after a drill set both knobs explicitly (for example `CALL_QUEUE_MAX_ATTEMPTS=10 CALL_QUEUE_MAX_RETRY_DURATION=<previous value>`). The previous value is not recorded in the repository.
7. **Added a read** `gcloud secrets versions describe <N> --secret twilio-auth-token` (read-only, before any change) to both scripts so a wrong pinned number fails early. This needs the caller to be able to read secret metadata.

## Not verified (say so, do not assume)

- Nothing was run on real `gcloud`, Cloud Run, Cloud Tasks, Secret Manager or Twilio. The scripts ran only under `env -i` with stub `gcloud` and `curl` (asserted first on `PATH`; `gcloud` is not installed here).
- Gate B reads a `gcloud run services describe --format=json` shape taken from the existing `deployed_env` helper (`spec.template.spec.containers[0].env`, `valueFrom.secretKeyRef`, `status.traffic`, `latestReadyRevisionName`). The `run.googleapis.com/urls` annotation used to list every service URL is **assumed**; confirm against a real describe before relying on B2/B3.
- Whether `gcloud tasks queues update --max-retry-duration 0s` is accepted is **assumed** (plan 4.2). `0` in Cloud Tasks means the task age is unlimited, so the attempt count alone ends retries; the Gate B read-back may omit a zero duration, which is reported unconfirmed.
- The A4 helper against Twilio (Account fetch with an Auth Token, Key fetch under the account) is unproven; the Key path is **verified** from Twilio's docs only.
- Whether Cloud Run keeps traffic off a revision that fails startup (the hazard from the Phase 3 handoff) is still unverified.
- The Gate C1 offline helper (observed label against target config) is **not built**; it was not in the brief.

## Deploy sequence hazards (read before any approval)

- `infra/deploy-voice-gateway.sh` points telephony's `VOICE_STREAM_URL` at the gateway right after the health check. **Gate B cannot run in between**, so Cloud Scheduler must already be paused (provider plan G7) before the first run, and the isolated project must be used first.
- `infra/deploy-code.sh voice-gateway` rolls a new image onto an existing service and keeps its environment, so it does not pass through Gate A; it is safe only while the service already carries the full signature configuration. It was not changed (outside this task's files). `deploy-notifier.sh` and `deploy-analyzer.sh` use `--update-env-vars` on the gateway, which preserves the rest.
- A gateway revision built from this branch refuses to start on Cloud Run without the configuration these scripts now supply; deploying it by any other path still hits that hazard.

## What still needs owner approval

Every live step in the plan: Q1 to Q9, Q11 (the isolated queue drill values), Q12 (running A4 from your own shell with the Account SID and token, using `infra/check-twilio-account.mjs`), Q14; the first approved isolated deploy; Gate B against it; the discovery call (E3); pushing or merging this branch. Independent review (AGENTS.md section 6) of the deploy scripts, A4 helper, destination guard wiring and the log change has **not** been done.

## Resume

1. `git switch t3/phase3f-deploy-readiness`; read `AGENTS.md`, this file, the plan section 3.7.
2. `npm ci && npm run check && npm run build && npm run build -w @kopichat/web`; emulator: `export PATH="/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH"; unset GOOGLE_APPLICATION_CREDENTIALS; npm run build && npm run test:emulator`.
3. Next: independent review (give the reviewer the brief and `git diff 350622a..HEAD`), then the owner's decisions above. Do not run `infra/*` or `test-phases/*.mjs` without approval.
