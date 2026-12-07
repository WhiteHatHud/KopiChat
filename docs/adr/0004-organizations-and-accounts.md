# 0004. Staff belong to organizations

- Status: accepted
- Date: 2026-10-13
- Related: `packages/store/src/accounts.ts`, `services/api/src/accounts.ts`, `services/api/src/accountRoutes.ts`, `infra/migrate-organizations.mjs`

## Context

Early versions of the service identified care staff solely through a Firebase Auth custom claim (`role: "staff"`) granted manually by script. Every staff account could view every senior in the deployment, with no concept of which Active Ageing Centre (AAC) or community care organisation they belonged to:

- Two AACs sharing one deployment would have seen each other's seniors, recordings, transcripts, and triage cases.
- Only an infrastructure operator with admin credentials could add or remove staff, and revoking a custom claim took up to an hour (until the user's Firebase ID token expired).
- There was no entity on which to store an organisation's time zone (`Asia/Singapore`), PDPA retention setting, verification status, plan limits, or audit trail.

## Decision

### Data model

| Record | Firestore path | Purpose |
|---|---|---|
| `Organization` | `organizations/{orgId}` | Name, IANA time zone (default `Asia/Singapore`), status (`active` or `suspended`), `verifiedAt`/`verifiedBy`, optional `callMediaRetention`, optional sandbox `demo` settings, and `billing` (plan, billing email, limits, future payment customer ID) |
| `Membership` | `memberships/{orgId}_{uid}` | Authorises a Firebase account as staff of one organisation: role, status (`active` or `disabled`), copied verified email and name, alert phone/SMS, and `sessionsValidAfter` |
| `Invitation` | `invitations/{id}` | Email-bound invitation to join an organisation in an `InvitableRole`; `pending`, `accepted`, `declined`, or `revoked`; expires after 14 days |
| `AuditEntry` | `organizations/{orgId}/audit/{id}` | Append-only activity log recording who changed what |

Seniors (`residents`), triage cases (`cases`), and notification outbox entries (`outbox`) each carry an `orgId`. Calls live as subcollections under their senior and inherit tenancy from them. Cases and outbox entries are created through shared helpers in `packages/store` (`persistImpactSignals`, `queueCompanionshipNotice`, and `persistCallbackRequest`), which copy the senior's `orgId`.

One Firebase account may belong to multiple organisations (for example, a care supervisor covering multiple AACs); the web UI renders an organisation switcher only when the user holds two or more active memberships.

### Roles

| Capability | Member | Admin | Owner |
|---|---|---|---|
| View organisation's seniors, cases, triage queue, and held callback requests | Yes | Yes | Yes |
| Edit seniors assigned to them | Yes | Yes | Yes |
| Reassign a senior to another staff member | No | Yes | Yes |
| Invite staff, revoke invitations, change roles, disable/enable, remove members | No | Yes (except owners) | Yes |
| Edit organisation name, time zone, retention period, view audit log and usage | No | Yes | Yes |
| Update billing email; promote, demote, or remove an owner | No | No | Yes |

Owners are created solely by promoting an existing active member—never directly by invitation—so a mistyped invitation email cannot grant ownership. The last active owner cannot be demoted, disabled, removed, or leave. No user can alter their own role or access status.

### Authorization

- Firebase Auth verifies identity; the `Membership` document, read on every staff request, authorises the action. Disabling a member, removing them, changing roles, or triggering "Sign out everywhere" takes effect on the very next HTTP request rather than waiting for ID token expiry.
- Staff requests identify the target organisation via the `x-kopichat-org` header (`ORG_HEADER` in `services/api/src/request.ts`). If omitted and the user has exactly one active membership, that organisation is selected; if they have several, `kopichat-api` returns `organization_required`.
- Staff must hold a verified email (`assertVerifiedStaffEmail`), because memberships and invitations are bound to email addresses.
- Requests referencing another organisation's senior, case, or callback request return the same `404` as a non-existent ID so identifiers cannot be probed across tenants.
- Staff of a `suspended` organisation are refused (`organization_suspended`), while its seniors' daily calls continue uninterrupted: suspension blocks portal access, not senior care.
- `kopichat-api` no longer authorises requests from the legacy `role: "staff"` custom claim.

### Joining and invitations

Self-serve onboarding lets any verified account create an organisation and become its owner (up to three owned organisations per account, `MAX_OWNED_ORGANIZATIONS`). Additional staff join via invitation. Invitations are bound to the invited email address rather than a bearer secret: only an account that has verified that exact email can accept, so a forwarded link grants no access. After saving an invitation, the web app sends a Firebase email-link sign-in message that takes the invitee to review and explicitly accept or decline the invitation; unknown and unauthorised invitation IDs return the same response.

Pending invitations include a **Send sign-in email** resend action that neither creates a duplicate invitation nor extends its 14-day lifetime. Delivery uses Firebase Authentication email links rather than `kopichat-notifier`'s optional SendGrid alert channel, and invitation links never embed the invitee's email address.

### Outreach verification gate

Because anyone can self-create a trial organisation, allowing unverified organisations to dial `+65` numbers or send SMS/email alerts would let a stranger abuse KopiChat to ring or message arbitrary people—or inject a fictional senior onto someone else's family dashboard.

Every newly created organisation therefore starts **unverified** until a KopiChat operator confirms who operates the AAC and sets `verifiedAt` via `infra/verify-organization.mjs` (audited as `organization.verified`). Staff cannot self-verify. Until `isOrgVerifiedForOutreach()` (`packages/store/src/accounts.ts`) returns `true`, every outbound surface is disabled at its enforcement boundary:

- **Calls:** `kopichat-telephony` refuses to dial both daily check-ins (`enqueueDueCheckIns`, `executeOutboundCall`) and staff-requested "Call now" calls; `kopichat-api` rejects "Call now" with `organization_unverified`. Emergency bridging (`initiateEmergencyBridge`) also checks verification.
- **Notifications:** `kopichat-notifier` marks every SMS, email, voice alert, and push entry `skipped` (`organization_unverified`) rather than queuing stale alerts for later.
- **Next-of-kin dashboard:** Seniors in unverified organisations never appear on any family dashboard, their callback requests are hidden from next-of-kin, and push tokens are not registered for them.

Unverified organisations can still configure their team, enrol test/synthetic records, and review settings while seeing a clear banner explaining how to request verification. Invitations sent from an unverified organisation are explicitly labelled as unverified. A senior without an `orgId` or referencing a missing organisation is treated as unverified. Running `infra/verify-organization.mjs ... --revoke` immediately halts new calls, messages, and bridges while allowing any live call already connected to conclude normally.

### Leaving and removal

Disabling a member preserves their senior assignments (for temporary leave) while freeing their active seat; re-enabling them checks seat availability again. Removing a member—or a member leaving—unassigns their seniors in that organisation so admins see them flagged for reassignment. Seniors are unassigned before deleting the membership so partial failures are safely retryable; the audit log preserves historical attribution.

### Session revocation

"Sign out everywhere" revokes the user's Firebase refresh tokens and stamps `sessionsValidAfter` (floored to the second to match token `auth_time`) across all of their memberships. Earlier staff ID tokens fail immediately with `session_revoked`, prompting the web app to sign out. Account-level routes (`/api/me`, creating an organisation, answering invitations) enforce the latest revocation timestamp across both Firebase `tokensValidAfterTime` and existing memberships, and newly created memberships inherit that floor so a stolen pre-revocation token cannot join a new organisation.

### Audit trail

Organisation updates, verification changes, sandbox updates, membership and invitation changes, senior creation/edits (field names only), ownership reassignments, family access grants/revocations, callback decisions, follow-up approvals, and case updates are written to `organizations/{orgId}/audit/{id}` with the actor's identity snapshot. Writes occur after the primary mutation commits; a failed audit write logs `audit_write_failed` rather than rolling back an already committed care action. Only admins and owners can read the audit log; next-of-kin never see it.

### Plan limits groundwork

Every organisation carries a `plan`: `trial` for self-serve sign-ups and `internal` for operator-managed or migrated deployments. Trial organisations are capped at **20 seniors** and **10 seats** (active members plus pending invitations, `TRIAL_LIMITS`) to prevent unbounded call volume. Seat limits are enforced inside the invitation/re-enable transaction. Because AI spend is tracked deployment-wide (`docs/COST_CONTROL.md`), `kopichat-api` exposes budget pause status without exposing platform-wide dollar totals to standard organisations.

## Rollout

`infra/migrate-organizations.mjs` is idempotent and defaults to a dry run unless `--apply` is passed:

1. Deploy Firestore composite indexes (`firebase deploy --only firestore:indexes`) and wait for builds to complete.
2. Run `node infra/migrate-organizations.mjs <project> --name "<AAC name>" --owner <email>`, inspect the preview, then rerun with `--apply`. This creates a verified `internal` organisation, converts existing staff accounts into memberships, and backfills `orgId` onto seniors, cases, and outbox entries. Handled accounts are tracked in `migrations/organizations-<orgId>` so previously removed staff are never re-added.
3. Deploy all services (`kopichat-telephony`, `kopichat-voice-gateway`, `kopichat-notifier`, `kopichat-analyzer`, `kopichat-api`) and Firebase Hosting.
4. Re-run the migration with `--apply` to backfill any records written during the deploy window.

Verify new self-serve AACs with `node infra/verify-organization.mjs <project> <org-id> --by <operator-email>` (dry run first, then `--apply`).

## Consequences

- A single KopiChat deployment cleanly isolates multiple Singapore AACs and care organisations.
- AAC admins self-manage their own care teams; platform operators are needed only for verification, suspension, and recovery.
- Unverified self-serve organisations cannot dial or message real people.
- Each staff API request adds one or two Firestore reads (membership and organisation status) in exchange for immediate revocation and tenant isolation.
- Next-of-kin access remains tied to the senior's registered family contact across verified organisations.

## Deferred

Intentionally out of scope for this milestone:

- **Enterprise auth:** MFA enforcement, SSO/SAML, automatic domain joining, SCIM provisioning, per-device session lists, and API rate limiting.
- **Family token revocation:** Revoking refresh tokens on family routes currently takes effect on token refresh (up to 1 hour) rather than per-request `checkRevoked` lookups.
- **Email sync:** Changing a Firebase Auth email does not retroactively update stored membership/invitation emails.
- **Operator console:** UI for verifying, suspending, or reinstating organisations (currently performed via `infra/` scripts).
- **Automated number verification:** SMS OTP verification of enrolled numbers and a self-serve staff-only test sandbox.
- **Commercial billing:** Payment processor integration, invoicing, per-seat/per-senior tiers, and per-organisation AI spend caps.
- **Per-organisation communications:** Dedicated Twilio sender numbers, custom email senders, custom branding, and custom PDPA notice text.
- **Data lifecycle tooling:** Self-serve organisation data export and full organisation deletion.
- **Transactional audit & API keys:** Writing audit entries in the same transaction as every mutation, audit export, and integration API keys.
