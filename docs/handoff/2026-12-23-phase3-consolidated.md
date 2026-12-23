# Phase 3 consolidated handoff (3A to 3F)

- **Branch:** `faheem` (pushed to `origin/faheem` at the end of Phase 3F). `main` is unchanged at `7d62b7e`; nothing was merged into it.
- **Date:** 2026-12-23
- **Scope:** local only throughout. No real call, SMS or email, no provider spend, no deployment, no public tunnel, no change to Firebase project `kopichat-cfb13`, and no credential file was read. Every `infra/` script ran only against stub `gcloud` and `curl`.
- **Next phase:** [Phase 4 live verification checklist](../verification/phase4-live-verification-checklist.md). Every live step in it needs its own owner approval.

This file is the entry point. The phase handoffs it links hold the detail.

## What each sub-phase delivered

| Phase | Delivered | Handoff | Independent review |
| --- | --- | --- | --- |
| 3A | Workstream C (call outcome consistency) and the two verification plans merged into `faheem`; AI co-author trailers removed from the unpublished branches before the merge | [3A](2026-12-22-phase3a-integration.md) | Sol, five rounds on Workstream C |
| 3B | `firebase-tools` 16.0.1 pinned; Firestore emulator tests for ADR 0008 (contention, forced interleavings, rollback, the five-candidate limit, after-stream emergency precedence); a guard that refuses non-local hosts and non-`demo-*` projects | [3B](2026-12-22-phase3b-firestore-emulator.md) | Sol Medium; one blocker and four important findings fixed |
| 3C | Browser verification of Workstream C with synthetic fixtures; fix for a dropped or failed stream shown as "Talked"; allowlist-based family privacy assertions | [3C](2026-12-22-phase3c-frontend-verification.md), [report](../verification/phase3c-frontend-verification.md) | Sol Low, two rounds |
| 3D | Plan for Media Stream signature verification and live-test destination safeguards; ADR 0009 (Proposed) | [3D](2026-12-22-phase3d-ws-signature-plan.md), [plan](../verification/twilio-ws-signature-plan.md) | Sol Medium, three rounds |
| 3E | Gateway signature check (`off`, `report`, `enforce`; only `enforce` starts on Cloud Run); fixed-field logging; non-stream upgrades refused; `test-phases` destination guard library | [3E](2026-12-22-phase3e-ws-signature-impl.md) | Sol Medium, three rounds; approved with two notes (below) |
| 3F | Deploy scripts can start a signing gateway (Gate A before any change, pinned token, shared stream URL); dispatch stays paused until an explicit, revision-bound step; Gate B read-back and A4 helpers; Gate C on a paused queue; all four `test-phases` dials through `TEST_DESTINATION_ALLOWLIST`; stream route request log reduced to `{method, route}` | [3F](2026-12-23-phase3f-deploy-readiness.md) | Sol, three rounds; the orchestrator fixed round 3 under the escalation rule, Sol Low confirmed with two important findings, fixed in `1c089e1` and not re-reviewed |

The owner approved plan questions Q10 (request logging) and Q13 (dial entry points) for 3F, and the AGENTS.md rule that substantive frontend changes need browser verification (`cc3fbc2`).

## How the six voice-gateway test failures were resolved (3B)

1. **Symptom.** After `firebase-tools` was installed, six voice-gateway tests that open a WebSocket through `injectWS` got HTTP 400 instead of an upgrade.
2. **Cause.** Installing `firebase-tools` raised the hoisted `ws` from 8.22.0 to 8.23.4. `ws` 8.23 compares the `Sec-WebSocket-Version` header as a string. The `injectWS` helper in `@fastify/websocket` 11.3.1 sent the number `13`, so the handshake failed. Real upgrades always carry string headers, so production was not affected.
3. **Fix.** `@fastify/websocket` 11.3.8, which sends the header correctly. It is within the existing `^11.3.1` range, so only `package-lock.json` changed (commit `a2f7cf5`).
4. **Check.** All six passed again, the full suite and emulator suite passed, and the 3B reviewer found no incompatibility in KopiChat's use of either package.

## Test results on the final `faheem` (merge `95016c5`)

