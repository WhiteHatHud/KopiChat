# SendGrid notifier hardening handoff

- Branch: `t3/sendgrid-notifier-hardening`
- Base commit: `01fd88d`
- Status: implementation and validation complete for B1–B9.

## Changes

- SendGrid and Twilio SMS/voice classify HTTP 401/403 as permanent `provider_auth`; 429 and 5xx remain retryable.
- The notifier logs a structured provider-auth configuration error with outbox id, channel, and code, without logging the provider message or destination.
- Added two-step OIDC-protected recovery review/apply endpoints and exported recovery functions. Review output omits address/body, checks live same-org open cases, and apply requires explicit ids plus extra emergency/stale flags. Age bound defaults to 60 minutes and is configurable via `AUTH_RECOVERY_MAX_AGE_MIN` (1–1440).
- Added recovery tests, subject CR/LF characterization, provider callback mismatch/order regression, and worker auth-failure persistence coverage.
- Added a mocked outbox-to-SMS-and-email provider path test.
- Added ADR 0007 covering auth failures, operator recovery, and at-least-once delivery.

## Tests

- Baseline before edits: `npm run check` passed 1477, skipped 36.
- B1 red test failed first as expected: Twilio 401/403 were retryable.
- Focused notifier suites: 67 passed.
- Final `npm run check`: 1488 passed, 36 skipped (baseline 1477 passed, 36 skipped); 1489 before the vacuous test was removed.
- Final `npm run build`: passed.

## Decisions and blockers

- Recovery max age is `AUTH_RECOVERY_MAX_AGE_MIN` (default 60, 1–1440); the orchestrator approved adding its name to `.env.example`.
- Store case model exposes `StoredCase.status` and `closedAt`; recovery eligibility should require the linked case to exist, match `entry.orgId` (or resolved resident org when absent), and not have status `closed`.
- Subject CR/LF: the first characterisation test was tautological (JSON always escapes CR/LF). After review, the SendGrid subject now replaces CR/LF with a space, with a test on the sent subject.
- B8 reproduction test passed after correcting setup to first persist a delivered callback; mismatch and backward-state updates leave the receipt unchanged.
- Independent review (Claude Sonnet, two rounds): approve with fixes. Round 1 findings fixed in 10cdcf5; round 2 nits (vacuous per-channel minimal-message test removed; ADR retry-budget note; stale handoff lines) fixed by the orchestrator.
- Follow-up review fixes: enqueue failures return a distinct `enqueueFailed` bucket and are logged with outbox id only; recovery preserves attempts to avoid Cloud Tasks name collisions; review results report truncation; auth-failure filtering precedes case/resident lookups; routes validate arrays and cap confirmed ids at 200; SendGrid subjects remove CR/LF; Twilio voice auth classification, sender-only config, and family content assertions are covered.

## Next steps

1. Optional: per-channel tests of the withdrawn-sharing minimal message through `dispatchOutboxEntry` (worker tests currently pin SMS); tests for the 200-id cap, invalid `staleOverrideIds`, and the `truncated` flag.
2. Commit the current changes from the orchestrator's writable Git environment.

## Resume

Run `git status --short --branch`, review the diff, and create the proposed logical commits from the orchestrator's writable Git environment. Keep the task's ownership restrictions and use synthetic data with mocked senders only.
