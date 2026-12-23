# Phase 4: live verification checklist

- **Status:** proposed. Nothing here has been run. Every step that touches a real service, account, number or inbox **requires separate owner approval**, recorded in the run log before the step starts. Approving one step does not approve the next.
- **Date:** 2026-12-23
- **Base:** `faheem` after the Phase 3 integration (Phases 3A to 3F)
- **Detailed sources:** this checklist is the practical order of work. The reasoning, citations and stop rules are in these documents; where they disagree, the more specific one wins:
  - [provider verification plan](provider-verification-plan.md) (Phases B, C and D);
  - [WebSocket signature plan](twilio-ws-signature-plan.md) (rollout E1 to E9, Gates A to C, sections 7.1 to 7.3);
  - [ADR 0009](../adr/0009-twilio-media-stream-signature-verification.md), which stays Proposed until the signed URL form is observed.
- **Never:**
  - use the production Firebase project `kopichat-cfb13` for verification;
  - open a public tunnel without its own approval;
  - put a credential value in chat, docs, Git or logs;
  - run `infra/*` or `test-phases/*` outside an approved step.

## 1. Accounts and one-time setup

| # | Item | Owner action | Notes |
| --- | --- | --- | --- |
| S1 | **Non-production GCP and Firebase project** | Create, for example `kopichat-verify-<suffix>`, with billing attached | Synthetic data only. All deploys in this checklist target it, and `PROJECT_ID` must name it in every deploying shell |
| S2 | **Billing guard rails** | Create a Cloud Billing budget with alerts, and set a Spend Cap on S1 | See [COST_CONTROL.md](../COST_CONTROL.md) section 6. Set `AI_MONTHLY_CAP_USD` low (for example `5`) and keep `AI_SPEND_STOP_FRACTION=0.9` |
| S3 | **Isolated Twilio account** | Create a dedicated subaccount (plan Q8), or record the isolation you accept instead | Subaccounts have their own Auth Token (Twilio docs). Do not use the complimentary balance until the owner approves that |
| S4 | **Twilio account limits** | Set the smallest practical usage triggers or alerts on S3 | The app ledger counts Gemini spend only, so Twilio spend needs its own limit |
| S5 | **Singapore number** | Buy one `+65` voice-capable number (and SMS-capable if Phase C runs) in S3 | Singapore numbers generally need a regulatory bundle (Console → Phone Numbers → Regulatory Compliance): allow time for review. Confirm the monthly price in the Console |
| S6 | **Geo permissions** | Enable Singapore (`+65`) for Voice and Messaging in S3 | No other country |
| S7 | **Dialling API key** | Create a **Standard** API key (`SK…`) in S3 | The Standard key dials. It cannot read Accounts or Keys, which is why the A4 check authenticates with the Account SID and token |
| S8 | **SendGrid** (only if Phase D runs) | Use a trial account (currently 60 days, 100 emails a day). Verify the sender (`EMAIL_FROM`). Create a key with **Mail Send** scope only | After the trial, the cheapest paid plan is a monthly subscription. Confirm in the SendGrid console |
| S9 | **Gemini on Vertex AI** | Enable the Vertex AI API in S1, and keep `GEMINI_MODEL` at the repository default unless approved | Live cost is bounded by `GEMINI_LIVE_PRICE_PER_MIN` (0.15, ADR 0003) |
| S10 | **Registered test destinations** | At most two phones and two inboxes, each the owner's or with the holder's recorded consent | These are the same numbers used in `TEST_DESTINATION_ALLOWLIST` and the demo organisation's destinations (ADR 0005) |
| S11 | **Demo organisation in S1** | `infra/set-demo-destinations.mjs` and `infra/verify-organization.mjs` against S1 only | Writes Firestore, so it needs approval. Daily scheduling stays off for demo organisations |

## 2. Configuration names

The list is names only. Values live in Secret Manager in S1, or in a gitignored `.env*` file for the local harness.

**Secret Manager (S1):**
- `twilio-account-sid`, `twilio-auth-token`, `twilio-api-key-sid`, `twilio-api-key-secret`;
- `sendgrid-api-key` (Phase D only).

