# KopiChat agent and contributor rules

Shared rules for every coding agent (Claude, Codex, Gemini, OpenCode) and every human contributor. Provider-specific and personal preferences do not belong here. Read this file first, then the latest handoff in `docs/handoff/` if one exists.

## 1. Architecture and docs

KopiChat is a daily voice check-in platform for Singapore Active Ageing Centres (AACs) and families. It is an npm workspaces monorepo (Node >=22.12, TypeScript, Vitest). Domain logic lives in `packages/`, deployable Cloud Run services in `services/`, the staff and family web app in `apps/web`. Workspace packages:

| Package | Path | Role |
| --- | --- | --- |
| core | `packages/core` | Domain rules (I1-I5), alert planning, PDPA, budget guard |
| store | `packages/store` | Firestore (`firestore.ts`) and in-memory (`memory.ts`) stores |
| cloud | `packages/cloud` | Cloud Tasks helpers, OIDC verification |
| api | `services/api` | Fastify REST API (staff, family, demo seeding) |
| telephony | `services/telephony` | Twilio dialling, webhooks, emergency bridge |
| voice-gateway | `services/voice-gateway` | Twilio Media Streams to Gemini Live bridge |
| analyzer | `services/analyzer` | Post-call analysis, media retention purge |
| notifier | `services/notifier` | Outbox worker: SMS, voice alert, SendGrid email, FCM |
| web | `apps/web` | React + Vite + Three.js app |

Do not duplicate these docs; link to them.

| Topic | Where |
| --- | --- |
| Architecture, Firestore schema, layout, local dev modes, next steps | [README.md](README.md) |
| Live session resumption | [ADR 0001](docs/adr/0001-live-session-resumption-and-context-compression.md) |
| Do not dial a call known to fail | [ADR 0002](docs/adr/0002-do-not-dial-a-call-we-know-cannot-work.md) |
| Cost ledger pricing | [ADR 0003](docs/adr/0003-price-the-ledger-at-list-not-at-the-invoice.md) |
| Organizations, accounts, verification | [ADR 0004](docs/adr/0004-organizations-and-accounts.md) |
| Demo orgs: registered test phones only, masked numbers | [ADR 0005](docs/adr/0005-demo-organizations.md) |
| Stream end reasons, emergency leg outcomes | [ADR 0006](docs/adr/0006-stream-end-reasons-and-emergency-leg-outcomes.md) |
| Provider auth failures and recovery | [ADR 0007](docs/adr/0007-provider-auth-failures-and-recovery.md) |
| Connection attempts, atomic signal ownership | [ADR 0008](docs/adr/0008-connection-attempt-lifecycle.md) |
| Consent and PDPA | [docs/CONSENT_AND_PRIVACY.md](docs/CONSENT_AND_PRIVACY.md) |
| AI spend ceiling | [docs/COST_CONTROL.md](docs/COST_CONTROL.md) |
| Demo AACs | [docs/DEMO_COMPANIES.md](docs/DEMO_COMPANIES.md) |
| Twilio and Gemini phase harness (places real calls) | [test-phases/README.md](test-phases/README.md) |
| Env variable names | [.env.example](.env.example) |

## 2. Plan before substantive work

For multi-file, behavior, schema, provider, or security changes, write a plan before editing code. The plan lists: files to touch, interfaces affected, tests to add or change, and risks. Get it acknowledged by the task owner. Doc fixes and typo fixes are exempt.

## 3. Clarify, do not guess

If the repo evidence and the brief leave a decision open, ask targeted questions and name a recommended option. Do not pick silently. Record the answer in the plan, the PR description, or the handoff.

## 4. Reason from evidence

- Support claims with `file:line`, an ADR, or a test. Mark each claim verified or assumed.
- Do not invent APIs, env vars, routes, or model IDs. Grep for them first. `.env.example` and the service `config.ts` files are the source for variable names.
- If you cannot verify something, say so in the output instead of filling the gap.

## 5. Test-driven development

For behavior changes, write or adjust a failing Vitest test at the public interface first, then implement. Public interfaces are: service HTTP routes, exported package functions, and provider adapter interfaces (for example `ChannelSender` in `services/notifier/src/channels.ts`, `TwilioVoiceClient` in `services/telephony/src/twilio.ts`). Agree the interface under test in the plan, and confirm the new test fails before implementing.

- Tests live in `<workspace>/test/*.test.ts`.
- Mock providers: Twilio, SendGrid, FCM, Gemini. Use the in-memory store `packages/store/src/memory.ts` instead of Firestore.
- Tests must not need network access or credentials.
- `npm run check` runs the typecheck plus every Vitest suite.

## 6. Independent review

Changes to provider adapters, alert routing, consent or PDPA, auth, telephony webhooks, or cost guards need review by someone who did not write them, ideally a different model or provider. Give the reviewer the brief and the diff, not the author's conclusions. Record findings and their resolution in the PR or handoff.

## 7. Task, worktree, and team ownership

- One task, one branch or worktree, one owner. Declare the files you may touch up front and do not edit outside that scope.
- Never use bare `git stash`. If you must, use `git stash push -u -m "<unique-tag>"` and restore with `git stash apply <sha>`. Prefer a temporary WIP commit.
- The community event recommendations feature belongs to a teammate. Do not modify it without coordination.
- Twilio Voice and SMS plus SendGrid email integration, their local testing, security, reliability, and docs belong to the integration owner.
- The integration branch is `faheem`. Feature work lands there through reviewed changes.
- Do not commit, push, merge, or force-push without explicit owner approval, unless your task says otherwise.

