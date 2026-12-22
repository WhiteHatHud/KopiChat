# Phase 3C: frontend functional verification of Workstream C

Date: 2026-12-22. Base: `d0a5297` (`faheem`). Branch: `t3/phase3c-frontend-verification`.

**Result: all scenarios pass.** The run found one defect (D1, the case row chip), fixed in the same branch and re-verified; the nit N1 is fixed too.

## Method

- `PREVIEW_FIXTURE=scripts/preview-fixtures/call-outcomes.mjs npm run preview:local` (in-memory store, fictional seniors named "Sample Alpha"... "Sample Quebec", placeholder numbers `+65 9000 01xx` / `+65 9000 09xx`, which are synthetic and not claimed to be reserved; the preview has no outbound workers, so nothing can reach a provider). Viewed as the preview's default staff owner; family pages use the preview's `demo-family` sign-in.
- Browser: headless Chromium driven by Playwright (`scripts/preview-fixtures/verify-call-outcomes.mjs`). The Playwright MCP and Chrome DevTools MCP could not start (no Chrome at `/opt/google/chrome`), so a cached Chromium and an existing `playwright-core` from the npx cache were used from a script outside the repo. No dependency was added. The browser is pointed at `127.0.0.1`; the script does not enforce loopback-only traffic.
- The script asserts every result and exits non-zero on a failure; its full output is saved as `docs/verification/evidence/phase3c/verify-output.txt` (128 assertions, 0 failed), and the tables below cite it. Polling checks use Playwright's fake clock (`page.clock`) and request interception (`page.route`) to inject 503s or flip leg state. Times below are fake-clock seconds, with about ±1 s resolution.
- Fixture residents: `p3c-reach-a/b/c` (each with a case) for the case page; `p3c-now-*` (each holding a live staff call slot, so Call Now on `/staff/residents` follows it).

## Results

| # | Scenario | Expected | Observed | Evidence | Result |
| --- | --- | --- | --- | --- | --- |
| 1 | Case A: reached, missed, service fault, pending mix (7 calls) | "Talked in 1 of 7"; Calls indicator "Call failed (our side)" | "Talked in 1 of 7"; "Calls: Call failed (our side)" (indicator text is in the script output; the screenshot crop is the Calls card only) | `case-a-calls.png`, `verify-output.txt` | pass |
| 2 | Case B: three misses (no answer, no answer, carrier failure), then reached | "Talked in 2 of 5"; "No call for 3 days"; not our fault | "Talked in 2 of 5"; "Calls: No call for 3 days" | `case-b-calls.png` | pass |
| 2b | Case C: reached today | "Talked in 3 of 3"; "Reached today" | as expected | (text only) | pass |
| 3 | Row status chip for a call that ended `stream_dropped` / `gateway_error` (status `completed`) | Not shown as "Talked": the same screen counts it as not reached | First run: row said "Talked" while the header said "Talked in 1 of 7" (D1). After the fix: "Could not connect" (system chip) on both rows (Yesterday 0:08, 18 Dec 0:03); the reached 19 Dec row still says "Talked" | `case-a-calls.png` (after the fix) | pass after fix (D1) |
| 3b | Pending, missed, failed rows | "In progress", "No answer", "Could not connect" | as expected; staff-call miss does not add a missed day | `case-a-calls.png` | pass |
| 4 | Call Now, `stream_dropped` | "The call dropped because of a technical problem on our side." | exact text | `callnow-dropped.png` | pass |
| 5a | Emergency completed, `nobodyRung` | "KopiChat treated this call as an emergency. Open the case for alert details." | exact text | text capture | pass |
| 5b | Emergency completed, no legs | same neutral text | exact text | text capture | pass |
| 5c | Dialled, none answered (staff + family) | "...dialled care staff and next-of-kin. So far, 0 of 2 alert calls were answered. No press of 1 has been recorded." | exact text | `callnow-none-answered.png` | pass |
| 5d | Answered, no press | "So far, 1 of 2 alert calls was answered. No press of 1 has been recorded." | exact text | `callnow-answered-nopress.png` | pass |
| 5e | Press of 1 recorded | "...1 of 2 ... was answered. 1 press of 1 has been recorded." | exact text | `callnow-pressed.png` | pass |
| 5f | Staff-only / family-only legs | "dialled care staff." / "dialled next-of-kin." | exact text, each | text capture | pass |
| 5g | In progress, legs ringing/accepted | "Uncle Mike may need help now. KopiChat is alerting care contacts to join the call." | exact text | `callnow-wip-ringing.png` | pass |
| 5h | In progress, all legs settled, none answered | "...KopiChat’s alert calls were not answered; open the case." | exact text | `callnow-wip-unanswered.png` | pass |
| 5i | In progress, `nobodyRung` | "...could not reach any care contact automatically; open the case." | exact text | `callnow-wip-nobody.png` | pass |
| 5j | In progress, one answered and settled, none pressed | "...So far, 1 of 2 alert calls was answered. No press of 1 has been recorded." (no "alerting") | exact text | text capture | pass |
| 5k | In progress, answered leg still open with a press | "alerting care contacts" while a leg is unsettled | exact text | text capture | pass |
| 5l | Completed, leg still ringing | last recorded state, "0 of 1 alert call was answered" | exact text after the N1 fix (was "were" in the first run) | text capture | pass |
| 6 | Family dashboard for all 17 fixture seniors: every `/api/family/residents/:id/dashboard` response is parsed and checked against an allowlist | Allowlist at every nesting level, derived from `presentNokDashboard` (views.ts:783-826), `familyToday` (757-777), `familyGlance` (716-748), `describeTag` (601-604) and `receivesAlerts` (app.ts:857): any key not listed fails, wherever it sits (top level, `resident`, `today`, `glance`, `glance.latest`, `glance.days[]`, `glance.trends[]`, `calls[]`, `calls[].domains`, `calls[].tags[]`, `alerts[]`, `alerts[].deliveries[]`, `staff`). An object or array where a scalar is allowed also fails, and all 9 top-level keys must be present. Phone rule: every string value (and integer) is scanned for 8 to 15 digit runs, with optional leading `+` and spaces, hyphens, dots or parentheses between digits (so `+65 9000 0101` inside text is found); values that are wholly an ISO date or timestamp are skipped; the only phone-like value allowed in any payload is `$.staff.phone`. Negative self-test on an in-memory sample (no server): a clean sample passes, and an injected nested `calls[0].transcript`, `glance.latest.extra`, `deliveries[0].to`, a formatted `+65 9000 0101` in a headline, a bare 8-digit number and an object-for-scalar are each rejected. The rendered page has no alert-leg wording or fixture number. For case A, by `startedAt` of the seeded call ids: dropped, no-answer, staff no-answer, gateway-error and failed are `connected: false`, the reached call is `true`, the pending call is not listed | all assertions hold (`family ...` and `self-test: ...` lines in `verify-output.txt`); the only phone seen is `+6561230000`, the care team line (views.ts:821) | `verify-output.txt`, `family-dashboard-emergency.png` | pass (see note N2) |
| 7a | Ended call, all legs settled | Polling stops at once | 0 further requests in 60 s | `verify-output.txt` | pass |
| 7b | Ended call, leg stays unsettled | Follows about 2 minutes, then stops | 3 s cadence, 39 requests, last at 116 s, none in the next 84 s | `verify-output.txt` | pass |
| 7c | Ended call, legs settle at t=40 s | Stops after the settled response | last request at 41 s, none to 90 s. The tile text does not change because a settled unanswered leg reads the same | `verify-output.txt` | pass |
| 7d | Ended call, requests fail from t=10 s | Backs off, no request after the 2-minute window | error gaps 2*, 6, 12, 24, 30, 30 s; last request at 115 s; tile text unchanged through the errors (last good response kept) | `verify-output.txt` | pass |
| 7e | Active call, requests fail t=1 to 100 s, recovery response has all legs settled | Backoff 3, 6, 12, 24, 30 s capped; recovers at the first success; 3 s cadence again; tile text changes only on the recovery response | gaps 2*, 6, 12, 24, 30, 30 s; first success at 106 s, then 110, 113, 116, 119; tile text sampled every second: "...is alerting care contacts to join the call." at 0 s, unchanged through every error, "...KopiChat’s alert calls were not answered; open the case." at 107 s | `verify-output.txt` | pass |
| 7f | Call that has never loaded: requests fail t=0 to 40 s | No status text while it fails; text appears at the first success | text null at 0 s, appears at 44 s (first success at 43 s) | `verify-output.txt` | pass |