**Deploy-time inputs in the deploying shell** (see `.env.example`):

| Name | Used by | Rule |
| --- | --- | --- |
| `PROJECT_ID` | all deploy scripts | Must be S1 |
| `STREAM_SIGNATURE_MODE` | `deploy-voice-gateway.sh` | Must be `enforce`. Gate A refuses anything else |
| `STREAM_SIGNATURE_FORMS` | `deploy-voice-gateway.sh` | `+`-separated labels from the owner-approved candidate set (plan Q7: first `wss` and `wss_slash`) |
| `TWILIO_AUTH_TOKEN_SECRET_VERSION` | both scripts | A pinned version number, never `latest` |
| `TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION` | gateway script | Only during an approved token rotation (E7R) |
| `GATEWAY_REGION` | both scripts | Default `us-central1`. Both scripts derive the stream URL from it |
| `CALL_QUEUE_MAX_ATTEMPTS`, `CALL_QUEUE_MAX_RETRY_DURATION` | `deploy-telephony.sh` | Defaults keep today's queue. For the rejection drill, use `1` and `0s`, read back by Gate B4 |
| `TWILIO_VOICE_FROM`, `TWILIO_SMS_FROM`, `EMAIL_FROM`, `RECORDINGS_BUCKET` | deploy scripts | The S5 number, the S8 sender, and a bucket in S1 |
| `AI_MONTHLY_CAP_USD`, `AI_SPEND_STOP_FRACTION`, `GEMINI_LIVE_PRICE_PER_MIN` | telephony, analyzer and API services | See [COST_CONTROL.md](../COST_CONTROL.md) |

`PUBLIC_STREAM_URL` (gateway) and `VOICE_STREAM_URL` (telephony) are **derived** by the scripts from one definition. Do not export them.

**Local harness** (`test-phases/.env.local`, gitignored; never pasted anywhere):
- `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`;
- `TWILIO_VOICE_FROM`, `TEST_CALL_TO`, `GEMINI_API_KEY` (phase 3);
- `TEST_DESTINATION_ALLOWLIST` (comma-separated E.164 list of the S10 phones). The scripts refuse to dial anything else, or anything at all if the list is missing, empty or malformed.

## 3. Test environment requirements (gate before any live step)

- [ ] `faheem` checked out at the approved commit. These all pass:
  - `npm ci`;
  - `npm run check`;
  - `npm run build`;
  - `npm run build -w @kopichat/web`;
  - `npm run test:emulator`, with Java 25 by `PATH` prefix.
- [ ] S1 to S11 done for the steps being approved.
- [ ] Call dispatch stays paused through deployment. Both deploy scripts pause the `outbound-calls` queue and any existing dispatch Scheduler job, and never create or resume either one. The only way to resume dispatch is `infra/enable-dispatch.sh`. It requires `GATE_C_CONFIRMED` to equal `<PROJECT_ID>:<gateway serving revision>:<telephony serving revision>` and re-reads Gate B, so run it only after the approved Gate C call. The operator composes that value from the revisions `run-gate-c-call.sh` reports, and only after seeing `accepted:<label>` on them; the script never prints a ready value. After resuming or creating the job, `enable-dispatch.sh` reads both services again and pauses the job if Gate B fails or a revision moved. That narrows the race but does not close it, so run it with one operator and no deploy or traffic change in flight.
- [ ] `infra/deploy-code.sh` refuses the `voice-gateway` target. Deploy the gateway only with `deploy-voice-gateway.sh`.
- [ ] `FORCE_LIVE_DROP` unset. Gate A refuses it.
- [ ] Written rollback for the step: the secured previous revision, or withdrawal of the endpoint, plus teardown of every public URL including revision tags (plan section 7.3).
- [ ] A run log started that records approvals, timestamps, the last four characters of IDs, outcomes and spend. Never record numbers, names, URLs with queries, tokens or signatures.

## 4. Estimated costs (list prices, USD, checked 2026-12-23)

