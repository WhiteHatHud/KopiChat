# Workstream C implementation handoff (2026-12-22)

Round 1 review fixes (E1-E4) are in the section [Review round 1](#review-round-1) below; earlier sections describe the first commit `34be138`.

## Branch and base

- Worktree: `/home/nitecry7/.t3/worktrees/KopiChat/t3-225cc270-761834eed6028b52`
- Branch: `t3/call-outcome-consistency-1`
- Base commit: `fad9b75` (integrated `faheem`)
- Scope: the owner-approved list in [the proposal](2026-12-21-workstream-c-call-outcome-consistency.md). Nothing under `services/telephony`, `voice-gateway`, `notifier`, `analyzer`, `packages/store` or `infra` was touched.

## What changed

- **API `reach`** (`services/api/src/views.ts`, exported `callReach`): every call on the case detail carries `reach`: `pending` (scheduled or in progress), `reached`, `service_fault`, or `missed`. It is `classifyMissedAttempt` and nothing else, so a call that ended `stream_dropped` or `gateway_error` is `service_fault` even though its status is `completed`. All existing fields are kept.
- **Agreement with the existing API logic (verified, `views.ts`):** `presentMissedCheckIns` counts a call as reached only when `classifyMissedAttempt(...) === null && status === 'completed'`, and `summarizeMissedCheckIn` and the family `familyConnected` use the same classifier. `reach === 'reached'` is exactly that condition. No disagreement, so no API logic changed; a test pins the agreement on a dropped stream.
- **Web** (`apps/web/src/signals.ts`, `components/CaseCalls.tsx`, `types.ts`): `caseReach` and "Talked in" read `reach`. Responses without `reach` are read by status as before. Fix over the earlier patch: the missed-day loop previously only counted `no_answer`/`failed` calls as misses, so a lone dropped stream (reach `service_fault`, status `completed`) produced zero missed days and no our-fault flag while the API's unreached list called it a system fault. It now counts `missed`/`service_fault` as misses, and our-fault is `service_fault` or `failed`.
- **Call Now wording** (`apps/web/src/callNow.ts`): `stream_dropped` uses the technical-fault sentence.
- **Emergency legs on Call Now** (`presentManualCallStatus`, staff-only route): `emergencyLegs: [{ role, outcome, answered, acknowledged, placed, settled }]` (see round 1 for the last two), present only when the call has legs. `answered` is `answeredAt` set, `acknowledged` is `acknowledgedAt` set; no number, name, address or provider id. Text: "… 1 of 2 alert calls were answered; nobody has pressed 1 to join." or "… ; 1 pressed 1 to join." No legs or an older response: today's sentence, unchanged. The family dashboard does not gain it.
- **Docs:** README status row, `docs/CONSENT_AND_PRIVACY.md` section 3.

## Failing-first evidence

Source files (`views.ts`, `signals.ts`, `callNow.ts`, `CaseCalls.tsx`, `types.ts`) were restored to `fad9b75` with `git show`, the tests run, then the modified files copied back and re-run.

| Test | On base |
| --- | --- |
| callOutcome: reached, completed and resident spoke | FAILED (`reach` missing) |
| callOutcome: `stream_dropped` is `service_fault` | FAILED |
| callOutcome: `gateway_error` is `service_fault` | FAILED |
| callOutcome: `no_answer` is `missed` | FAILED |
| callOutcome: scheduled / in progress is `pending` | FAILED |
| callOutcome: agrees with the unreached list | FAILED (`[undefined]` vs `['service_fault']`) |
| callOutcome: answered vs pressed 1 | FAILED (`emergencyLegs` undefined) |
| callOutcome: acknowledged only where `acknowledgedAt` set | FAILED |
| callOutcome: no `emergencyLegs` with none | characterisation (passes on base) |
| callOutcome: no phone number, name, provider id in the response | characterisation on base; guards the new field |
| callOutcome: family dashboard has no `emergencyLegs` | characterisation |
| callNow: `stream_dropped` wording | FAILED (got "Call ended. Its notes appear…") |
| callNow: answered not joined / counts pressed 1 (2 tests) | FAILED |
| callNow: no legs / empty legs keep today's text | characterisation |
| signals: server `reach` drives missed days and our-fault | FAILED |
| signals: no `reach` reads by status | characterisation |
| staffCalls: hold window, `not_connectable` retry, unreleased line (3 tests) | characterisation (see cooldown) |

## Staff-call cooldown (ADR 0008): no bug

`app.ts` (`POST /api/residents/:id/calls`): a request inside the hold window is refused 409 `call_in_progress` while `callSlot` is held (`isLineOccupied`); once the line is free but inside the cooldown it is 429, unless the last call has a `failure` (`lastFaulted`), which skips the cooldown. Telephony's `not_connectable` sets `failure` and releases the line, so a new request is accepted. Tests pin all three. One intended behaviour worth knowing: a `not_connectable` record alone does not free the line; the release in telephony does, and otherwise the hold lapses by itself (`STAFF_REQUEST_HOLD_MS`).

## Verification

- `npm run check`: 112 files passed, 1 skipped; **1,761 tests passed, 36 skipped** (base 1,742 plus 19 new).
- `npm run build`: passed. `npm run build -w @kopichat/web`: passed (existing chunk-size warning). `git diff --check`: clean.

## Decisions and limitations

- Only `reach: 'pending'` keeps the old "not counted" reading in web; the loop still skips today when nothing has finished.
- `latestCallAt` and the wellbeing domains in `deriveCaseSignals` still pick the latest `status === 'completed'` call. Out of the approved scope; a dropped stream has no wellbeing notes anyway.
- The "Talked in" count in `CaseCalls.tsx` is a component expression with no component test harness in the web workspace; it is covered only by typecheck and the build.
- `emergencyLegs` is the persisted leg state. `acknowledgedAt` is written by telephony `acknowledgeLeg` (`services/telephony/src/bridge.ts`), not the voice gateway. A press records a keypress, not a confirmed conference join.
- The cooldown tests simulate telephony's release by deleting `callSlot` (`endCall`); they do not run telephony.
- Independent review (AGENTS.md section 6) is outstanding. The change touches alert-adjacent staff views and PDPA-adjacent output, so give a reviewer the diff, not this summary.

## Resume

Read `AGENTS.md`, this file, then `git log` and `git status`. Run `npm ci --ignore-scripts`, then `npm run check`. Remaining: independent review, then owner approval to merge into `faheem`.

## Review round 1

- **E1.** `presentEmergencyLeg` (`services/api/src/views.ts`): `answered` is `answeredAt` set **or** `outcome === 'completed'`. `completed` is defined in `packages/store/src/model.ts` (~321) as an answered call that ended, and telephony's `advanceLeg` can record a completion before the answer callback. `acknowledged` stays `acknowledgedAt` only.
- **E2.** Each leg now also carries `placed` and `settled` (no identifiers). Mapping, from `EmergencyLeg` and `EmergencyLegOutcome` in `model.ts`, written as a comment on `presentEmergencyLeg`:

| Stored leg | placed | settled |
| --- | --- | --- |
| claimed (`claimedAt`, no id, no outcome), a transfer is dialling | no | no |
| refused for a demo destination (`error`, no id) | no | yes |
| provider rejected the call (`error`, no id, maybe `retryable`) | no | yes |
| `outcome: failed` (provider reported the call failed) | no | yes |
| `accepted`, `ringing`, `answered` | yes | no |
| `completed`, `no_answer`, `busy`, `canceled` (`TERMINAL_LEG_OUTCOMES`) | yes | yes |
| answered (`answeredAt`) whatever its outcome | yes | by outcome |

  The web text counts only placed legs and names only the roles placed (care staff, next-of-kin, or both). With none placed it says "KopiChat treated this call as an emergency. Open the case to see who was alerted." A response with no legs keeps today's sentence.
- **E3.** Text reads as the last recorded state: "So far, 1 of 2 alert calls were answered; nobody has pressed 1." (never "joined"). `CallNowButton` keeps polling after the call ends while any leg is unsettled, for at most `FOLLOW_ALERTS_MS` = 2 minutes (`shouldKeepFollowing` in `apps/web/src/callNow.ts`). Basis: `ALERT_RING_TIMEOUT_SEC` = 45 in `services/telephony/src/bridge.ts`, so ringing and its callbacks settle well inside two minutes. An answered leg that stays on the line is not followed past the bound. Markup and styles unchanged.
- **E4.** The privacy test asserts HTTP 200, the exact keys of each leg, and that a seeded address, name, number and provider id are absent.

### Failing-first (round 1)

`views.ts`, `callNow.ts` and `CallNowButton.tsx` were restored to `34be138`, the tests run (14 failed, 14 passed of 28), then restored. Failed on `34be138`: legs with `placed`/`settled` and exact keys, completed-without-answeredAt is answered, claimed/refused legs not placed, failed or rejected leg not placed, settled mapping, exact-field privacy test, and in `callNow.test.ts` the "so far" text, pressed-1 count, roles named, nobody phoned when none placed, and the four `shouldKeepFollowing` tests. Characterisation (passes on `34be138`): acknowledged only with `acknowledgedAt`, no `emergencyLegs` without legs, no-legs and empty-legs wording.

### Known limitations (pre-existing, noted by review)

- The web groups days by the Singapore start date and stops the streak at a reached day, so it can still differ from the API's today/yesterday unreached logic.
- "Talked in" counts `silent_after_greeting` as reached, by `classifyMissedAttempt` policy.

## Review round 2

Definition (orchestrator): a leg is **placed** when KopiChat *dialled* it, meaning the provider accepted the attempt; it does not mean the phone rang. Wording says "dialled", never "phoned" or "rang".

Final mapping, also in the comment on `presentEmergencyLeg` (`services/api/src/views.ts`), from `EmergencyLeg` / `EmergencyLegOutcome` in `packages/store/src/model.ts`:

| Stored leg | placed | settled | answered | acknowledged |
| --- | --- | --- | --- | --- |
| claimed (`claimedAt`), a transfer is dialling it | no | no | no | no |
| refused for a demo destination (`error`, not retryable) | no | yes | no | no |
| provider rejected, retryable, not redialled yet | no | no | no | no |
| `failed` with no id, no `ringingAt`, no `answeredAt` and no `acknowledgedAt` | no | yes | no | no |
| `failed` with an id or `ringingAt` | yes | yes | no | no |
| `failed` with `answeredAt` | yes | yes | yes | no |
| `failed` with `acknowledgedAt` (a press needs a connected call) | yes | yes | yes | yes |
| `accepted`, `ringing` | yes | no | no | no |
| `answered`, even without `answeredAt` (round 3) | yes | no | yes | by `acknowledgedAt` |
| `completed` | yes | yes | yes (even without `answeredAt`) | by `acknowledgedAt` |
| `no_answer`, `busy`, `canceled` | yes | yes | no | no |
| any leg with `acknowledgedAt` | yes | by outcome | yes | yes |

- **F1.** The legacy completed-emergency sentence "phoned care staff and next-of-kin" was wrong whenever the transfer found nobody (`nobodyRung`, no legs: no contacts or an unverified organisation, `bridge.ts` `nobody()`). **Deliberate correction of legacy text:** with no legs, empty legs, `nobodyRung`, or no dialled leg it now reads "KopiChat treated this call as an emergency. Open the case to see who was alerted." The existing test that pinned the old sentence was changed. In progress it reads "KopiChat is alerting care contacts to join the call." The API adds `emergencyNobodyRung: true` only when set.
- **F2.** `pollDecision` (`apps/web/src/callNow.ts`) decides before every next request, on success and error alike (an error is judged on the last good response). The window starts once, when the call is first seen ended, on `performance.now()`. The 3 s cadence, cleanup and markup are unchanged.
- **F3.** An ended emergency is also followed, inside the same window, while its legs are not written yet (the gateway persists `emergency` before the transfer is enqueued) and while a leg is claimed or retryable and not redialled. It never extends past the window. **The 2 minutes is best effort:** the 45 s ring timeout does not bound task delivery, retries or callback writes, and a later press of 1 may only show after reopening the page.
- **F4.** A recorded press counts the leg as answered, so the text never says "0 of N answered" with a press. Text: "So far, 1 of 2 alert calls was answered. No press of 1 has been recorded." No claim of a join.
- **Nits.** "1 of N … was". The CONSENT_AND_PRIVACY row says recorded presses of 1. The no-legs test asserts HTTP 200. The family-dashboard characterisation test (`callOutcome.test.ts`, "is not on what family see") shows `emergencyLegs`, `acknowledged` and the leg number are absent from `/api/family/residents/:id/dashboard`.

### Failing-first (round 2)

`views.ts`, `callNow.ts`, `CallNowButton.tsx` restored to `343f238`: 16 of 37 failed in `callOutcome.test.ts` and `callNow.test.ts` (21 passed). Failed: neutral and in-progress wording, answered/press wording, singular "was", roles dialled, no-evidence wording, window with unset legs, `pollDecision` (3), press implies answered, failed leg placement, ringingAt/answeredAt dialled, retryable unsettled, nobodyRung exposed. Characterisation (passes before): family dashboard, press only from `acknowledgedAt`, completed counts as answered, claimed/refused legs.

## Review round 3

- **G1, exactly what is bounded.** `pollDecision(state, now)` (`apps/web/src/callNow.ts`) is a pure function the component calls when it schedules the next request **and again when the 3 s timer fires**, so no request starts after the window or the error bound has passed. State is `{ last, terminalSince, errors }`.
  - *Ended call:* followed only while an alert can still change (legs unwritten, or a leg not settled), and only for `FOLLOW_ALERTS_MS` = 2 minutes from the first time it was seen ended (`performance.now()`), checked at schedule and at fire. A call that ended with nothing pending stops at once.
  - *Errors:* `MAX_POLL_ERRORS` = 20 in a row (about a minute at 3 s) stop polling, whatever the call state, including every request failing before the first good response and repeated errors while the last good response showed an active call. A good response resets the count. At `fad9b75` the component retried errors for ever; that is kept up to the bound (an active call is not abandoned on a short outage), and the bound is new.
  - *Not bounded:* an active call that keeps answering with an active status is followed for as long as it stays active, as at `fad9b75`; the in-flight request when the window ends is allowed to finish. The component itself (timers, `requestJson`) is not tested, only `pollDecision`.
- **G2.** In progress with `emergencyNobodyRung`: "{name} may need help now. KopiChat could not reach any care contact automatically; open the case." The neutral completed text now ends "Open the case for alert details."
- **G3.** `answered` is `answeredAt`, or outcome `answered` or `completed`, or `acknowledgedAt`. Test: an `answered` leg without `answeredAt`.
- **G4.** The `failed`/unplaced row is stated as "no id, no `ringingAt`, no `answeredAt`, no `acknowledgedAt`"; a press makes a `failed` leg dialled and answered. The family characterisation test also asserts `emergencyNobodyRung` is absent and that the seeded call is on the family page (`calls` has length 1).

### Failing-first (round 3)

Source files restored to `7bf8c83`: 8 of 40 failed in `callOutcome.test.ts` and `callNow.test.ts` (32 passed): neutral completed wording, no-evidence wording, nobody-rung in-progress wording, four `pollDecision` tests (window start, no request after the window at fire time, error bound, bound value), and the outcome-only answered leg. Characterisation (passes on `7bf8c83`): the family test's new assertions.

## Review round 4

This round supersedes the round 3 polling description (G1): the 20-error stop (`MAX_POLL_ERRORS`) is removed.

- **H1, what is guaranteed.** `runPollStep` (`apps/web/src/callNow.ts`) takes injected `token`, `request`, `now` and `isCancelled`. After `await token()` it checks cancellation, then runs `pollDecision` at the current time, and only then sends the request. So no request is *started* after cleanup or after the 2-minute follow window, even when the token wait outlasts either. Not guaranteed: a request already in flight when the window ends or the button is cleaned up is not aborted (its result is discarded after cleanup), and the first request of a new call is not window-limited (there is no response yet). The component's timers are not tested; `runPollStep` and `pollDecision` are.
- **H2.** Errors now back off instead of stopping: 3 s for the first error, then 6, 12, 24 s, capped at `MAX_POLL_DELAY_MS` = 30 s (`backoffMs`); the first good response resets to 3 s (`errors: 0`). An active call, or one that has not loaded yet, is therefore polled for as long as it may be active, at a bounded request rate, and the status recovers by itself. An ended call is still followed only inside `FOLLOW_ALERTS_MS` (2 minutes, `performance.now()`), whatever the errors. No markup or UI change. At `fad9b75` errors were retried at 3 s for ever; this is slower under errors, never faster.
- **H3.** In progress, with legs present and every leg settled and none answered or acknowledged: "{name} may need help now. KopiChat’s alert calls were not answered; open the case." (if at least one leg was dialled), or "…could not reach any care contact automatically; open the case." (none dialled). The existing "is alerting care contacts to join the call" text stays while a leg is unsettled, one was answered, or legs are unknown or empty.
- **H4.** The family characterisation test now seeds `nobodyRung: true` and asserts neither `nobodyRung` nor `emergencyNobodyRung` appears.

### Failing-first (round 4)

`callNow.ts` and `CallNowButton.tsx` restored to `d080714`: 8 of 47 failed in `callNow.test.ts` and `callOutcome.test.ts` (39 passed): the two H3 texts, backoff delays, never-give-up, and the four `runPollStep` tests (records the answer, none after the window at token time, none after cleanup, token/request errors counted). Passing on `d080714` (characterisation, or equal by chance): the H3 "keeps alerting text" cases, the follow window unchanged by errors, the window-start test (`delayMs` is undefined on both sides there), and the H4 family assertions.

## Review round 5

- **J1.** While the senior's call is in progress and every recorded leg has settled, the banner never says "alerting care contacts". None dialled: "could not reach any care contact automatically; open the case." Dialled, none answered: "KopiChat’s alert calls were not answered; open the case." Some answered: "{name} may need help now. So far, 1 of 1 alert call was answered. No press of 1 has been recorded." (or "1 press of 1 has been recorded."), using the same `alertCounts` helper as the completed text. No join is claimed. "Alerting" stays only while a leg is unsettled, or legs are unknown or empty without `emergencyNobodyRung`.
- **J2.** Request ownership and the follow deadline are scoped to one mounted effect (`CallNowButton`). A remount, for example reopening the panel, starts a fresh window and can overlap at most one in-flight GET from the previous mount, whose result is discarded. This is accepted as a bounded, harmless duplicate read; no code change.

Failing-first: with `callNow.ts` restored to `27f9a48`, the new "reports the recorded outcome" test fails (the old text was "alerting care contacts"); the other tests in that file pass.
