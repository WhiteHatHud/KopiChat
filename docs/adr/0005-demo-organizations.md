# 0005. Demo organizations reach only registered test phones and show numbers masked

- Status: accepted
- Date: 2026-11-26
- Related: ADR 0004 (verification), `packages/core/src/phonePrivacy.ts`, `packages/store/src/accounts.ts`, `services/api/src/demoDestinations.ts`, `infra/set-demo-destinations.mjs`

## Context

KopiChat is demonstrated live to AAC partners, community care teams, judges, and colleagues over shared screens. Showing the full voice experience requires placing a real "Call now" check-in to a real `+65` handset and, during an I1 emergency walkthrough, reaching a real "next-of-kin" test phone.

Previously, presenters had only two unsatisfactory choices: a full verified production organisation (which can dial any typed number and displays raw phone numbers on screen) or synthetic demo seniors (`synthetic: true`, which are never dialled—see `docs/CONSENT_AND_PRIVACY.md` §4). Neither is safe for live demos: a single mistyped digit in a live organisation rings a stranger, and screen-sharing exposes presenters' and colleagues' personal `+65` numbers.

ADR 0004 deferred a general self-serve testing sandbox. This ADR introduces an operator-controlled **demo/sandbox organisation** mode specifically for safe live KopiChat demonstrations.

## Decision

An organisation enters demo/sandbox mode (`isSandboxOrg()` in `packages/store/src/accounts.ts`) when a KopiChat operator attaches an explicit allowlist of test destinations (`organizations/{id}.demo`) using `infra/set-demo-destinations.mjs`. Each `DemoDestination` records a short stable `id`, display `label` (e.g. `"Test phone A"`), E.164 `+65` phone and/or email address, the `holder` who consented to be rung and messaged, `consentedAt`, and the operator who recorded it (`recordedBy`). Staff cannot modify `demo` through the API (the organisation update schema rejects it), and operator updates are audited as `organization.demo_updated` with labels only.

A demo organisation must still be verified (`isOrgVerifiedForOutreach()`, ADR 0004): demo mode **narrows** what a verified organisation may reach and never widens what an unverified organisation can do.

### Outbound restrictions, enforced at every delivery boundary

| Boundary | Demo organisation behaviour |
|---|---|
| Daily scheduled check-ins (`enqueueDueCheckIns`, `executeOutboundCall`) | Never scheduled automatically; any queued scheduled task is refused (`demo_scheduled_off`) |
| Staff "Call now" (`executeOutboundCall`, plus `kopichat-api` before queuing) | Permitted only if the senior's phone is an allowlisted test destination (`isTargetAddressPermitted`); otherwise refused and recorded (`destination_not_allowed`) |
| Emergency conference bridge (`initiateEmergencyBridge`) | Only allowlisted test phones are dialled; non-allowlisted contacts are recorded on the call's legs with the refusal reason and never dialled |
| SMS, voice alerts, and email (`kopichat-notifier`) | Sent only to an allowlisted test phone or inbox; all other addresses are marked `skipped` (`destination_not_allowed`) permanently |
| Push notifications | Sent only when the registered next-of-kin contact is an allowlisted test destination |

`kopichat-api` also validates resident and next-of-kin phone inputs up front via `verifySandboxNumbers()` (`services/api/src/demoDestinations.ts`) so disallowed numbers are rejected immediately at form submission.

### Redacted phone numbers on every screen

Every `kopichat-api` response for a demo organisation passes through a single `preSerialization` hook (`redactPhonesInObject()` in `packages/core/src/phonePrivacy.ts`) rather than per-route formatting, ensuring newly added endpoints cannot accidentally leak raw phone numbers. This covers staff routes (when `x-kopichat-org` resolves to a demo organisation), next-of-kin routes returning any senior from a demo organisation, and account routes for users belonging to one.

`redactPhoneNumber()` preserves the Singapore `+65` prefix and last four digits (`+65 •••• 4567`; non-`+65` numbers render as `+•••• 4567`) so a presenter can tell test handsets apart without revealing dialable PII. The operator script refuses to register two destinations whose redacted forms would collide.

The browser never receives raw phone numbers for a demo organisation:

- `presentSandboxDestinations()` supplies registered test handsets by `id` and `label` (with redacted phone previews).
- Enrolment and edit forms submit `dest:<id>` tokens (`DESTINATION_PREFIX` in `services/api/src/demoDestinations.ts`), which `expandSandboxDestinations()` resolves back to the stored E.164 number on the server before schema validation.
- Masked numbers render as plain text rather than `tel:` hyperlinks, and staff screens display a banner indicating demo mode.

Synthetic seniors (`synthetic: true`) remain unchanged and are never dialled. The senior rung during a live demo is a real record enrolled inside the demo organisation with an allowlisted test phone and recorded PDPA consent, keeping live test calls cleanly separated from synthetic histories.

## Consequences

- Presenters can demonstrate live Twilio calls, Gemini Live conversations, and I1 emergency bridging on real `+65` handsets with zero risk of dialling strangers and safe screen sharing.
- `redactPhonesInObject()` redacts standalone E.164 phone strings (`isInternationalPhone()`) while leaving free-text prose untouched; KopiChat's generated alerts and summaries already avoid embedding raw phone numbers.
- Staff members' personal profile numbers remain account-wide (ADR 0004) and are not blocked at profile edit time, but outbound alerts to them are blocked at delivery unless registered as a test phone.
- Adds one or two Firestore organisation reads per call, notification, and family request to evaluate `isSandboxOrg()` / `isTargetAddressPermitted()`.
- Non-allowlisted emergency legs are persisted with their skip reason on the call document even though individual legs are not yet listed on the case screen.

## Rollout

1. Deploy `kopichat-telephony` and `kopichat-notifier`, then `kopichat-api`, then Firebase Hosting.
2. Run `node infra/set-demo-destinations.mjs <project> <org-id> --by <operator-email> --file destinations.json` (dry run first, then `--apply`). Passing `--off` disables demo mode.
3. In the KopiChat staff app, enrol a senior with a registered test phone, record PDPA consent, and trigger **Call now**.
