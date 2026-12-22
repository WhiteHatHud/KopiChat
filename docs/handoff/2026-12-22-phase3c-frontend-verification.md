# Phase 3C handoff: frontend verification of Workstream C (2026-12-22)

- Branch: `t3/phase3c-frontend-verification`; base `d0a5297` (`faheem`).
- Scope: verification only. Added a synthetic preview fixture, a hand-run browser script, a report and evidence PNGs. No change to `apps/web/src`, `services/*/src`, `packages/*` or `scripts/local-preview.mjs` (the existing `PREVIEW_FIXTURE` hook was enough).
- Report: [docs/verification/phase3c-frontend-verification.md](../verification/phase3c-frontend-verification.md). Evidence: `docs/verification/evidence/phase3c/`.
- Result: all scenarios pass except **D1**: case-page call rows show a green "Talked" chip for calls that ended `stream_dropped` or `gateway_error`, although "Talked in N of M" and the Calls indicator count them as faults (`CaseCalls.tsx` ignores `reach` for the chip). Not fixed (out of scope; needs a web owner and a test).
- Tooling note: Playwright MCP and Chrome DevTools MCP could not start (no Chrome binary). A cached Chromium plus `playwright-core` from the npx cache ran `scripts/preview-fixtures/verify-call-outcomes.mjs`. No dependency was added; adding a browser test runner needs owner approval (proposal: a small Playwright spec for the case-row chip and the Call Now backoff, using this fixture).
- Resume: `npm ci --ignore-scripts && npm run build`, then `PREVIEW_FIXTURE=scripts/preview-fixtures/call-outcomes.mjs npm run preview:local`, then open `/staff/residents` and `/staff/cases/p3c-case-a`. Fixture times are relative to start-up, so restart it before re-checking. Stop the server by its own process id.
- Remaining: fix D1, independent review of this change (AGENTS.md section 6 does not require it for a verification-only change, but the reviewer was requested), owner approval to merge.