| Item | Unit price | Source |
| --- | --- | --- |
| Outbound call to a Singapore mobile | $0.0578 / min | Twilio Singapore voice pricing |
| Outbound call to a Singapore landline | $0.0423 / min | same |
| Media Streams | $0.0044 / min | same |
| Conference (emergency bridge) | from $0.0018 / participant-minute | same |
| SMS to Singapore | $0.0591 / segment (+ $0.001 per failed message) | Twilio Singapore SMS pricing |
| Singapore number | from $1.15 / month (confirm the exact `+65` type in the Console) | same |
| Gemini Live | budgeted at ≤ $0.15 / min (a bound, not an invoice rate) | ADR 0003, COST_CONTROL.md |
| SendGrid | $0 on the 60-day trial, 100 per day | SendGrid |
| Cloud Run, Cloud Tasks, Firestore, Secret Manager | expected to be cents at this volume; not estimated precisely | confirm on the S2 budget |

**Per-call ceilings** (90 s conversation cap, assuming whole minutes are billed):
- A conversation call costs about **$0.35**: 2 min × $0.0578, plus 2 min × $0.0044, plus 1.5 min × $0.15.
- A ring-only call costs about **$0.13**.
- An emergency case costs about **$0.70**: the call plus 2 to 3 legs.
- A voice alert costs about **$0.12**, capped at 120 s.

| Stage | Steps | Ceiling |
| --- | --- | --- |
| **Stage 1: signature rollout (main path)** | E3, E6(c) if approved, E7, E9 confirmation (4 calls) | ≈ $1.40 |
| Phase scripts | B1 ring, B2 webhook, B3 voice (3 calls) | ≈ $0.61 |
| Service behaviour | B6 reconnect (1 call), B7 emergency (1 call, 2 to 3 legs) | ≈ $1.20 |
| Notifier | C3 one SMS, C4 one voice alert | ≈ $0.18 |
| Email | D2, and D4 if approved | $0 (trial) |
| Optional rotation drill (E7R) | 2 calls | ≈ $0.70 |
| Number rental | 1 month | from $1.15 |
| **Total, everything** | | **≈ $5.25 plus platform cents** |

The proposed USD 5 budget therefore covers Stage 1, the phase scripts, Phase C and the number rental (about $3.35), but not every optional step. **Owner decision (plan Q2 and Q14):** either keep USD 5 and defer E7R and B6/B7 to a second approval, or raise the cap to about USD 8 to cover everything with margin.

## 5. Order of work and manual steps

Each row is one approval. "Pass" is the acceptance criterion. On any stop rule, stop the step, roll back, and record it.