\* The first gap reads 2 s because of the clock-step resolution (about ±1 s); the code returns 3 s for the first error.

Evidence PNGs: `docs/verification/evidence/phase3c/` (10 files plus `verify-output.txt`, all fictional data; the family screenshot shows the preview banner "Fictional seniors... No calls or emails").

## Defect

**D1 (fixed).** `CaseCalls.tsx` took the row chip from `status` alone, so a call that ended `stream_dropped` or `gateway_error` (status `completed`) showed a green "Talked" chip while "Talked in N of M" and the Calls indicator counted it as a fault. The chip is now decided by the exported pure function `callRowChip` (`apps/web/src/callRow.ts`, tested in `apps/web/test/callRow.test.ts`): `reach: 'service_fault'` uses the existing "Could not connect" label and `system` severity, the same as a failed call; every other case, and a response with no `reach`, reads by status as before. "No notes for this call." was kept for such a row because it says nothing about what was or was not said. Re-run result: rows 'Yesterday 0:08' and '18 Dec 0:03' read "Could not connect"; all other results unchanged (see the table).

## Limits (follow-up, behaviour unchanged)

- A response without `reach` (older server) still reads by status, so a legacy `completed` call that dropped shows "Talked".
- A contradictory pair such as `completed` with `reach: 'missed'` or `'pending'` would show "Talked". The API does not emit it.
- A completed call that ended `silent_after_greeting` shows "Talked" on the staff row (it counts as reached under the existing `classifyMissedAttempt` rule), while the family view says there was no reply.

## Notes and nits

- **N1 (fixed).** "0 of 1 alert call were answered" now reads "was" (`alertCounts` in `callNow.ts`; `was` when there is one call or one answered, otherwise `were`, so "0 of 2 alert calls were answered" is unchanged).
- **N2 (intended, no change).** The family payload carries `staff.phone`, the care team's own line behind "Call the care team". `docs/CONSENT_AND_PRIVACY.md` section 3 directs families to "the contact details shown on the family dashboard" (owner confirmed 2026-12-22 that this is intended). "No phone numbers" therefore means no alert-leg, resident or next-of-kin numbers, and none appeared.
- The Residents page polls every held call at the same time. That is how the fixture shows many states on one page, not a product scenario.
- Not covered: a real Twilio callback, the 45 s ring timeout, or a press of 1 arriving after the window (documented best effort in the implementation handoff).