## 8. Docs and constraints audit

Before finishing, check the change against `README.md`, the ADRs, `docs/CONSENT_AND_PRIVACY.md`, and `docs/COST_CONTROL.md`. Update the docs in the same change when behavior or config changes. Add an ADR for a significant decision, copying the format of the existing ones in `docs/adr/` (title, Status, Date, Related, then Context, Decision, Alternatives considered, Consequences).

## 9. Handoff and context recovery

Write handoffs to `docs/handoff/YYYY-MM-DD-<topic>.md`. Include: branch, base commit, what changed, test results, decisions made, blockers, next steps, and exact resume instructions.

When resuming work, read in this order before acting: `AGENTS.md`, the latest file in `docs/handoff/`, then `git log` and `git status`.

## 10. Definition of done

- `npm run check` passes, or pre-existing failures are listed unchanged with their output.
- `npm run build -w @kopichat/web` passes for any change that touches `apps/web` or its API types.
- New or changed behavior has tests.
- Docs are updated (section 8).
- Independent review is done for the change types in section 6.
- No secrets, real phone numbers, or real addresses in the diff, logs, or docs.
- A handoff is written if work is unfinished or passes to someone else.

### Frontend changes

Substantive changes to `apps/web` behaviour or UI need browser verification against `npm run preview:local` with synthetic fixtures only. Use Playwright or Chrome DevTools, and record the scenarios checked and the evidence in the handoff. See [the Phase 3C report](docs/verification/phase3c-frontend-verification.md) for an example. Visual design work follows `PRODUCT.md` and `DESIGN.md` where they exist. Creating those documents or changing the design system needs the frontend owner's approval.

## 11. Context canary (optional, per person)

A contributor may configure a private canary in their agent's personal, untracked instructions and ask the agent to emit it at the start of its first reply after reading this file. This file defines no token or form of address, and no personal canary may be committed.

If your personal canary is configured but missing from an agent's first reply, assume project context was not loaded and re-prompt.

## 12. Skills and tools on demand

Load skills, plugins, and MCP tools only when the task needs them. Do not preload. Do not install new skills or change global agent configuration without owner approval.

## Safety and integration constraints

- **Local by default.** Develop with synthetic records and mocked provider responses (`packages/store/src/memory.ts`, `npm run preview:local`). Do not place real calls, send real SMS or email, deploy, modify live Firebase project `kopichat-cfb13`, create paid resources, or open public tunnels without explicit owner approval.
- **These touch real services:**
  - `test-phases/phase1-ring-test.mjs`, `phase2-webhook-test.mjs`, `phase3-voice-test.mjs` place real calls. Skip them during local work, including phase 1 `--dry-run`, which loads credential-bearing config and prints Twilio identifiers. See `test-phases/README.md`.
  - `npm run demo:companies` (runs `infra/seed-demo-companies.mjs`).
  - Everything in `infra/` (`deploy-*.sh`, `seed-*.mjs`, `set-*.mjs`, `migrate-*.mjs`, `verify-organization.mjs`, and the rest).
  - `firebase deploy`.
- **Secrets.** Keep them only in gitignored `.env*` files (`.gitignore` ignores `.env`, `.env.*` except `.env.example`) or GCP Secret Manager. Never put them in chat, docs, commits, or logs. Refer to variables by name only. Do not open `.env`, `.env.local`, or `test-phases/.env.local`.
- **Reuse existing adapters.** Twilio voice is in `services/telephony/src/twilio.ts`. Twilio SMS, Twilio voice alerts, SendGrid email, and FCM push are in `services/notifier/src/channels.ts` (`TwilioSms`, `TwilioVoiceAlert`, `SendGridEmail`, `FcmPush`). Extend these; do not rebuild the architecture.
- **Preserve routing and consent.** Do not weaken:
  - AAC staff and next-of-kin alert routing in `packages/core/src/alertPlanner.ts` (`composeCaseAlerts`) and the outbox worker `services/notifier/src/worker.ts`.
  - PDPA consent gating (`docs/CONSENT_AND_PRIVACY.md`; telephony consent tests in `services/telephony/test/consent.test.ts`).
  - Demo and sandbox policy (ADR 0005): demo orgs reach only registered test destinations (`isSandboxOrg`, `isTargetAddressPermitted` in `packages/store/src/accounts.ts`) and API responses in demo contexts mask phone numbers (`redactPhonesInObject` in `packages/core/src/phonePrivacy.ts`).
  - Do-not-dial and spend guards (ADR 0002, `packages/core/src/budgetGuard.ts`). Emergency escalation is never blocked by the spend cap.

## Commands

Node >=22.12. Details are in [README.md](README.md) (Collaborator Onboarding & Local Development).

| Command | Purpose |
| --- | --- |
| `npm ci` | Install exactly from the lockfile |
| `npm run check` | Typecheck plus all Vitest suites |
| `npm run build` | Build TypeScript packages and services (`tsc -b`) |
| `npm run build -w @kopichat/web` | Production web bundle |
| `npm run preview:local` | Zero-key in-memory API and Vite web preview at `http://127.0.0.1:5190` |