| Command | Result |
| --- | --- |
| `npm ci` | clean (npm's install-scripts notice only) |
| `npm run check` | typecheck clean; 127 files passed, 4 skipped; 2,445 passed, 64 skipped |
| `npm run build` | clean |
| `npm run build -w @kopichat/web` | clean (existing chunk-size warning) |
| `npm run test:emulator` | 131 files, 2,509 passed, 0 failed |

Emulator runs need Java 25 by `PATH` prefix only (the system `java` stays on 21): `export PATH="/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH"; unset GOOGLE_APPLICATION_CREDENTIALS; npm run build && npm run test:emulator`. Use `export`, not `env PATH=...`, because this machine's `PATH` contains spaces.

## Safeguards now in place

- **Signature check.** On Cloud Run only `enforce` starts, and a refused upgrade does no store, session, Gemini or emergency work. ADR 0009 stays **Proposed** until the signed URL form is observed in an approved live call.
- **Gate A** runs before any change in both deploy scripts: `enforce`, approved forms, a pinned token version, the stream URL derived from one definition, no `FORCE_LIVE_DROP`, and the full rendered `--set-env-vars` and `--set-secrets` strings validated.
- **Call path stays shut until confirmed.** The deploy scripts only ever pause the dispatch job and the `outbound-calls` queue. The gateway is read back before telephony points at it. `infra/deploy-code.sh` refuses `voice-gateway`. The Gate C confirmation call runs one named task on the paused queue (`infra/run-gate-c-call.sh`). `infra/enable-dispatch.sh` is the only step that enables dispatch. It needs an operator-composed `GATE_C_CONFIRMED=<project>:<gateway revision>:<telephony revision>` that matches what serves now, and it re-reads both services afterwards, pausing the job again if anything moved.
- **Emergency path untouched.** The `emergency-calls` and `notifications` queues are separate and no script pauses or resumes them. The spend cap never blocks an emergency (ADR 0002, `budgetGuard.ts`).
- **Live-test destinations.** All four dial paths in `test-phases` refuse any number outside `TEST_DESTINATION_ALLOWLIST`, and refuse every number if the list is missing or malformed. Tests use mocked dialling only.
- **Consent, organisation isolation and the demo sandbox (ADR 0005)** are unchanged.

## Review notes carried forward (not blockers)

- 3E: the test-only `injectWS` fallback in `app.ts` reads a private `@fastify/websocket` symbol. A rename would fail tests, not production.
- 3E: the older `session.ts` catches for store, recording, emergency and breaker failures still log provider `err.message`. No path copying a quote, audio or credential was found, but provider text is not sanitised.
- 3F: the post-enable re-check in `enable-dispatch.sh` narrows the race with a concurrent rollout but cannot close it. Run it with one operator and nothing else deploying.

## Not verified (needs Phase 4 approvals)

- Every `infra/` script on real `gcloud`, Cloud Run, Cloud Tasks and Secret Manager, including the `describe --format=json` shape Gate B reads and the `run.googleapis.com/urls` annotation.
- Whether Cloud Tasks accepts `--max-retry-duration 0s`, and whether `tasks.run` dispatches on a paused queue in practice (documented by Google, not observed).
- Twilio's signed URL form for `wss`, and what Twilio does after a refused upgrade.
- Whether Cloud Run keeps traffic off a revision that fails to start.
- The A4 account check against Twilio.
- Production Firestore indexes and contention (the emulator enforces neither).

## Housekeeping

- **Luna's superseded worktree** was removed after its only unique content, an uncommitted 39-line Workstream C draft, was preserved as commit `1791b5a` on local branch `t3/call-outcome-consistency`. Nothing else was unique.
- **Example numbers.** Operator-facing usage text in `infra/seed-test-resident.mjs` and `infra/set-demo-destinations.mjs` now uses `+65XXXXXXXX`. About 30 mocked test files still use plausible `+659…` numbers. They never dial, but replacing them with clearly fictional values is an optional follow-up. `scripts/local-preview.mjs` uses `+6561230000`, which was not confirmed unassigned.
- **Deploy-web workflow variables** (from 3A) are still unset; setting them needs owner approval.

## Open owner decisions

- Budget: keep USD 5 and defer the rotation drill and B6/B7, or raise to about USD 8 (plan Q2 and Q14; checklist section 4).
- Plan Q3, Q4, Q5, Q7, Q8, Q9, Q11 and Q12 (listed in the checklist, section 7).
- Whether a separately approved `FORCE_LIVE_DROP` drill path is wanted, now that Gate A refuses it.
- Approval of `tasks.run` on the paused queue as the Gate C operational step.

## Resume instructions

1. Read `AGENTS.md`, this file, then `git log --oneline -12` and `git status` on `faheem`.
2. Run the local gate in the test results table above.
3. Do not run anything under `infra/` or `test-phases/`, and do not push to `main`, without the owner's approval. Phase 4 starts at step 1 of the checklist once its approvals are recorded.
