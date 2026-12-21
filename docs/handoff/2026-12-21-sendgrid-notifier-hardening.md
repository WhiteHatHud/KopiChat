# SendGrid notifier hardening handoff

- Branch: `t3/sendgrid-notifier-hardening`
- Base commit: `01fd88d`
- Status: partial; B1 and B2 implemented, B3–B9 not completed.

## Changes

- SendGrid and Twilio SMS/voice classify HTTP 401/403 as permanent `provider_auth`; 429 and 5xx remain retryable.
- The notifier logs a structured provider-auth configuration error with outbox id, channel, and code, without logging the provider message or destination.
- Added channel classification and worker persistence tests.

## Tests

- Baseline before edits: `npm run check` passed 1477, skipped 36.
- B1 red test failed first as expected: Twilio 401/403 were retryable.
- Focused suites: 52 passed.
- `npm run typecheck` passed after the B1/B2 edits. Full final check/build not run.

## Decisions and blockers

- Recovery max age should be a function option (default 60 minutes) to avoid changing `.env.example`, which is outside Workstream B file ownership.
- Store case model exposes `StoredCase.status` and `closedAt`; recovery eligibility should require the linked case to exist, match `entry.orgId` (or resolved resident org when absent), and not have status `closed`.
- No independent review was completed.

## Next steps

1. Implement and test B3 review/apply recovery, including explicit emergency/stale overrides and OIDC protection if exposed by route.
2. Complete B4–B9 characterization/regression/integration tests; fix only reproduced issues.
3. Add ADR 0007 for auth failure and recovery policy.
4. Run `npm run check` and `npm run build`, obtain independent review, then update this handoff with final results.

## Resume

Run `git status --short --branch`, then continue B3 in `services/notifier/src/worker.ts` and the owned outbox store files. Keep the task's ownership restrictions and use synthetic data with mocked senders only.
