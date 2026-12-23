# Phase 3 integration (3B, 3C, 3D into `faheem`)

- **Branch:** `faheem`
- **Base:** `d0a5297` (Phase 3A integration, `origin/faheem`)
- **Date:** 2026-12-22
- **Scope:** local only. No live provider calls, no SMS or email, no deployment, nothing merged into `main`.

## What was merged

| Merge | Branch | Content | Independent review |
| --- | --- | --- | --- |
| `d382fe1` | `t3/phase3b-firestore-emulator` | `firebase-tools` 16.0.1 pinned; Firestore emulator tests for ADR 0008 (contention, forced interleavings, rollback after staging, the five-candidate limit, after-stream emergency precedence); a guard that refuses non-local hosts and non-`demo-*` projects; `@fastify/websocket` 11.3.8 lockfile fix. [Handoff](2026-12-22-phase3b-firestore-emulator.md) | Sol Medium: one blocker and four important findings, all fixed in `4ee33f4`, spot-checked by the orchestrator |
| `e2ccbdc` | `t3/phase3c-frontend-verification` | Browser verification of Workstream C with synthetic fixtures; fix for the case-row chip showing a dropped or failed stream as "Talked" (`apps/web/src/callRow.ts`); alert count grammar; allowlist-based family privacy assertions with saved output. [Report](../verification/phase3c-frontend-verification.md), [handoff](2026-12-22-phase3c-frontend-verification.md) | Sol Low, two rounds; the last finding (denylist privacy check) fixed in `ef19e16` and verified by the orchestrator |
| `bbb9359` | `t3/phase3d-ws-signature-plan` | Plan for Twilio Media Streams WebSocket signature verification and the `test-phases` destination allowlist; ADR 0009 (Proposed). Documents only. [Plan](../verification/twilio-ws-signature-plan.md), [handoff](2026-12-22-phase3d-ws-signature-plan.md) | Sol Medium, three rounds; final corrections `a6764a6` checked by the orchestrator against the remaining findings |

One conflict in `README.md` (the step 0 follow-ups) was resolved by keeping the Phase 3B emulator results and rewriting the WebSocket line to match the revised plan. The old "report-only mode first" wording was removed, because the plan now runs only `enforce` on any reachable endpoint.

## Dependency note

Installing `firebase-tools` raised the hoisted `ws` from 8.22.0 to 8.23.4. `ws` 8.23 compares `Sec-WebSocket-Version` as a string, and the `injectWS` test helper in `@fastify/websocket` 11.3.1 sent the number `13`, so six voice-gateway tests got HTTP 400. The fix is `@fastify/websocket` 11.3.8, which is within the existing `^11.3.1` range, and only the lockfile changed. Real HTTP upgrades always send string headers. The reviewer found no incompatibility in KopiChat's use of either package.

## Test results on the integrated branch

| Command | Result |
| --- | --- |
| `npm ci` | clean |
| `npm run check` | typecheck clean; 114 files passed, 4 skipped; 1,812 passed, 64 skipped (1,876) |
| `npm run build` | clean |
| `npm run build -w @kopichat/web` | clean (existing chunk-size warning) |
| `npm run test:emulator` (Java 25 on `PATH`, `GOOGLE_APPLICATION_CREDENTIALS` unset) | 118 files, 1,876 passed, 0 failed |

Java: `firebase-tools` 16 needs Java 25. `openjdk-25-jre-headless` 25.0.5.1 from the Ubuntu archive is installed, and the system `java` stays on 21. Prefix only the emulator command: `PATH="/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH" npm run test:emulator`. Run `npm run build` first, because the migration test imports `dist/`.

## Not verified, still open

- Production Firestore indexes and contention behaviour (the emulator enforces neither).
- Twilio's signed URL form for `wss` and its behaviour after a refused upgrade. These need the owner-approved live steps in the plan.
- `scripts/local-preview.mjs` uses `+6561230000` as the care-team placeholder. It was not confirmed to be an unassigned number. This is an optional follow-up.

## Phase 3E (merged locally as `a81b2d7`, not pushed)

`t3/phase3e-ws-signature-impl` adds the following. [Handoff](2026-12-22-phase3e-ws-signature-impl.md).
- **Twilio Media Streams signature check** in `services/voice-gateway`:
  - Modes `off`, `report` and `enforce`. `report` is for local and test use only, and on Cloud Run only `enforce` starts.
  - In `enforce`, the request is refused before any store, session, Gemini or emergency work.
  - Logs carry fixed fields only:
    - unmatched routes, parser errors and failures before admission log no URL, query, header or client-supplied id;
    - upgrades to any route other than `/twilio/stream` are refused;
    - malformed-URL upgrades are closed within about 1 s.
  - The signature helpers moved to `packages/cloud`, and `services/telephony` re-exports them.
- **`test-phases` destination guard library** (`test-phases/lib/destinationGuard.mjs`, `dial.mjs`) with tests that use a mocked dialler. The three phase scripts are **not** wired yet; that waits for owner question Q13.

Independent review: Sol Medium, three rounds. The verdict is approve with notes.
- Rounds 1 and 2 found leaks of the query string, the URL and pre-admission ids into logs. These were fixed in `9c6f8d9` and `8f083373`.
- Follow-up note 1: the test-only fallback in `app.ts` reads a private `@fastify/websocket` symbol for `injectWS`. A rename would throw in tests rather than close cleanly. Real upgrades use `raw.socket`.
- Follow-up note 2: the existing `session.ts` catches for store, recording, emergency and breaker failures still log provider `err.message`. No path was found that copies a quote, audio or credential into them, but provider text is not sanitised. These catches predate Phase 3E.

**Deploy hazard.** A gateway built from this `faheem` refuses to start on Cloud Run. `infra/deploy-voice-gateway.sh` does not yet pass `STREAM_SIGNATURE_MODE=enforce`, `PUBLIC_STREAM_URL`, `STREAM_SIGNATURE_FORMS` or the pinned token. Do not run that script until the approved infra changes and Gates A to C in plan section 3.7 land. Whether Cloud Run keeps traffic off a revision that fails to start has not been verified.

| Command (on `a81b2d7`) | Result |
| --- | --- |
| `npm run check` | 119 files passed, 4 skipped; 2,037 passed, 64 skipped (2,101) |
| `npm run build`, `npm run build -w @kopichat/web` | clean |
| `npm run test:emulator` (Java 25) | 123 files, 2,101 passed, 0 failed |

## Next steps

**Superseded (2026-12-23):** Phase 3E and 3F are merged and `faheem` is pushed; the deploy hazard below is addressed by the 3F scripts. See the [consolidated Phase 3 handoff](2026-12-23-phase3-consolidated.md).

1. **Phase 3E** is reviewed and merged locally (see above). Pushing `faheem` with it needs owner approval because of the deploy hazard.
2. **Owner questions in plan section 14.** Q10 (stream-route request logging) and Q13 (wiring the guard into the three phase scripts) affect local code; the others gate live steps only.
3. **Deploy-web workflow variables** (Phase 3A follow-up). Setting them still needs owner approval.

## Resume instructions

Read `AGENTS.md`, this file, then `git log --oneline -8` on `faheem` and `git status`. Phase 3E's branch is reported in its delegated task result; merge it only after its review passes and the owner approves.
