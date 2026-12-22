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

## Next steps

1. **Phase 3E** (local implementation of the signature check and the destination guard library) is running on its own branch. It needs Sol Medium security review before integration.
2. **Owner questions in plan section 14.** Q10 (stream-route request logging) and Q13 (wiring the guard into the three phase scripts) affect local code; the others gate live steps only.
3. **Deploy-web workflow variables** (Phase 3A follow-up). Setting them still needs owner approval.

## Resume instructions

Read `AGENTS.md`, this file, then `git log --oneline -8` on `faheem` and `git status`. Phase 3E's branch is reported in its delegated task result; merge it only after its review passes and the owner approves.
