# Workstream C proposal: Call Outcome Consistency (proposed, not started)

Status: proposed by the orchestrator on 2026-12-21 at the owner's request. Not started.
Start condition: Workstream A's connection-attempt lifecycle is finalised, reviewed, and integrated into `faheem`. Workstream C then starts from that updated baseline.
Ownership: the affected files belong to the API and web app owners. Agree ownership with those teammates before starting. Workstreams A and B must not edit these files.
Proposed models: implementer `gpt-6-luna` (high); independent reviewer `claude-sonnet-5-5` (medium).

## Problem

Workstream A adds the call ending `stream_dropped`: the media stream closed with no Twilio `stop`, which says nothing about the senior (ADR 0006). The server already classifies such a call as a service fault rather than a reached check-in (`classifyMissedAttempt` in `packages/core/src/missedCheckIn.ts`). Several consumers still read Twilio's `status === 'completed'` as "reached the senior". A dropped call therefore shows as reached.

Found by the independent review of Workstream A (Codex Sol). Line numbers are from `t3/twilio-voice-hardening` and may move.

| Consumer | Location | Current behaviour |
| --- | --- | --- |
| Case detail API | `services/api/src/views.ts` (~482, `calls[]` mapping) | Sends only the provider `status`, `endedBy` and related fields. It sends no reached or missed classification. |
| Web reach summary | `apps/web/src/signals.ts` (~294, `caseReach`) | Counts `status === 'completed'` as reached. This feeds `lastReachedAt` and missed days. |
| Web case calls list | `apps/web/src/components/CaseCalls.tsx` (~207) | The "Talked in" count uses `status === 'completed'`. |
| Call Now status text | `apps/web/src/callNow.ts` (~52-62), `apps/web/src/components/CallNowButton.tsx` | `stream_dropped` falls through to the generic "Call ended…" text. |

## Proposed scope

1. API: expose the server's own classification per call in case detail. For example, a `reach` field (`reached`, `missed`, `service_fault` or `pending`) derived from `classifyMissedAttempt` and its inputs. Keep the existing fields for compatibility.
2. Web: `caseReach` and the `CaseCalls` "Talked in" count use the server classification instead of `status === 'completed'`.
3. Call Now: `stream_dropped` reuses the existing technical-fault wording ("The call dropped because of a technical problem on our side.").
4. Optional: Call Now currently says nothing records a press of 1. Workstream A now records `acknowledgedAt` on emergency legs. Use it only if the owner approves a wording change for emergency outcomes.
5. Tests first:
   - API view test (`services/api/test`) asserting the classification for `completed` with `resident`, `stream_dropped` and `gateway_error`.
   - Web tests in `apps/web/test/signals.test.ts` and `apps/web/test/callNow.test.ts`.
   - Regression tests confirming that ordinary completed calls still count as reached.

Out of scope: telephony and voice-gateway behaviour (Workstream A), notifier (Workstream B), styling, frontend optimisation, and community recommendations.

## Dependencies and risks
- Depends on the final `ConversationEnd` values and any `conversation` field changes from Workstream A's attempt lifecycle. Do not start before that is integrated.
- The server-side unreached-list logic in the API should agree with the new per-call classification. The implementer verifies this; it is not assumed.
- Usual rules apply: local and mocked only, test first, independent review, no push or merge without owner approval.

## Update after Phase 2 integration (2026-12-21)

- The start condition is met: Workstreams A and B are merged into local `faheem` (see [the integration handoff](2026-12-21-phase2-integration.md)). Line numbers above should be re-checked on `faheem`.
- Two items from Workstream A's handoff join the proposed scope:
  - the API's staff-call cooldown (`lastStaffCall`) should agree with the attempt lifecycle in ADR 0008. Today a refused staff placement is marked failed `not_connectable` and the senior line is released in telephony, but the API's cooldown was not reviewed against it;
  - the Call Now wording for `stream_dropped` (item 3).
- Still required before starting: ownership agreed with the API and web app owners, and owner approval of the start.
