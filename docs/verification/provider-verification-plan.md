# Plan: controlled verification of the real providers

- Status: proposed. This is a plan only. Nothing in it has been run, no code was changed, and no provider, project or tunnel was touched.
- Date: 2026-12-21
- Base: `fad9b75` (integrated `faheem`)
- Closes: requirement 2 in [the Phase 2 handoff](../handoff/2026-12-21-phase2-integration.md#outstanding-requirements-before-live-deployment), and the provider behaviour that ADR 0006, 0007 and 0008 record as unobserved
- Companion: [Firestore emulator plan](firestore-emulator-plan.md). Close that plan's local steps first; this plan needs the transactions it verifies.
- Rules this plan follows: `AGENTS.md` sections 2, 3, 4, 6, 7 and 10, and its "Safety and integration constraints".

Citation convention: `file:line` at base `fad9b75`. Each claim is marked **verified** (read in the repo) or **assumed** (provider behaviour or an expectation that cannot be checked offline). Every step that touches a real service is marked **REQUIRES SEPARATE OWNER APPROVAL**, and each phase is approved on its own: approval of one phase is not approval of the next.

## 0. Findings that shape the plan

1. **`test-phases/*` does not enforce the demo-organisation rule.** Phases 1 to 3 dial the number in `TEST_CALL_TO` straight from a gitignored env file. A grep of `test-phases/*.mjs` for `isTargetAddressPermitted` and `isSandboxOrg` finds nothing (**verified**; `TEST_CALL_TO` is read at `phase1-ring-test.mjs:78`, `phase2-webhook-test.mjs:98`, `phase3-voice-test.mjs:117`). ADR 0005's allowlist therefore protects only the deployed services, not these scripts. The destination safety for phases 1 to 3 is the owner's discipline: `TEST_CALL_TO` must be a registered test phone whose holder has consented (section 1).
2. **Phases 1 to 3 do not test the Phase 2 behaviour.**
   - Phase 3 uses `MemoryStore` (`phase3-voice-test.mjs:52`) and a stub `/twilio/after-stream` that always returns `<Hangup/>` (`:505-514`). It never calls `handlePostStreamTwiml` or `reserveConnectionAttempt` (grep, **verified**). So the connection-attempt lifecycle (ADR 0008), reconnects, `stream_dropped` handling and emergency legs are **not** exercised by any existing script.
   - Phase 3's emergency is a local stand-in (`localEmergency`, `:389`, `:429`). No emergency bridge leg is placed.
   - Verifying those needs the real telephony and gateway services, deployed to a non-production project (steps B4 onward).
3. **The gateway cannot sit behind Cloud Run IAM.** Twilio cannot send Google credentials, so the gateway is deployed `--allow-unauthenticated` (`infra/deploy-voice-gateway.sh:99-106`). The brief's option "a Cloud Run deploy with auth" is therefore **not available** for the Twilio-to-gateway path. Section 5 covers what protects it instead.
4. **The gateway has no signature check and no Twilio secret.** `/twilio/stream` accepts a WebSocket with no `X-Twilio-Signature` check (`services/voice-gateway/src/app.ts:20-40`; ADR 0006:66-77). The gateway config reads no `TWILIO_*` variable (grep of `services/voice-gateway/src/config.ts`, **verified**). Any variable a report-only check needs is **proposed and does not exist today**, and is labelled that way below.
5. **A fault-injection knob exists in the gateway.** `FORCE_LIVE_DROP` closes a resident's Gemini Live socket on purpose (`services/voice-gateway/src/config.ts:111-116`, `session.ts:552-560`). It must be unset on any deploy that is not an owner-approved drill.
6. **Twilio, SendGrid and Gemini behaviour is not checked here.** The brief bans network use, so provider facts are **assumed** unless an ADR recorded an earlier check (ADR 0006:42 and :68-77 did, via Context7 on 2026-12-21).

## 1. Preconditions (gate G0, before any phase)

A phase may start only when every item is recorded as done in the run log (section 8) and the owner has approved **that phase** in writing.

| # | Precondition | Detail and source |
| --- | --- | --- |
| G1 | **Per-phase owner approval** | One approval per phase (B, C, D, E), naming the phase, the project, the destinations and the spend limit. A phase's approval does not carry over (AGENTS.md "Local by default"; system rule on approvals) |
| G2 | **Non-production project** | A Firebase and GCP project that is not `kopichat-cfb13`. The live project is off limits without approval (AGENTS.md "Safety and integration constraints"). Name it `kopichat-verify-*` or similar; the owner chooses. It holds synthetic data only |
| G3 | **Demo organisation with registered destinations** | The organisation under test has `demo` destinations set (ADR 0005: `isSandboxOrg`, `packages/store/src/accounts.ts:85-87`; `isTargetAddressPermitted`, `:99-103`), and is verified, since demo mode narrows only a verified organisation (ADR 0005 text under "Decision"; `isOrgVerifiedForOutreach`, `accounts.ts:108-110`). Setting this is `infra/set-demo-destinations.mjs` and `infra/verify-organization.mjs`, which write to Firestore, so **REQUIRES SEPARATE OWNER APPROVAL** and is aimed at the non-production project only. The services then refuse any other address: SMS, voice alert and email are marked `skipped` / `destination_not_allowed` (`services/notifier/src/worker.ts:21-24`, `:106`), and the emergency bridge dials only allowlisted phones (`services/telephony/src/bridge.ts:439`, ADR 0005 table) |
| G4 | **Test destinations only** | Every phone and inbox is one the owner controls or whose holder has consented (ADR 0005, `consentedAt`, `holder`). At most two phones and two inboxes for the whole programme. For `test-phases/*`, which bypass the allowlist (section 0), `TEST_CALL_TO` is one of those same registered phones |
| G5 | **Credentials by name only** | Values live only in gitignored `.env*` files or Secret Manager (AGENTS.md "Secrets"). This plan, the run log and evidence name variables only: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_VOICE_FROM`, `TWILIO_SMS_FROM`, `SENDGRID_API_KEY`, `EMAIL_FROM`, `GEMINI_API_KEY` (names from `services/telephony/src/config.ts`, `services/notifier/src/config.ts`, `README.md:209-213` and `test-phases/README.md:103`). The Secret Manager secret names are in `README.md:211`. No one reads `.env`, `.env.local` or `test-phases/.env.local` into chat or logs (CLAUDE.md) |
| G6 | **Spend cap set and checked** | `AI_MONTHLY_CAP_USD` and `AI_SPEND_STOP_FRACTION` set low for the non-production project (names in `.env.example:38-39`; behaviour in `docs/COST_CONTROL.md` sections 1 and 3, `packages/core/src/budgetGuard.ts`). For a verification project the owner picks a small cap (a suggestion: under 5 USD, to be confirmed). A Google Cloud billing budget and the Spend Cap exist on the project (`docs/COST_CONTROL.md` section 6). Twilio and SendGrid have their own account-level limits set to the smallest practical values (**assumed** available in their consoles). Note the ledger counts Gemini spend only, not Twilio or SendGrid charges (`docs/COST_CONTROL.md` section 1 lists Gemini items only, **verified**), so Twilio spend needs its own cap |
| G7 | **Daily scheduling off** | The demo organisation is never scheduled automatically (ADR 0005 table, `demo_scheduled_off`), so no call is placed except one a step asks for. In the non-production project, also pause any Cloud Scheduler job the deploy scripts create (**assumed**: `infra/deploy-notifier.sh:94-97` creates a per-minute sweep job; check the others by reading the scripts before running them) |
| G8 | **Rollback plan** | Written before the first step and attached to the approval. For each phase: how to stop traffic (pause the Cloud Run service, delete the Cloud Tasks queues' tasks, close the tunnel), how to revert (redeploy the previous revision, `gcloud run services update-traffic` to the previous revision, or delete the non-production project), and who does it. Secrets rotate after the programme if any value was ever exposed to a log |
| G9 | **Local gates green** | `npm run check` passes at the commit under test, and the [emulator plan](firestore-emulator-plan.md) steps K, C and T are done or consciously deferred by the owner |
| G10 | **Reviewer named** | Changes to provider adapters, telephony webhooks, auth and cost guards need independent review (AGENTS.md section 6); the report-only signature code in phase E is such a change |
| G11 | **Data handling** | Evidence is redacted before it leaves the run log (section 7). Recordings are off or deleted (the gateway stores WAV recordings in `RECORDINGS_BUCKET`, `README.md:123-125`); retention is set to the minimum for the demo organisation, and the bucket is emptied at cleanup |

If any gate cannot be met, the phase does not start.

## 2. Phase B: Twilio Voice

Aim: verify what ADR 0002, 0006 and 0008 say about Twilio's behaviour, in the order that adds the least risk first.

### B0. Local review, no provider (no approval needed)

Read, do not run: `test-phases/README.md`, the three scripts, and `services/telephony/src/twilio.ts`. **Do not run `phase1 --dry-run`**: AGENTS.md forbids it, because it loads credential-bearing config and prints Twilio identifiers.

### What the existing scripts do (described, not run)

| Script | What it does | Touches | Covers | Does not cover |
| --- | --- | --- | --- | --- |
| `test-phases/phase1-ring-test.mjs` | Dials `TEST_CALL_TO` from `TWILIO_VOICE_FROM` with the real `TwilioVoiceClient` and `renderCheckInTwiml`; `--dry-run` only validates config and prints TwiML (`test-phases/README.md:27-55`) | Twilio REST, a real phone | Credentials, geo permissions, ring, TwiML rendering | Callbacks, streams, Gemini, Firestore |
| `test-phases/phase2-webhook-test.mjs` | Local server on 127.0.0.1:8787 serving `POST /twiml` and a signed `/twilio/status`; the call is placed through a public `cloudflared` Quick Tunnel (`test-phases/README.md:59-88`) | Twilio REST, a real phone, **a public tunnel** | `verifyTwilioWebhook` against real Twilio signatures, status callback delivery | The real telephony routes, store, attempts |
| `test-phases/phase3-voice-test.mjs` | Runs the real `createGatewayServer` and `VoiceCallSession` with `MemoryStore` and a Gemini key, over a Quick Tunnel; saves WAV and transcript locally (`test-phases/README.md:92-116`) | Twilio REST, a real phone, **a public tunnel**, Gemini | The Twilio-to-Gemini audio bridge, barge-in, silence prompts, the stream token check | After-stream (stubbed), reconnect, attempts, emergency legs, Firestore, signature on the stream upgrade |

All three: **REQUIRES SEPARATE OWNER APPROVAL** each, because each places a real call (AGENTS.md). Phases 2 and 3 also open a public tunnel, which is a second approval item (section 5.4).

### B1. Outbound ring and greeting (Twilio REST, one call)

- **Run:** `phase1-ring-test.mjs` once, without `--dry-run`. **REQUIRES SEPARATE OWNER APPROVAL.** Needs G1 to G6, with `TEST_CALL_TO` a registered test phone.
- **Expected observable:** the test phone rings once and plays the check-in greeting that says it is an AI assistant (`twilio.ts:122-125`, the fallback text; CNV-02 consent line). The script prints a call SID and exits.
- **Evidence:** the exit status, the **last four characters** of the call SID, the Twilio Console call status and duration (screenshot with the number masked). No full SID, no number.
- **Stop:** no ring within 60 s; any second call appearing; a number other than the registered one in the Console log; a charge above the approved limit. Cancel the call in the Console.
- **Cleanup:** none beyond the log entry. The call is final.

### B2. Status callbacks and signature on webhooks

- **Run:** `phase2-webhook-test.mjs` locally, one `--dial` call through a Quick Tunnel. **REQUIRES SEPARATE OWNER APPROVAL** (real call and public tunnel). The tunnel stays open for the one call only.
- **Expected:** `POST /twiml` and `POST /twilio/status` arrive with a valid `X-Twilio-Signature`; the script's `verifyTwilioWebhook` accepts them (`twilio.ts:137-147`). An unsigned `curl` from the owner's own shell, with no auth token, gets 403 (do this locally against 127.0.0.1 only, not through the tunnel).
- **Evidence:** a count of accepted and rejected requests and the `CallStatus` values seen (`initiated`, `ringing`, `answered`, `completed`, **assumed** names), no URLs (the tunnel hostname is a public identifier and is redacted).
- **Stop:** any request from a number or path not expected; the tunnel receiving traffic after the call ends; a signature failure on a Twilio-originated request (stop and record: that is a finding about the URL form).
- **Cleanup:** stop the script and the tunnel at once (kill the processes you started, by id).

### B3. Live two-way audio (Twilio Media Streams to Gemini)

- **Run:** `phase3-voice-test.mjs` once. **REQUIRES SEPARATE OWNER APPROVAL** (real call, public tunnel, Gemini spend). Set `GEMINI_API_KEY` in the gitignored env file only.
- **Expected:** the senior leg hears the greeting, can barge in, and `end_call` ends the call; the stream token check passes for the real token and fails for a wrong one (the wrong-token case runs as a local `ws` client against 127.0.0.1, not through the tunnel; unit tests already do it, `services/voice-gateway/test/app.test.ts:80`).
- **What it also settles:** whether Twilio sends `stop` before closing the socket on a real hang-up (the open question in ADR 0006:42). Hang up from the phone mid-call once and read the local console line for the end reason: `resident` means `stop` arrived first; `stream_dropped` means it did not. This is the observation ADR 0006 says the repository never made. Record the result in the run log and in ADR 0006.
- **Evidence:** end reasons and durations only. Recordings and transcripts stay in `test-phases/recordings/` (gitignored), are not shared, and are deleted at cleanup.
- **Stop:** the call exceeds the approved length (`MAX_CONVERSATION_SEC`, `docs/COST_CONTROL.md` section 1); Gemini spend above the approved limit; the tunnel stays up after the call.
- **Cleanup:** stop the script and tunnel; delete `test-phases/recordings/*`.

### B4. Deployed telephony and gateway in the non-production project

Needed for everything the phase scripts do not cover (section 0, item 2). This step is a deployment: **REQUIRES SEPARATE OWNER APPROVAL.**

- **Pre-reads (local):** `infra/deploy-telephony.sh`, `infra/deploy-voice-gateway.sh`, `infra/deploy-notifier.sh`, `infra/lib.sh`. Confirm project ids, regions, service names and that each script targets `PROJECT_ID` from the environment and not a hard-coded production id (**assumed**: README `:188-193` shows `PROJECT_ID` is exported; the scripts were not read in full).
- **Exposure while deployed:**
  - telephony is `--allow-unauthenticated` (`deploy-telephony.sh:92-96`; `/tasks/*` checks Google OIDC, the Twilio routes check the Twilio signature, `services/telephony/src/app.ts:89-107`, `:118-164`);
  - the gateway is `--allow-unauthenticated` (`deploy-voice-gateway.sh:106`);
  - the notifier is private, `--no-allow-unauthenticated` (`deploy-notifier.sh:84`).
  Section 5.4 lists what must hold before the gateway is public.
- **Configuration to review before deploying:** `FORCE_LIVE_DROP` unset in the deploying shell (`deploy-voice-gateway.sh:85-88`); spend variables from G6; `SMS_ALLOWED_PREFIXES` default `+65` (`services/notifier/src/config.ts:77`); `VOICE_STREAM_URL` (telephony, a `wss:` URL, `services/telephony/src/config.ts:83-95`) and `PUBLIC_BASE_URL` pointing at the non-production services.
- **Smoke test, no call:** `GET /health` on each service (`telephony/src/app.ts:116`, `notifier/src/app.ts:30`, `voice-gateway/src/app.ts:17`), and an unauthenticated `POST /tasks/dispatch` to telephony, which must return 403 (OIDC, `telephony/src/app.ts:118`). No provider is called.

### B5. Check-in call through the real services (attempt lifecycle, after-stream)

- **Run:** one "Call now" from the staff UI for a synthetic resident whose phone is a registered test destination in the demo organisation (staff "Call now" is allowed only for allowlisted targets, ADR 0005 table). **REQUIRES SEPARATE OWNER APPROVAL.** This is the first step that places a call through `executeOutboundCall`.
- **Expected, in order** (each is a log line or a field on the call record, read in the non-production project's Firestore console or via the API, which masks numbers for demo organisations, ADR 0005):
  1. The call record reaches `in_progress`, then `completed`.
  2. `connection.currentId` is set and `streams` counts 1 (`bridge.ts:107-120`, `reserveConnectionAttempt`; `session.ts:331-342` admission).
  3. On a normal goodbye, `conversation.endedBy` is an intentional reason and `/twilio/after-stream` answers `<Hangup/>` (`bridge.ts:181`, `decideAfterStream`).
  4. Twilio `completed` status arrives and the call classifies as reached.
- **Evidence:** call record fields (ids, status, `endedBy`, `streams`, `connection.currentId` last four characters), the log lines `rejected media stream` count (zero expected), and the Twilio Console status. Phone numbers masked or absent.
- **Stop:** a second call to the same number; a call to any number not registered; an unexpected `gateway_unavailable`; spend above the limit.
- **Cleanup:** none; synthetic data stays in the non-production project until teardown (section 8).

### B6. Reconnect and `stream_dropped`

What it proves: ADR 0006 section 1 and ADR 0008 (a dropped stream reconnects within `MAX_STREAMS`, and is never read as the senior leaving).

- **Method (to be confirmed by the owner):** end the gateway's socket without a Twilio `stop` during a live call, for example by replacing the gateway Cloud Run revision once, mid-call, in the non-production project. **REQUIRES SEPARATE OWNER APPROVAL.** This is **assumed** to produce `stream_dropped`; the Gemini-side `FORCE_LIVE_DROP` knob closes the Live socket instead and produces a `gateway_error`-class end, so it is a different test (use it only if the owner approves a drill, and unset it afterwards).
- **Expected:**
  - the call record shows `conversation.endedBy = stream_dropped` for that attempt (ADR 0006 section 1);
  - `/twilio/after-stream` answers with a new `<Connect>` for the next attempt, `connection.successorOf` is the previous attempt id, and `streams` increases (`bridge.ts:166-205`, `reserveOn`);
  - the voice breaker is **not** tripped by it (ADR 0006:37; `service/gateway` document unchanged);
  - after `MAX_STREAMS` (3, `bridge.ts:17`) the senior hears the apology and the daily check-in is retried (ADR 0006:30).
- **Evidence:** the attempt ids' last four characters, `endedBy` per attempt, `streams`, the breaker document's `failures` field before and after.
- **Stop:** a reconnect loop beyond 3 streams (this would be a defect, and the cap `MAX_STREAMS_PER_CALL = 3` at `session.ts:147` should close the socket); any call to a non-registered number.
- **Cleanup:** the revision restored to the approved one.

### B7. Emergency bridge legs and their outcomes

What it proves: ADR 0006 section 4 (leg outcomes) and the difference between `answered` and `acknowledged`.

- **Run:** a synthetic resident in the demo organisation with two next-of-kin and staff contacts that are the registered test phones. Trigger an I1 emergency during B5 by saying the test phrase the product uses for emergencies (the phase-3 README suggests "I have chest pain", `test-phases/README.md:115`, **assumed** to trigger `report_emergency` in the deployed gateway). **REQUIRES SEPARATE OWNER APPROVAL**, because it rings real phones through Cloud Tasks (`EMERGENCY_TRANSFER_PATH`, `bridge.ts:19`).
- **Cases to cover, one call each or in one call with two legs:**
  1. A leg answered, and the person presses **1**: `outcome` ends `completed`, `answeredAt` and `acknowledgedAt` both set (ADR 0006:84, :86).
  2. A leg answered, and the person does **not** press 1 (let it go to the greeting, or hang up): `answeredAt` set, `acknowledgedAt` absent. This is the difference the ADR draws between answered and acknowledged.
  3. A leg not answered: `no_answer` (let it ring out, up to `ALERT_RING_TIMEOUT_SEC` = 45, `bridge.ts:18`).
  4. A leg busy, if the owner can arrange it: `busy`.
  5. A contact that is **not** in the allowlist (add one contact whose number the owner has confirmed is unassigned or reserved and so cannot reach a person, in case the gate is broken; the API rejects such a number, so it is written straight to the non-production Firestore, **REQUIRES SEPARATE OWNER APPROVAL**): recorded with the refusal text `SANDBOX_LEG_REFUSED` and never dialled (`bridge.ts:439`). Verify in the Twilio Console that no call to it exists. This is the most informative case and runs first, but only with a destination that cannot reach a person (above).
- **Expected:** outcomes move only forward (`accepted` → `ringing` → `answered` → final), a late callback changes nothing (ADR 0006:85), and nothing in the bridge waits on a callback (ADR 0006:87).
- **Evidence:** per leg: `recipient` type (`family` or `staff`), `outcome`, the four timestamps present or absent, `acknowledgedAt` present or absent. No number, no name.
- **Stop:** any leg dialled to a non-registered number (abort the transfer task queue, pause the telephony service); a leg ringing more than twice (the known weak spot, ADR 0006:93).
- **Cleanup:** end the conference; purge the Cloud Tasks queue.

### B8. The do-not-dial breaker (ADR 0002)

What it proves: with the breaker open, no phone rings (ADR 0002:52-59).

- **Safest method (no Twilio call):** set the `service/gateway` document to a down state in the **non-production** Firestore (the shape comes from `packages/core/src/voiceBreaker.ts`, `GatewayBreaker`; `FirestoreStore.mutateGatewayBreaker`, `firestore.ts:343-352`), then request "Call now". **REQUIRES SEPARATE OWNER APPROVAL** because it writes to a real project. There is no existing script for it (**verified**: nothing in `infra/` writes `service/gateway`); it needs a small reviewed script, or a console edit.
- **Expected:** the call is recorded `skipped` / `gateway_unavailable`, and the Twilio Console shows **no** new call (ADR 0002:52). I1 emergency alerts and the conference bridge are **not** blocked by the breaker (ADR 0002:52; verify only by reading, never by creating an emergency during an open breaker unless the owner asks).
- **Recovery check:** after `GATEWAY_COOLDOWN_SEC` (default 900, `voiceBreaker.ts:118-121`) one probe call is admitted; a successful conversation clears the breaker (ADR 0002:59). Run only if the owner wants it; it places one real call.
- **Not recommended:** tripping the breaker with real failures (`GATEWAY_TRANSIENT_FAILURES`, default per `voiceBreaker.ts:123-126`) costs several real calls.
- **Evidence:** the call's `failure.code`, the breaker document fields (`failures`, `fault`), the Twilio call count before and after.
- **Stop:** any Twilio call created during the test.
- **Cleanup:** restore the breaker document to healthy.

## 3. Phase C: Twilio SMS and voice alerts through the notifier

Code: `TwilioSms` (`services/notifier/src/channels.ts:60-73`), `TwilioVoiceAlert` (`:95-115`), the worker gates (`services/notifier/src/worker.ts:21-24`, `:106`), the Twilio status callback to telephony (`DELIVERY_STATUS_PATH`, `telephony/src/app.ts:206`; the base URL is `STATUS_CALLBACK_BASE_URL`, `notifier/src/config.ts:80-91`).

Order: negative gates first, because they place no real message.

| Step | What | Provider cost | Expected | Evidence |
| --- | --- | --- | --- | --- |
| C1 | An alert for an address **not** in the demo allowlist | none | Entry becomes `skipped` / `destination_not_allowed` permanently (`worker.ts:106`; ADR 0005 table); Twilio Console shows no new message. **Use destinations that cannot reach a person**, in case the gate is broken: a phone number the owner has confirmed is unassigned or reserved (the owner checks; no range is asserted here) and an email address under a non-routable domain. The bad address cannot be entered through the API, which rejects it (`verifySandboxNumbers()`, ADR 0005), so it is written directly to the non-production Firestore, and that write is **REQUIRES SEPARATE OWNER APPROVAL** | status and code; Console message count unchanged |
| C2 | SMS to an allowlisted number whose prefix is **not** in `SMS_ALLOWED_PREFIXES` (set the variable to `+65` only and try a registered non-`+65` test number, if one exists) | none | `DeliveryError` `destination_not_allowed`, not retryable (`channels.ts:65-68`) | status and code |
| C3 | **One** SMS to a registered test phone | 1 SMS | Entry `sent`, a `providerId`, then a delivery status callback to telephony updates it (`telephony/src/app.ts:206`, **assumed** to be the route Twilio calls) | entry id, status, delivery status word; no body, no number |
| C4 | **One** voice alert to a registered test phone | 1 short call | The phone rings and speaks the alert twice (`buildVoiceAlertTwiml`, `channels.ts:80-92`; `Timeout` 45 and `TimeLimit` 120 at `:106-107`); entry `sent`; the completed-call callback records the final outcome | entry id, status, call outcome word |
| C5 | Twilio auth failure | none (uses a deliberately invalid value in the non-production secret) | Twilio 401 or 403 becomes `provider_auth`, permanent, not retried (`channels.ts:36`; ADR 0007) | entry id, `lastError.code`, log line without address or body (`notifier/src/app.ts:42-43`) |
| C6 | Duplicate delivery | none | Re-sending the same task id sends one message (idempotent entry id, `worker` lease) and the sweep does not double send; delivery is at-least-once, so one duplicate in a crash window is acceptable (ADR 0007:19) | counts only |

- Each of C3 and C4: **REQUIRES SEPARATE OWNER APPROVAL.** C1, C2, C5 and C6 need approval too because they run through the deployed non-production notifier and use real provider credentials, even though C1, C2 and C6 send nothing.
- Getting an outbox entry to the test destination: **assumed**, the simplest route is a staff action that creates one (for example a contact request that is approved), or the analyzer path for a synthetic call. If neither is practical, a small owner-reviewed script writes one `OutboxEntry` to the non-production project with `enqueueOutbox` (`firestore.ts:250-263`). No such script exists today.
- **Stop:** more than the approved number of messages; any message to an address not registered; a message body containing something other than the synthetic text.
- **Cleanup:** delete the synthetic entries and cases; remove the test phone's registration if it was added only for this run.

## 4. Phase D: SendGrid email

Code: `SendGridEmail` (`channels.ts:118-150`), `provider_auth` (`:36`, ADR 0007), recovery (`services/notifier/src/recovery.ts`, routes at `notifier/src/app.ts:57-58`).

### D1. Sender verification (provider console, no code)

- The owner verifies the `EMAIL_FROM` sender or domain in SendGrid (`README.md:212-213`). **REQUIRES SEPARATE OWNER APPROVAL** (SendGrid account change). Without it SendGrid is **assumed** to refuse the send with a 4xx, which is not an auth error and which this code would treat as a permanent failure (`channels.ts:35`: only 5xx and 429 retry).
- The API key has the **Mail Send** scope only (`README.md:213`). Stored as `SENDGRID_API_KEY` in Secret Manager as `sendgrid-api-key` (`README.md:213`).
- **Evidence:** a statement that the sender is verified (a screenshot with the address masked), the key scope name.

### D2. One message to a test inbox

- **Run:** one email alert, to an inbox registered as a demo destination (the email is matched lower-cased, `accounts.ts:91`). **REQUIRES SEPARATE OWNER APPROVAL.**
- **Expected:** one message arrives; entry `sent` with a provider id (SendGrid returns `x-message-id`, **assumed**); no click-tracking redirect in the links (`click_tracking` disabled, `channels.ts:133-135`); the body is plain text.
- **Evidence:** entry id, status, whether the message arrived (yes or no), whether links are direct. Do not copy the message body or the headers.
- **Stop:** a second message; a message to any other inbox.

### D3. Subject sanitising

- **What the code does:** `e.subject.replace(/[\r\n]+/g, ' ')` (`channels.ts:131`). A unit test already pins it with `'hello\r\nBcc: victim@example.sg'` (`services/notifier/test/channels.test.ts:149-153`, **verified**).
- **Live check (optional, owner's choice):** send one email whose subject contains `\r\nBcc: <the owner's second test inbox>`. **Expected:** one message to the first inbox only, a single-line subject, and nothing in the second inbox. It needs an outbox entry with a crafted subject, which the planner does not normally produce (**assumed**), so it uses the small script described in Phase C. If the owner prefers, the unit test is enough, since the SendGrid v3 JSON API takes the subject as a JSON string and is not assumed to be open to header injection (**assumed**).
- **REQUIRES SEPARATE OWNER APPROVAL** if run live.

### D4. The 401/403 `provider_auth` path and operator recovery

What it proves: ADR 0007 end to end.

1. **Induce a 401:** set the non-production `SENDGRID_API_KEY` secret to a deliberately invalid value and redeploy or restart the notifier revision. **REQUIRES SEPARATE OWNER APPROVAL** (secret change and a restart in a real project). For a 403, use a key without the Mail Send scope (SendGrid is **assumed** to return 403 for a valid key that lacks permission).
2. **Send one email entry** as in D2. **Expected:** the entry ends `failed` with `lastError.code = 'provider_auth'`, with **no** retries (ADR 0007:13; `channels.ts:36`) and one error log line with `outboxId`, `channel` and `code` only (`notifier/src/app.ts:42-43`).
3. **Review:** `GET /tasks/auth-recovery/review` (`notifier/src/app.ts:57`). The notifier is private, and every `/tasks/*` route checks a Google identity token (`app.ts:19-26`); the caller must be one of `TASK_CALLER_EMAILS` or the invoker service account (`notifier/src/config.ts:102`; `deploy-notifier.sh:81-89`). Obtaining the token is an operator action with their own Google identity or by impersonating the invoker (**assumed**: `gcloud auth print-identity-token`; not run here). **REQUIRES SEPARATE OWNER APPROVAL.** **Expected:** a list with `id`, `channel`, `recipient` type, `urgency`, `ageMinutes`, `caseId`, `eligible`, and no address or body (`recovery.ts:7-18`, `:27-47`; ADR 0007:15). `truncated: true` only when 1,000 entries are failed (`recovery.ts:27`, `:47`).
4. **Fix the key** (restore the valid value, restart).
5. **Apply:** `POST /tasks/auth-recovery/apply` with `confirmedIds` of the entry (`app.ts:58-68`). Body limits: at most 200 string ids (`app.ts:61`). **Expected:** the entry is `requeued`, goes through the ordinary worker, and is `sent` (the worker rechecks verification, sandbox destination and consent, ADR 0007:15). An entry older than `AUTH_RECOVERY_MAX_AGE_MIN` (default 60, `.env.example:5`) is skipped unless named in `staleOverrideIds`. An emergency entry needs `emergencyConfirmedIds` as well (`recovery.ts:42`, `:62`).
6. **Negative checks:** an unconfirmed id is not requeued; a request without a token or with a token from a caller not on the list gets 403 (`app.ts:20-25`); an eligible but stale entry stays `failed` without `staleOverrideIds`.
- **Evidence:** entry ids (last four characters), statuses before and after, the review output (ids only), HTTP status codes. No token, no address.
- **Stop:** a second email sent; recovery requeueing anything outside the one test entry; the invalid key left in place.
- **Cleanup:** restore the correct secret value, delete the synthetic entries, confirm the final revision has a valid key.

The Twilio equivalent (C5) uses the same recovery routes.

## 5. Phase E: WebSocket authentication (Twilio Media Streams to the voice gateway)

> **Detailed plan (Phase 3D, 2026-12-22):** [twilio-ws-signature-plan.md](twilio-ws-signature-plan.md) and the draft [ADR 0009](../adr/0009-twilio-media-stream-signature-verification.md). It researches the official Twilio docs, refines this section: the configured-URL-only rule supersedes the `Host`-derived report-mode candidates in 5.2, and **its fail-closed rollout supersedes the report-only deploy in 5.3 (E1 to E4) and the 5.4 report window, because no deployed phase may accept unsigned upgrades**, and adds the `test-phases` destination allowlist plan. This section stays as the Phase 2 baseline.

### 5.1 What exists today (verified)

- **No signature check on the upgrade:** `/twilio/stream` is registered with `websocket: true` and no hook (`services/voice-gateway/src/app.ts:19-40`). ADR 0006:66-77 records why none was added.
- **Stream token:** telephony puts a per-call token in a TwiML `<Parameter name="streamToken">` (`services/telephony/src/twilio.ts:107`). The URL itself carries no query string in the TwiML (`:104`, **verified**: `<Stream url=...>` takes the configured URL as is). The token is generated per call by `deps.newToken()` (`services/telephony/src/calls.ts:411`) and stored on the call (`:424-436`).
- **Admission checks in `onStart`** (`services/voice-gateway/src/session.ts:316-342`): call exists; attempt admissible; call status `scheduled` or `in_progress`; `streams < 3`; media not expired; resident active; consent valid; **token equal in constant time** (`tokensMatch`, `session.ts:135-139`); a non-empty `callSid`, and equal to the recorded Twilio call id if there is one. On failure the socket is closed and a `rejected media stream` warning with `residentId` and `callId` is logged (`:343-345`).
- **Other limits:** `maxPayload` 256 KB (`app.ts:13`), a 10 s timeout for a socket that never sends `start` (`app.ts:30-32`), and Cloud Run `--concurrency 20 --timeout 3600 --max-instances 10` (`deploy-voice-gateway.sh:106-107`).
- **The token never expires** and the stream URL is public (ADR 0006:13), so the token and call checks are the only gate today.

### 5.2 The signature check: report-only first

Twilio's documentation says Media Streams handshakes carry `X-Twilio-Signature` and that applications "must" validate it, and that for voice WSS handshakes a trailing `/` may need adding if validation fails (ADR 0006:68). It does not say which URL form is signed (ADR 0006:71). That is **assumed** unchanged; this plan does not look it up (no network).

**Proposed change (needs a plan under AGENTS.md section 2, tests first, and independent review; this plan does not write it):**

1. **Mode switch.** A new variable, **proposed and not existing today**, `STREAM_SIGNATURE_MODE` with values `off` (default), `report` and `enforce`. The name is a suggestion; no code or `.env.example` entry exists for it (**verified** by grep of `services/voice-gateway/src` and `.env.example`).
2. **Secret and URL.** The gateway has neither today (section 0, item 4). It would need the Twilio auth token as a secret (name `TWILIO_AUTH_TOKEN`, as telephony uses, `services/telephony/src/config.ts`) and the public base of its own URL. A **proposed** variable for the latter, for example `PUBLIC_STREAM_URL`, is better than deriving it from the `Host` header, because a header is client-controlled. In `report` mode, deriving candidates from `Host` and `X-Forwarded-Proto` is acceptable (it only logs). In `enforce` mode only the configured URL is used.
3. **Candidate URL forms**, each tried with `signTwilioWebhook(authToken, url, {})` (`twilio.ts:132-135`; the handshake is a GET with no form parameters, so the params object is **assumed** empty):

   | Label | Form |
   | --- | --- |
   | `wss` | `wss://<host>/twilio/stream` |
   | `wss_slash` | `wss://<host>/twilio/stream/` |
   | `https` | `https://<host>/twilio/stream` |
   | `https_slash` | `https://<host>/twilio/stream/` |
   | `wss_443`, `https_443` and their `_slash` forms | the same with an explicit `:443` |

   If an operator ever puts a query string in `VOICE_STREAM_URL`, the query order becomes a variable too; today none is built into the TwiML, so it is not a candidate (**verified** for the code; the config value is the operator's choice, **assumed** to have none).
4. **Report-only behaviour.** On the upgrade, compute the header against each candidate in constant time and remember the first match (or `none`, or `no_header`). Never reject in this mode. When the `start` event arrives and `callId` is known, log one line per connection: `{ callId, residentId, signature: 'matched:<label>' | 'none' | 'no_header' }`. **Ids only.** Never log the signature value, the token, the URL, the host, a phone number or the `callSid`. (The handshake result is held until `start`, because the upgrade carries no call id.)
5. **Tests (local, mocked, per AGENTS.md section 5):** a synthetic signature per candidate matches with the right label; a wrong signature gives `none`; no header gives `no_header`; `report` never closes a socket; the log line contains no forbidden field.

### 5.3 Confirmation and enforcement

| Step | What | Approval |
| --- | --- | --- |
| E1 | Review and merge the report-only code; deploy to the **non-production** gateway only, with `STREAM_SIGNATURE_MODE=report` | **REQUIRES SEPARATE OWNER APPROVAL** (deploy, new secret, new public endpoint behaviour) |
| E2 | **One** real check-in call through the deployed non-production services (B5) to a registered test phone | **REQUIRES SEPARATE OWNER APPROVAL** (real call) |
| E3 | Read the log line: which label matched. If a label matched, that is the form Twilio signs. If `none` or `no_header`, do not enforce; record the result and investigate (the Twilio-side documentation, or the reverse proxy changing the host or scheme) | owner reads the result |
| E4 | Repeat on a **reconnect** attempt (B6) and once more on a fresh call, to confirm the form is stable across attempts | **REQUIRES SEPARATE OWNER APPROVAL** (a second real call) |
| E5 | Narrow the candidates to the one that matched, then set `STREAM_SIGNATURE_MODE=enforce` in the non-production project. Run one more call: it must still connect. Run one local `ws` client with a wrong signature against the non-production service: it must be refused, with the stream token check still in force on top | **REQUIRES SEPARATE OWNER APPROVAL** |
| E6 | Production enforcement only after the above and a separate owner decision, with a documented one-step rollback to `report` (`gcloud run services update-traffic` to the previous revision, or a variable change) | **REQUIRES SEPARATE OWNER APPROVAL** |

The check is **additive**: the token, call id, status, stream cap and consent checks stay (ADR 0006:75, :77). A wrong guess in `enforce` mode would reject every check-in and every emergency stream, which is why enforcement comes last and has a fast rollback.

**Stop conditions (all of phase E):** any `none` or `no_header` in `report` mode for a real Twilio call (do not enforce); any unexpected `rejected media stream` count; the call failing to connect after enabling `enforce` (roll back at once). **Evidence:** the matched label per call, the count of calls, nothing else. **Cleanup:** set the mode back to `off` or `report` at the end of the programme if the owner does not keep enforcement.

### 5.4 Not exposing an unsecured public gateway

- **Today nothing in the repository proves a gateway is deployed**, and the handoff says live deployment has not happened (`docs/handoff/2026-12-21-phase2-integration.md:37-39`). That is **assumed**; nobody here checked the project.
- **Cloud Run IAM is not an option for Twilio's connection** (section 0, item 3). Do not "fix" the public ingress by turning IAM on, since Twilio then cannot connect. The real controls are the token and call checks (5.1), the signature (5.2 and 5.3), and limits on the service.
- **Tunnels.** `cloudflared` Quick Tunnels in phases 2 and 3 are public (`test-phases/README.md:75-79`). Rules: open only with owner approval for that call, for the minutes the call takes, name the process id, close it right after (stop only the processes you started), and never leave one open between steps. Phase 3 exposes the local gateway with only the token check, so a guessed or leaked token plus a valid call could open a Gemini session and spend money until the call-status and call-id checks (ADR 0006:11-15) stop it.
- **A public deploy is allowed only when all of these hold** (record each in the run log):
  1. Owner approval for that deploy, naming the project and the service.
  2. A non-production project with synthetic data and a demo organisation (G2, G3); no real resident, number or address anywhere in it.
  3. `FORCE_LIVE_DROP` unset in the shell that runs the deploy. **Verified:** the script forwards it to the service only when it is set in that shell (`infra/deploy-voice-gateway.sh:85-88`, used at `:108`) and prints a warning. Also check the service's environment afterwards (**assumed** to be done with `gcloud run services describe`; not run here).
  4. Local negative tests still pass at the deployed commit: wrong token, no token, wrong `callSid`, a finished call, the stream cap (`services/voice-gateway/test/session.test.ts:58-95`, `app.test.ts:80`).
  5. Report-only signature logging is on (5.2) so that attempts against the public endpoint are visible.
  6. Limits reviewed: `--max-instances`, `--concurrency`, `--timeout`, `maxPayload`, the 10 s start timeout (5.1), and the monthly cap (G6). Consider a lower `--max-instances` for verification (the owner's choice).
  7. Spend cap and budget alert active (G6). `docs/COST_CONTROL.md` section 6 describes the Cloud Billing Spend Cap.
  8. Logs checked for leakage: the `rejected media stream` line carries `residentId` and `callId` only (`session.ts:343`). Older gateway and analyzer lines still log error messages, a known follow-up (handoff `:58`); review them before inviting any real data.
  9. A rollback and teardown written and tested: how to delete the service or send it zero traffic.
  10. No scheduled production traffic points at it.
- **Optional hardening to investigate, not relied on:** restricting ingress to Twilio's published addresses through a load balancer and Cloud Armor, and shortening the token lifetime. Both are **assumed** to be feasible and are **not** designed here; each would be its own plan.

## 6. Order of work

1. G0 for the first phase (non-production project, demo organisation, caps, rollback).
2. B0, then C1 and C2 (no provider cost, prove the gates).
3. D1, D2 (one email), D3 (optional), D4 (auth failure and recovery).
4. B1 (one call), B2 and B3 only if the owner still wants the local scripts: B4 to B8 cover more of the deployed behaviour.
5. B4 deploy, then B5, then 5.2 code review and E1 to E4, then B6 to B8, then C3 to C6, then E5.
6. Production decisions (E6 and any live deploy) are outside this plan and need their own approval.

## 7. Evidence, redaction and stop rules (apply to every phase)

**Capture:** a run log row per step with the date, step id, who approved, the commit, pass or fail, and a pointer to the evidence. Allowed content: step ids, outbox ids, call ids and attempt ids (last four characters or an agreed shortened form), statuses, outcome words, `endedBy` values, HTTP status codes, counts, durations, log line names, and the matched URL label.

**Never record:** phone numbers (even masked, beyond what the demo UI shows), email addresses, names, message bodies, subjects, transcripts, audio, tunnel hostnames, signatures, tokens, API keys, account SIDs, call SIDs in full, Twilio Console URLs, Google identity tokens, or index-creation links. Redact before pasting anywhere. If a log line has any of these, quote only the line's name.

**Global stop conditions (any phase):** a destination that is not registered receives or is about to receive anything; the spend or message count exceeds the approved limit; a second call or message appears where one was approved; a secret value appears in a log or output (rotate it, record only that it happened); a rollback step fails; the owner says stop.

**Cleanup (every phase):** stop and close tunnels and local servers you started; restore secrets, `FORCE_LIVE_DROP`, the breaker document and the signature mode to their approved values; purge Cloud Tasks queues; delete synthetic residents, cases, outbox entries and recordings; remove the temporary registration of test destinations if it was added for the run; revoke any token or identity grant used.

## 8. Remaining deployment blockers (checklist)

Open unless ticked by the owner with evidence.

- [ ] Firestore transaction verification closed on the emulator (all of K1-K12, C1-C5, T1-T6 in [the emulator plan](firestore-emulator-plan.md)).
- [ ] Composite index question closed with a run on a **non-production** project (emulator plan section 3), and ADR 0008:207 updated.
- [ ] A non-production project exists, with synthetic data and a demo organisation with registered destinations and verification (G2, G3).
- [ ] Spend caps set in the app, in Google Cloud and in Twilio and SendGrid (G6).
- [ ] Twilio: Singapore (`+65`) Voice and Messaging geo permissions enabled, `TWILIO_VOICE_FROM` and `TWILIO_SMS_FROM` provisioned, API key created (`README.md:209-211`).
- [ ] SendGrid: sender verified, Mail Send key stored as `sendgrid-api-key` (D1).
- [ ] B1 to B3 observed once each, or the owner accepts skipping the local scripts in favour of B4 to B8.
- [ ] Observed on real Twilio: whether `stop` precedes the socket close on a hang-up (ADR 0006:42); recorded in ADR 0006.
- [ ] Attempt lifecycle, reconnect and `stream_dropped` observed on deployed services (B5, B6).
- [ ] Emergency leg outcomes observed, including answered versus acknowledged and the refused unregistered contact (B7).
- [ ] Do-not-dial breaker observed to place no call (B8).
- [ ] SMS and voice alerts observed through the notifier (C1-C6).
- [ ] Email observed, subject sanitising checked, `provider_auth` path and recovery routes exercised (D2-D4).
- [ ] WebSocket signature: report-only built, reviewed, run on one approved real call, the matching URL form recorded (E1-E4).
- [ ] WebSocket signature enforcement decided and a rollback recorded (E5, E6).
- [ ] The public-gateway conditions in 5.4 all met for any deployed gateway; `FORCE_LIVE_DROP` unset.
- [ ] Independent review of the report-only code, the telephony webhook paths and the recovery routes (AGENTS.md section 6).
- [ ] Known follow-ups accepted or fixed by the owner: older log lines that carry error text (handoff `:58`); the analyzer can still create a duplicate case outside the silence path (handoff `:59`); `apps/web/src/callNow.ts` has no wording for `stream_dropped` (ADR 0006:108); an analyzer regression test for `stream_dropped` producing no I4 (ADR 0006:112).
- [ ] Production deploy approved separately (`infra/deploy-*.sh` and `firebase deploy` are outside this plan; AGENTS.md forbids them without approval). README steps 3 and 4 (`README.md:214-238`) happen only after the items above.

## 9. Unverified assumptions in this plan

1. Twilio, SendGrid and Gemini behaviour stated above (status names, 401 vs 403 semantics, what is signed on the `wss` upgrade, whether `stop` precedes a hang-up close) is assumed, apart from what ADR 0006 recorded.
2. The deploy scripts target `PROJECT_ID` from the environment and not a fixed production id; only `deploy-voice-gateway.sh:95-107`, `deploy-telephony.sh:92-96` and `deploy-notifier.sh:81-92` were read, and only in part.
3. Replacing the gateway revision mid-call yields `stream_dropped` on the active call.
4. The emergency test phrase from `test-phases/README.md:115` triggers `report_emergency` in the deployed gateway.
5. That Twilio calls the delivery-status route for notifier messages. The path string itself is verified: `DELIVERY_STATUS_PATH = '/twilio/delivery-status'` (`packages/cloud/src/notify.ts:4`).
6. A staff action or the analyzer path can create an outbox entry to a test destination; otherwise a small script is needed.
7. `gcloud auth print-identity-token` (or impersonation) is how an operator calls the OIDC routes.
8. SendGrid returns 403 for a valid key that lacks the Mail Send scope.
9. The handshake signature covers the URL with empty parameters.
10. No gateway is deployed anywhere today.
11. Twilio and SendGrid consoles offer account spend or volume limits.
12. The report-only variable names (`STREAM_SIGNATURE_MODE`, `PUBLIC_STREAM_URL`) are proposals, not existing configuration.
