# 0007. Provider authentication failures and controlled notification recovery

- Status: accepted
- Date: 2026-12-21
- Related: ADR 0002 (do not dial a call known to fail), ADR 0005 (demo destinations), `docs/CONSENT_AND_PRIVACY.md`

## Context

Provider 401/403 responses indicate a configuration problem and should not consume the normal retry budget. Operators need a reviewable way to recover entries after fixing credentials, while avoiding stale or emergency alerts being sent without explicit attention.

## Decision

SendGrid and Twilio notifier 401/403 responses become permanent `provider_auth` failures. Network errors, timeouts, 429, and 5xx remain retryable. Entries remain in the outbox as `failed`, with structured logs that do not contain destinations, message content, or secrets.

Recovery has a review step that lists entry id, channel, recipient type, urgency/kind, age, case id, and eligibility without addresses or bodies. Operator review means the caller passes explicit confirmed ids after a review call; apply revalidates eligibility and does not use a stored review token. Case relevance checks only that the linked case exists, belongs to the same organization, and is not closed. The default age bound is 60 minutes, configurable from 1 to 1440 minutes. Emergency and stale entries require additional per-id confirmation; stale entries are excluded unless explicitly overridden. Requeued entries go through the ordinary notifier worker, which rechecks organization verification, sandbox destination, and consent gates. Recovery retains the prior `lastError` until the next attempt.

Recovery preserves the previous attempt count so the Cloud Tasks name is fresh and later stale-sweep retries continue with a new task name. Attempts therefore remain a lifetime dispatch count across recovery rather than resetting to zero. Consequence: an entry that failed auth at or near `MAX_DELIVERY_ATTEMPTS` gets one send after recovery and no transient retries; a transient failure then leaves it `failed`, and the operator can review it again.

Delivery is at-least-once: a crash after provider acceptance but before the outbox status write can cause a resend. Recovery may also resend if an earlier provider 401/403 response was misleading. This design does not claim exactly-once delivery.

## Alternatives considered

- Retry 401/403 automatically: rejected because fixed credentials require operator action and retries obscure the configuration fault.
- Bulk requeue all failed messages: rejected because stale and emergency messages need explicit review.
- Exactly-once delivery: not promised because provider acceptance and local status persistence cannot be committed atomically.

## Consequences

Operators can inspect and selectively recover provider-auth failures without exposing personal message data in the review output. Recovery remains subject to current worker gates. Operators must account for possible duplicate delivery in the provider-acceptance crash window.
