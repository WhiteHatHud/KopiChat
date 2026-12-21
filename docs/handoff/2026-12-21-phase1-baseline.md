# Handoff: Phase 1, project context and local baseline (2026-12-21)

Scope owner: Twilio Voice/SMS and SendGrid email integration (local testing, security, reliability, docs).
Out of scope: community event recommendations (teammate-owned), all live provider and cloud actions.

## State

| Item | Value |
| --- | --- |
| Working branch | `t3/project-context-baseline` (local only, not pushed) |
| Base commit | `bb484849df88f4ea37d57a9ee064559fe8b88c70` |
| `faheem` / `origin/faheem` / `main` | all at `bb48484`; nothing new since the Phase 0 audit |
| Phase 0 audit | read-only, at `bb48484`; delivered in a T3 thread ("KopiChat Voice and SMS audit"), no file committed |

## What changed in Phase 1

- `AGENTS.md`: shared, provider-neutral project rules (12 conventions, safety constraints, commands).
- `CLAUDE.md`: imports `@AGENTS.md`, plus Claude-Code-only notes.
- `docs/handoff/2026-12-21-phase1-baseline.md`: this file.

No application code, config, `.gitignore`, or provider adapter was changed.

## Local baseline (Node v26.13.0, npm 11.20.0)

Dependencies: `npm ci --ignore-scripts` (lockfile install, lifecycle scripts disabled). 468 packages, exit 0.

| Command | Result |
| --- | --- |
| `npm run check` (typecheck + Vitest) | Pass. 103 files passed, 1 skipped (104); 1477 tests passed, 36 skipped (1513). Matches README's "103 suites / 1,477 passing". |
| `npm run build -w @kopichat/web` | Pass. Warning only: `three` (588 kB) and `index` (662 kB) chunks exceed Vite's 500 kB limit. |
| `npm run build` (root `tsc -b`) | Pass. |

Skipped tests are emulator-gated: `services/api/test/store.contract.test.ts` needs the Firestore emulator; `services/api/test/migrateOrganizations.test.ts` needs the Firestore and Auth emulators. They run via `npm run test:emulator` (local `demo-kopichat` project), which was outside this baseline.

Known gaps, not fixed: local Node 26 vs `node:22-slim` in the `Dockerfile`; root `firebase ^13.4.0` vs `apps/web` `firebase ^12.4.0`; large web chunks.

Not run on purpose (they touch real services or credential-bearing config): `test-phases/*` including phase 1 `--dry-run`, `npm run demo:companies`, `infra/*`, `firebase deploy`.

## Decisions

1. `AGENTS.md` is the single shared rule file. `CLAUDE.md` imports it and adds nothing project-specific, so Codex, Gemini and OpenCode read the same rules.
2. Architecture and config are linked, not copied: README, `docs/adr/`, `docs/*.md`, `test-phases/README.md` stay the source of truth.
3. The context canary is an optional per-person mechanism. The shared file names no token. Personal tokens stay in each contributor's untracked personal agent config.
4. Handoffs live in `docs/handoff/` as dated files.
5. Authoring and review: `AGENTS.md`/`CLAUDE.md` drafted by `claude-sonnet-5-5` (medium), reviewed read-only by `gpt-6.2-sol` (medium). No blockers; its 4 should-fix items and 2 nits were applied. The reviewer re-ran `npm run check` and got the same counts.

## Open decisions and blockers

- Personal canary: owner decided it stays personal and is not a Phase 1 blocker. It is not configured yet; global config is unchanged by owner instruction. `CLAUDE.local.md` is not in `.gitignore`.
- Integration to `faheem`: waiting on owner review of this branch.
- Live Twilio/SendGrid credentials, `+65` numbers, and sender verification are outside local scope; the next phase can proceed with mocks only.

## Proposed next tasks (Phase 2, mocks only, TDD)

1. Map the current Twilio SMS/Voice and SendGrid paths end to end (`services/notifier/src/channels.ts`, `services/notifier/src/worker.ts`, `services/telephony/src/`, `packages/core/src/alertPlanner.ts`) against existing tests; list untested branches. Review only, no edits.
2. Agree the public interfaces under test (notifier channel adapters, telephony webhook routes) before writing tests.
3. Add failing tests for the gaps found: SendGrid error/retry handling, Twilio SMS failure and status callbacks, consent and demo-destination gating on every channel. Then implement minimal fixes.
4. Write a local-only SendGrid test harness that matches the `test-phases/` pattern and defaults to a dry run with a mocked HTTP client.
5. Independent review (different provider) of each adapter change; update docs and handoff.

## Resume instructions for the next agent

1. Read `AGENTS.md`, then this file.
2. In the task worktree, run `git status` and `git log --oneline -3`. Expect branch `t3/project-context-baseline` on top of `bb48484`.
3. `npm ci --ignore-scripts && npm run check`. Expect 1477 passed / 36 skipped.
4. Don't push, merge, or touch `faheem` until the owner approves. Don't read `.env*`. Don't run anything that dials, sends, deploys, or writes to `kopichat-cfb13`.
5. The Phase 2 plan needs owner approval before any code change. Separate Twilio and SendGrid worktrees start only after this branch is merged into `faheem`.
