# Handoff: Phase 3D Twilio WebSocket signature plan (2026-12-22)

## Branch and base

- Branch: `t3/phase3d-ws-signature-plan`, worktree `/home/nitecry7/.t3/worktrees/KopiChat/t3-phase3d-ws-signature-6c77b4bc02934732`. Base `d0a5297` (`origin/faheem`).
- Documents only. No code, config, script, deploy, tunnel or live call. `.env` files and `test-phases/*`, `infra/*` were read (the scripts, never the env files) and never run.

## What changed

- New [docs/verification/twilio-ws-signature-plan.md](../verification/twilio-ws-signature-plan.md): documentation findings, design, modes, emergency analysis, tests, rollout, destination allowlist, files, risks, estimate, acceptance criteria, open questions.
- New draft [ADR 0009](../adr/0009-twilio-media-stream-signature-verification.md), Status: Proposed.
- (Revision 2 rewrote sections 0, 3.1 to 3.7, 4 to 10, 12 to 14.) One link each from README "What To Do Next" step 0 and provider plan Phase E.

## Revision 2 (after Sol's review of `4adbb6f`)

The plan and ADR 0009 were revised: no deployed `report` or unsigned phase (fail-closed discovery with an approved candidate set and diagnostics); deployment readiness checks D1 to D8 over both deploy scripts; conditional outage and emergency statements; coordinated token cutover; whole-path logging policy; stronger tests (spies, Host independence, duplicate headers, same-attempt replay, first-bind, legacy, logging, cutover); allowlist guard kept inside `test-phases` with dial-boundary tests; twilio-node R6 corrected. ADR 0009 stays Proposed. ADR 0006 supersede note and the `AGENTS.md` table entry are follow-ups **on acceptance**. Open questions are renumbered in plan section 14 (Q1 to Q10).

## Revision 3

Second review round: readiness split into Gates A (pre-deploy), B (read-back), C (observation) with per-step applicability and an expected-fail drill; mandatory production confirmation call; A4 account check without printing secrets; token recovery split at promotion; drill queue `max-attempts 1`; dial-step refactor so all four dial paths are testable; T-L split; R17/R18 updated. Questions are Q1 to Q13 in plan section 14.

## Key findings (details and URLs in the plan, section 1)

- Twilio documents `X-Twilio-Signature` on Media Streams handshakes (verified, not observed). The signed URL form is **not** documented (assumed, to observe). `<Stream url>` takes no query, so the signature is constant per URL and token.
- `twilio-node` `validateRequest` would try `wss://host/path` and `wss://host:80/path` only, so it does not cover the needed forms.
- A rejected upgrade burns `MAX_STREAMS` attempts, ends in the apology and retry, does not trip the breaker, and means no emergency detection until rolled back. Existing emergencies still bridge.
- Four `test-phases` dial sites bypass ADR 0005: `phase1-ring-test.mjs:131/:139` and `:167`, `phase2-webhook-test.mjs:183/:197`, `phase3-voice-test.mjs:696/:697`.

## Tests

None run (no code). `npm run check` was not needed for a documents-only change.

## Decisions to take (open questions, plan section 14)

Q1 production first deploy mode; Q2 budget for up to three or four short calls; Q3 telephony-side never-admitted signal; Q4 `<Stream statusCallback>`; Q5 second token on telephony; Q6 self-attested versus registered allowlist; Q7 throwaway versus existing non-production project.

## Follow-ups not done (outside file ownership)

- Supersede note in ADR 0006 section 3.
- Add ADR 0009 to the `AGENTS.md` docs table.
- ADR 0006:42 (does `stop` precede close on hang-up) is still open.

## Next steps

Owner approves the plan (AGENTS.md section 2) and answers the questions. Independent review by Codex Sol. Then implement test-first (plan section 9), review, and only then request approvals for E1 onward.

## Resume

Read `AGENTS.md`, this file, the plan, then `git log --oneline -3` and `git status`.

Third review round: A4 redesigned (Account SID and token fetch plus an account-scoped key inventory read; Standard keys cannot read Accounts or Keys); rotation drill split into E7R with its own two-call approval and budget; drill queue control sets `max-attempts 1` and `max-retry-duration 0s`; the four dial branches move into exported entry points tested directly. Questions Q2, Q11, Q12, Q13 changed; Q14 added.