| # | Step | How (manual) | Pass | Stop if |
| --- | --- | --- | --- | --- |
| 1 | **Local gate** | Run the section 3 commands | All green | Any failure |
| 2 | **A4 account check** (plan Q12) | Run `node infra/check-twilio-account.mjs` from the owner's shell for S3 (see its header for usage). Credentials go in a mode-600 file or on stdin | A4a: 200 and a matching Account SID. A4b: the dialling key is found in that account. Only status codes and booleans are printed. Exit 0 is a pass, 1 a negative result, 2 means the check did not run | Any credential printed; a mismatch |
| 3 | **B1 ring** | `node test-phases/phase1-ring-test.mjs` (no `--dry-run`), `TEST_CALL_TO` in the allowlist | The test phone rings once and hears the AI disclosure greeting. Exactly one call appears in the Console | No ring in 60 s; a second call; any other number |
| 4 | **Guard negative** | Same script with `TEST_CALL_TO` **not** in the allowlist | Refused before dialling; no call in the Console | Any call created |
| 5 | **B2 webhook** | `phase2-webhook-test.mjs --dial` through one Quick Tunnel (tunnel approval) | Signed `/twiml` and `/twilio/status` are accepted. A local unsigned request gets 403 | A signature failure on a Twilio request; the tunnel still up after the call |
| 6 | **B3 voice** | `phase3-voice-test.mjs` once (tunnel and Gemini) | Greeting heard, barge-in works, `end_call` ends the call. Record whether a hang-up gives `resident` or `stream_dropped` (ADR 0006) | Call longer than the cap; spend over the limit |
| 7 | **E2 isolated deploy** | `deploy-telephony.sh`, pause the scheduler, then `deploy-voice-gateway.sh` with `enforce` and the approved forms | Gate A passes before any change. The health check passes (it is fatal). The gateway-side read-back passes before telephony is pointed at it. `infra/gate-b-readback.sh` (Gate B1 to B4, read-only) passes. The queue and scheduler stay paused | Gate A fails; the revision does not start; any unsigned upgrade accepted |
| 8 | **E3 first signed call** | With the `outbound-calls` queue still **paused**, make one staff "Call now" to a registered phone in the demo organisation. A paused queue still accepts the task. Then run `GATE_C_TASK=<that task id> infra/run-gate-c-call.sh`, which dispatches that one task with Cloud Tasks `tasks.run`, leaves the queue paused and prints the gateway and telephony revisions that served it. Record those revisions in the run log | The call connects and the gateway log shows `accepted:<label>` on the recorded revisions. If refused, the diagnostic names the matching label | A second call; an unregistered number |
| 9 | **E4/E5 narrow** | Set `STREAM_SIGNATURE_FORMS` to the observed label, redeploy, re-run Gates A and B, then C1 | Gate C1 passes against the observed label | No label matched (investigate, do not widen blindly) |
| 10 | **E6 negative probes** | (a) a local `ws` client with no header, (b) one with a wrong header, against the isolated URL. (c) optional drill with the queue at `1`/`0s`; export `GATE_B_DRILL=1` so `gate-b-readback.sh`, `run-gate-c-call.sh` and `enable-dispatch.sh` all read B4 back | (a) and (b) get 403 and nothing is logged beyond fixed fields. (c) shows what Twilio does after a refused upgrade (ADR 0009 R11) | Any probe accepted; a redial during (c) |
| 11 | **B5–B8 service behaviour** | Provider plan B5 (can share E3), B6 reconnect, B7 emergency legs (sandbox refusal case first), B8 breaker by document | As written in the provider plan for each step | As written there |
| 12 | **E7 confirm** | One call on the narrowed configuration | C1 and C2 pass | Failure to connect |
| 13 | **C notifier** | C1 and C2 negative gates first, then C3 one SMS and C4 one voice alert | `skipped`/`destination_not_allowed` for C1 and C2. `sent` plus a delivery callback for C3 and C4 | Any message to an unregistered address; more than approved |
| 14 | **D email** | D1 sender, D2 one message, D4 `provider_auth` recovery if approved | One message arrives with no tracking redirect. Recovery requeues only the confirmed entry | A second message; the invalid key left in place |
| 15 | **E8 rollback drill** | Roll back to the previous secured revision or withdraw the endpoint. Enumerate and remove every public URL and tag | Teardown verified for every URL | Any URL still reachable |
| 16 | **E9 production** | **Separate decision.** Deploy with the observed form, then one mandatory confirmation call before any scheduled traffic | C2 passes; then `infra/enable-dispatch.sh` (with `GATE_C_CONFIRMED`) is run by its own approval | Any failure: roll back |
| 17 | **Teardown** | Empty the recordings bucket, delete synthetic data, pause or delete S1 services, and rotate any secret that touched a log | Nothing left running that is not intended | — |

After step 9, record the observed signed form in ADR 0009, and let the owner move it from Proposed to Accepted.

## 6. Evidence and redaction

Record in the run log:
- statuses and outcome words;
- the last four characters of SIDs and IDs;
- timestamps;
- spend per step;
- Console screenshots with numbers masked.

Never record:
- phone numbers, names or email addresses;
- tunnel hostnames, or URLs with queries;
- tokens, signatures or API keys;
- recordings or transcripts. These stay local under `test-phases/recordings/` and are deleted at teardown.

## 7. Open owner decisions before Phase 4

These come from plan section 14 and this checklist:
- the budget (Q2 and the section 4 options);
- the subaccount (Q8);
- the first candidate forms (Q7);
- the rejection drill (Q9 and Q11);
- the A4 run (Q12);
- the rotation drill (Q14);
- `<Stream statusCallback>` (Q4);
- a telephony second token before any production rotation (Q5);
- unadmitted-attempt alerting (Q3).

Also decide whether a separate, approved `FORCE_LIVE_DROP` drill path is wanted, now that Gate A refuses the flag.
