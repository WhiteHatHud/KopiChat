# KopiChat

> **AI-powered daily voice check-in & 3D Singapore triage platform for Active Ageing Centres (AACs) and families.**
>
> **Collaborator & AI Agent (Agy) Context:** This README is the single source of truth for KopiChat's architecture, tech stack, Firestore database schema, what is already built and configured, and what needs to be done next.

---

## Project Status (What's Done vs. What's Next)

| Area | Status | Notes |
| --- | --- | --- |
| **Core Domain Engine (`I1`–`I5` Impacts)** | **Done** | Full Singapore localization (`+65`, `995` SCDF, `Asia/Singapore`, Singlish hedging, PDPA consent, `I1`–`I5` including **I5 Body Pain & Aches**). |
| **Backend Services (`api`, `telephony`, `voice-gateway`, `analyzer`, `notifier`)** | **Done** | Implemented, typechecked, and covered by automated tests (**127 active test suites / 2,445 passing tests, 64 emulator-gated tests skipped** in `npm run check`; 2,509 passing, none skipped, with `npm run test:emulator`; as of the Phase 3F integration on `faheem`, 2026-12-23). Phase 3 summary: [consolidated handoff](docs/handoff/2026-12-23-phase3-consolidated.md); next: [Phase 4 live verification checklist](docs/verification/phase4-live-verification-checklist.md). |
| **Web App (`apps/web`) & 3D Singapore Triage Map** | **Done** | React 19 + Vite 8 + Three.js interactive 3D "Little Red Dot" Singapore island map, culturally authentic Singaporean senior SVG avatars, 3-stage frosted-glass blur-zoom focus modal, unified search/filter toolbar, List View switcher, senior management, and read-only family portal. |
| **Firebase / GCP Project (`kopichat-cfb13`)** | **Done** | APIs enabled (`aiplatform`, `firestore`, `storage`, `identitytoolkit`), Native Firestore in `asia-southeast1` live, `firestore.rules` & `firestore.indexes.json` deployed, test accounts created, and 3 Singapore demo AACs (147 records) seeded. |
| **Local Live Dev (`localhost:5173` + `localhost:8080`)** | **Done** | Verified working end-to-end against live Firestore (`kopichat-cfb13`). |
| **Twilio voice hardening (Phase 2, Workstream A)** | **Done (local, mocked)** | Stream end reasons and emergency leg outcomes ([ADR 0006](docs/adr/0006-stream-end-reasons-and-emergency-leg-outcomes.md)), connection-attempt lifecycle and atomic silence-signal ownership ([ADR 0008](docs/adr/0008-connection-attempt-lifecycle.md)). See the [integration handoff](docs/handoff/2026-12-21-phase2-integration.md). |
| **SendGrid and notifier hardening (Phase 2, Workstream B)** | **Done (local, mocked)** | Provider auth failures are permanent and recoverable by operator review ([ADR 0007](docs/adr/0007-provider-auth-failures-and-recovery.md)). |
| **Pre-deployment verification** | **Required before live** | (1) Firestore transaction verification of `applyKeyedSignal` and the after-stream decision against the emulator or a non-production project; (2) Twilio WebSocket upgrade signature verification. See [What To Do Next](#what-to-do-next-actionable-checklist-for-collaborators--agy). |
| **Call outcome consistency (Workstream C)** | **Done (local, mocked), independently reviewed, integrated into `faheem` (Phase 3A); case-row chip fix integrated (Phase 3)** | Case calls carry a server `reach` (`classifyMissedAttempt`) that the web reach summary and "Talked in" use; `stream_dropped` reads as a technical fault on Call Now; staff see emergency alert calls as answered or pressed 1 (no numbers). See the [proposal](docs/handoff/2026-12-21-workstream-c-call-outcome-consistency.md) and [implementation handoff](docs/handoff/2026-12-21-workstream-c-call-outcome-consistency-implementation.md). Browser verification (Phase 3C): [report](docs/verification/phase3c-frontend-verification.md), the one defect found (case row chip) is fixed. |
| **Twilio (`+65` Voice & SMS)** | **Next** | Provision `+65` voice/SMS numbers, add credentials to `.env` & GCP Secret Manager. |
| **SendGrid (Email Alerts, Optional)** | **Next** | Verify sender email, generate Mail Send API key, add to `.env` & GCP Secret Manager. |
| **Cloud Run Production Deploy** | **Next** | Run `infra/deploy-*.sh` scripts (`telephony` → `voice-gateway` → `notifier` → `analyzer` → `api`) and `firebase deploy --only hosting`. |
| **Live End-to-End Phone Call Test** | **Next** | Verify a real AAC org (`infra/verify-organization.mjs`), enroll a consented `+65` test number, and place a live check-in call. |

---

## Inspiration & Problem Statement

By 2030, one in four Singaporeans will be aged 65 and above, and a growing number of seniors live alone in HDB flats across the island. While Singapore has strong community touchpoints—from **Active Ageing Centres (AACs)** and **Silver Generation Ambassadors** to community nursing posts—care teams and busy working children cannot call every vulnerable senior every single day.

Digital check-in apps often leave behind elderly residents in their late 70s and 80s who do not use smartphones or rely on a landline beside their armchair. **KopiChat** turns an ordinary daily phone call into a warm, zero-friction safety net that detects early warning signs before they become emergencies—and surfaces them on an interactive 3D Singapore triage workspace for AAC staff.

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend (`apps/web`)** | React 19, TypeScript 5.9, React Router 7, Vite 8, CSS Layers (`DM Serif Display` + `Avenir Next`) |
| **3D Visualization** | Three.js (`THREE.WebGLRenderer`, `ExtrudeGeometry`, `OrbitControls`, per-frame `Vector3.project` 3D-to-2D marker projection) + custom procedural SVG avatars + 2D SVG WebGL fallback |
| **REST API (`services/api`)** | Node.js 22+, Fastify 5, Zod 4, Firebase Admin SDK (Auth JWT + Firestore + Cloud Storage streaming) |
| **Real-Time Voice (`services/telephony`, `services/voice-gateway`)** | Twilio Programmable Voice & Media Streams (`μ-law 8 kHz` ↔ `PCM 16 kHz / 24 kHz`), Gemini Live API (`gemini-3.8-live`) via Vertex AI (`@google/genai`), dual-channel stereo WAV recording |
| **Post-Call AI Analysis (`services/analyzer`)** | Gemini 3.8 Flash (`gemini-3.8-flash`) via Vertex AI structured outputs, stereo VAD latency measurement, 28-day rolling speech baseline, PDPA retention purge |
| **Notifications (`services/notifier`)** | Twilio SMS (`+65`), Twilio Voice Alerts, SendGrid Email (optional), Firebase Cloud Messaging (FCM Web Push) |
| **Database & Storage** | Google Cloud Firestore (Native mode, `asia-southeast1`), Google Cloud Storage (private stereo call recordings bucket) |
| **Infrastructure & Orchestration** | Google Cloud Run (`asia-southeast1` + `us-central1` for voice-gateway), Cloud Tasks, Cloud Scheduler, Secret Manager, Firebase Hosting & Auth |
| **Testing** | Vitest 5 (`npm run check` runs full TypeScript check + 103 test suites) |

---

## Implemented Features

### 1. Five Daily Check-In Impacts (`I1`–`I5`)
- **`I1` — Acute Symptoms (Immediate Action):** Detects emergencies in real time (e.g., chest pain, breathlessness, falls—even when hedged in Singlish like *"aiyah, nothing serious lah"*). Advises calling **995** (SCDF), triggers immediate alerts, and initiates a live three-way conference bridge (`Press 1 to connect`).
- **`I2` — Nutrition & Meals (Monitor / Review Today):** Tracks consecutive days of skipped meals or poor appetite from natural daily conversation.
- **`I3` — Personalised Speech & Cognitive Baseline (Monitor / Review Soon):** Tracks response latency, self-repairs, lexical diversity (MATTR), and topic coherence against each senior's **own** 28-day rolling baseline.
- **`I4` — Silence / No Response (Monitor / Review Today):** Recognises when a senior answers but remains silent across timed prompts (`2.5s : 4s : 5s`) or stops responding mid-call.
- **`I5` — Body Pain & Aches (Monitor / Review Soon):** Captures pain body area (`knee`, `back`, `shoulder`, `hip`, etc.), severity, and duration—recommending non-diagnostic AAC follow-up paths (*gentle senior-friendly stretching* vs. *connect with GP / polyclinic / community nurse*).

### 2. Interactive 3D "Little Red Dot" Singapore Triage Queue (`/staff`)
- **3D Extruded Singapore Map (`SingaporeTriageMap`):** Beveled 3D meshes of Singapore's main island, Sentosa, Jurong Island, and Pulau Ubin in matte alabaster stone (`#EAE6DC`), etched topographical grid lines, `#1E4638` contour rims, and a pulsing crimson "Little Red Dot" beacon at the active AAC hub.
- **Culturally Authentic Singaporean Senior Markers (`SeniorAvatarSvg`, `SeniorMapMarker`):** Procedural SVG portraits reflecting Singapore's multi-ethnic seniors (silver buns, parted hair, spectacles, tudung, pastel/batik tops, cane detail for lower-body `I5` mobility cases) anchored via tapered pins with urgency-colored rings (`#C83E3B`, `#D97724`, `#B5892E`, `#2D6A4F`), radar pulses, and hover summary tooltips.
- **3-Stage Blur-Zoom Case Modal (`SeniorFocusCard`):** Clicking any marker or quick-pick card smoothly glides the 3D camera into that senior's HDB town (`650ms` cubic ease-out), blooms a full-viewport frosted-glass backdrop (`backdrop-filter: blur(14px)`), and opens the live triage modal wired to `POST /api/cases/:id/claim`, `PATCH /api/cases/:id`, 7-day call indicators, and expandable transcripts.
- **Standardized Toolbar & Dual Views:** Unified search bar + urgency & impact dropdowns above a half-height 3D map with quick-pick senior cards below, plus a top-right switcher between **Island View** and classic **List View**.

### 3. Multi-Tenant AAC Management, Family Portal & PDPA Controls
- **AAC Organization Isolation:** Staff belong to one or more Active Ageing Centres (`organizations`) and act inside a selected centre via the `x-kopichat-org` header. Unverified/demo AACs are hard-blocked from placing real calls or sending real alerts.
- **Read-Only Family Portal (`/family`):** Next-of-kin see plain-language daily call status and wellbeing summaries (mood shared only with recorded PDPA consent)—without exposing raw transcripts.
- **Hard AI Spend Guardrails & Media Retention:** Atomic Firestore spend transactions cap monthly AI usage without ever blocking emergency escalations; scheduled retention jobs purge expired call recordings/transcripts per Singapore PDPA policy.

---

## Database & Storage Architecture

### Security Model
[firestore.rules](firestore.rules) denies **all** direct browser/client reads and writes (`allow read, write: if false;`). Every database access goes through `services/api` or backend Cloud Run workers using the **Firebase Admin SDK**, which verifies Firebase Auth JWTs, organization membership (`memberships`), and staff vs. family RBAC.

### Firestore Collections (`(default)` Native Mode, `asia-southeast1`)

```text
organizations/{orgId}                 AAC tenant profile (name, verified flag, callMediaRetention, demo flag)
  └── audit/{eventId}                 Immutable staff/org activity audit trail

memberships/{orgId}_{uid}             Staff-to-AAC membership & role (owner | admin | member, active/disabled)
invitations/{inviteId}                Pending/accepted staff email invitations

residents/{residentId}                Enrolled senior profile:
                                        - orgId, name, preferredName, phone (+65), callTime, timeZone (Asia/Singapore)
                                        - vulnerability (livesAlone, hasCloseSupporter, needsCare, chronicConditions)
                                        - householdNotes, staff (assigned AAC staff), family & familyLookup[]
                                        - consent (PDPA mood sharing), callConsent, active, synthetic
                                        - speechBaseline (28-day rolling metrics), followUps[], contactRequests[], pushTokens[]
  └── calls/{callId}                  Individual check-in call records:
                                        - startedAt, status, trigger, durationSec, recordingPath (GCS)
                                        - summary (health, meals, topics), wellbeing (domains & tags), pain (I5)
                                        - speechFeatures, transcript[], media retention metadata

cases/{caseId}                        Prioritised triage cases (I1–I5):
                                        - orgId, residentId, rule (I1–I5), urgency (emergency | urgent | action | watch)
                                        - score, staffUrgency, staffScoreOffset, status (open | in_progress | closed)
                                        - assignment (uid, name, claimedAt), detections[] (quotes & evidence)
                                        - painArea, painDays, painGuidance (I5), outcome
  └── events/{eventId}                Case history log (claimed, status_changed, urgency_changed, closed)

outbox/{entryId}                      Idempotent alert delivery queue (SMS, email, voice alert, web push)
                                        - orgId, caseId, status, channel, recipient, attempts, delivery report

signalClaims/{claimId}                Server-only: which case owns a signal (ADR 0008, round 8):
                                        - claimId = sha256(orgId|residentId|source|callId|attemptId), caseId, change, outboxIds
                                        - ids only; written in one transaction with the case and its outbox entries

spend/{YYYY-MM}                       Atomic monthly AI spend ledger shared across telephony, analyzer, and api
service/gateway                       Shared voice-gateway circuit breaker state (prevents dialing during outages)
```

### Composite Indexes ([firestore.indexes.json](firestore.indexes.json))
- `cases`: `(orgId ASC, status ASC)`
- `outbox`: `(status ASC, orgId ASC)`
- `invitations`: `(orgId ASC, status ASC)` and `(email ASC, status ASC)`

### Cloud Storage (`RECORDINGS_BUCKET`)
- Private bucket (`kopichat-cfb13.firebasestorage.app` in dev) storing dual-channel stereo WAV call recordings (left = senior audio, right = KopiChat AI audio). Streamed only via authenticated `services/api` endpoints and automatically purged when past the AAC's PDPA retention window.

### Seeded Demo Data (`kopichat-cfb13`)
Currently seeded with 3 fictional Singapore Active Ageing Centres (15 synthetic seniors, 105 completed calls, 9 `I1`–`I5` triage cases):
1. **Toa Payoh Active Ageing Centre**
2. **Tampines Silver Care AAC**
3. **Tiong Bahru Community Care AAC**

---

## Repository Layout

```text
packages/
  core/                  Domain logic: I1–I5 impacts (incl. bodyPain.ts), triage ranking, alert planning, speech baseline, PDPA consent, budget guardrails
  store/                 Firestore (firestore.ts) and in-memory (memory.ts) store adapters + data types
  cloud/                 Cloud Tasks queue helpers and OIDC caller verification
services/
  api/                   Fastify REST API for AAC staff triage, senior CRUD, family portal, and demo seeding
  telephony/             Cloud Scheduler/Tasks dialling, Twilio +65 webhooks, live 3-way emergency bridge
  voice-gateway/         Twilio Media Streams <-> Gemini Live audio bridge, in-call I1 watcher, stereo WAV recorder
  analyzer/              Post-call Gemini Flash review (I1–I5), stereo voice timing, PDPA media retention purge
  notifier/              Outbox delivery worker (+65 SMS, SendGrid email, voice alerts, FCM web push)
apps/
  web/                   React 19 + Vite 8 + Three.js PWA:
                           - src/singaporeMap.ts (SG island polygons, HDB towns, camera math)
                           - src/components/SingaporeTriageMap.tsx (3D Three.js scene + 2D SVG fallback)
                           - src/components/SeniorAvatarSvg.tsx & SeniorMapMarker.tsx (custom SVG personas)
                           - src/components/SeniorFocusCard.tsx (frosted-glass blur-zoom case modal)
                           - src/pages/QueuePage.tsx (unified toolbar, half-height 3D map, quick cards, List View)
infra/                   Singapore Cloud Run deploy scripts (deploy-*.sh) & operator utilities
scripts/                 Zero-key local preview harness (local-preview.mjs, silence-preview.mjs)
docs/                    PDPA consent/privacy guide, AI cost control, demo AAC guide, and ADRs
```

---

## Collaborator Onboarding & Local Development

Requires **Node.js 22.12+**.

### Mode A — Instant UI Preview (Zero Keys / Zero Cloud Setup)
Best for teammates working purely on frontend, 3D map visuals, or UX:
```bash
npm ci
npm run preview:local
```
Open **`http://127.0.0.1:5190`** — launches an in-memory API + built web app with all 3 Singapore demo AACs.

### Mode B — Live Local Dev Against Shared Firebase/Firestore (`kopichat-cfb13`)
1. **Get IAM access:** Ask the project owner to add your Google account to GCP project **`kopichat-cfb13`** (IAM), then authenticate locally:
   ```bash
   gcloud auth application-default login
   gcloud config set project kopichat-cfb13
   gcloud auth application-default set-quota-project kopichat-cfb13
   ```
2. **Configure local gitignored env files** (ask a teammate privately for the team values; **never commit `.env` or `.env.local`**):
   - Copy [.env.example](.env.example) → `.env` (set `GOOGLE_CLOUD_PROJECT=kopichat-cfb13`, `RECORDINGS_BUCKET=kopichat-cfb13.firebasestorage.app`, `WEB_ORIGINS=http://localhost:5173,http://127.0.0.1:5173`, plus Twilio/SendGrid secrets when testing calls/alerts).
   - Create `apps/web/.env.local` with `VITE_API_BASE=http://localhost:8080` and the `kopichat-cfb13` `VITE_FIREBASE_*` web config.
3. **Run API + Web Dev Server:**
   ```bash
   # Terminal 1 — Build packages & run live API on :8080
   npm run build
   node --env-file=.env services/api/dist/server.js

   # Terminal 2 — Run Vite web app on :5173 (hot reload)
   npm run dev -w @kopichat/web
   ```
   Open **`http://localhost:5173/staff`** and sign in with a verified staff account (e.g., seeded `staff@kopichat.sg` or your own account invited via the **Team** tab).

### Running Tests & Checks Before Every Commit
```bash
npm run check                  # Full TypeScript check + all Vitest suites
npm run build -w @kopichat/web # Verify production Vite + Three.js bundle
```

---

## What To Do Next (Actionable Checklist for Collaborators & Agy)

0. **Outstanding requirements before any live deployment (Phase 2):** these were not verifiable locally and must be closed, with owner approval, before steps 3 and 4.
   - **Firestore transaction verification.** The Firestore implementations of `applyKeyedSignal` (silence-signal ownership) and the after-stream decision transaction were verified on the Firestore emulator in Phase 3B ([handoff](docs/handoff/2026-12-22-phase3b-firestore-emulator.md); run with `PATH=/usr/lib/jvm/java-25-openjdk-amd64/bin:$PATH npm run test:emulator:store`, Java 25 is required by `firebase-tools` 16): concurrent writers of one claim, a case closed under the transaction, an existing outbox id, candidate ordering and the after-stream decision against competing writes all hold. **Still open:** the equality-only candidate queries are not verified against a production index (the emulator does not enforce composite indexes), and contention behaviour on real Firestore is not known. Original requirement, for the part that remains: concurrent writers of the same claim, a case closed under the transaction, an existing outbox id, and that the equality-only candidate queries are served without a missing-index error (ADR 0008 assumes index merging; a composite index is an optional optimisation).
   - **Twilio WebSocket upgrade signature verification.** The code is implemented and tested against mocks only (`STREAM_SIGNATURE_MODE`, `PUBLIC_STREAM_URL`, `TWILIO_AUTH_TOKEN`, `TWILIO_AUTH_TOKEN_NEXT`, `STREAM_SIGNATURE_FORMS`; default `off`, and on Cloud Run only `enforce` starts). It is **not deployed and not observed against Twilio**: Twilio does not document which URL form it signs for `wss`, so the form is found by fail-closed discovery against an owner-approved set in an isolated project (no deployed `report` mode). **Phase 3F (local, nothing run against any service):** the deploy scripts are now ready to start a signing gateway. `infra/deploy-voice-gateway.sh` requires `STREAM_SIGNATURE_MODE=enforce`, `STREAM_SIGNATURE_FORMS` (`+` separated) and `TWILIO_AUTH_TOKEN_SECRET_VERSION` (a pinned version, never `latest`; optional `TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION`), takes the stream URL from one shared definition (`infra/streamDeploy.mjs`) that `deploy-telephony.sh` also uses, and runs Gate A before any change; `deploy-telephony.sh` pins the same token version and has `CALL_QUEUE_MAX_ATTEMPTS` / `CALL_QUEUE_MAX_RETRY_DURATION` knobs. Read-only helpers exist for Gate B (`infra/gate-b-readback.sh`; with `GATE_B_DRILL=1` the Gate C and dispatch scripts also read the queue back) and the owner-run A4 account check (`infra/check-twilio-account.mjs`; exit 0 pass, 1 negative, 2 not run); **neither has been run**, and the Gate C1 offline helper is not built. `FORCE_LIVE_DROP` is now refused by Gate A. The `test-phases` dials go through a `TEST_DESTINATION_ALLOWLIST` guard. Details: [Phase 3F handoff](docs/handoff/2026-12-23-phase3f-deploy-readiness.md), plan [section 3.7](docs/verification/twilio-ws-signature-plan.md) (draft [ADR 0009](docs/adr/0009-twilio-media-stream-signature-verification.md)). **The scripts' behaviour on real gcloud and Cloud Run is unverified** (they were run only against stubs, and whether Cloud Run keeps traffic off a revision that fails to start has not been verified). **Do not run any `infra/` script without owner approval.** After the independent review (round 1) the call path is gated in order: `infra/deploy-voice-gateway.sh` confirms the Cloud Scheduler dispatch job and the `outbound-calls` queue paused before it deploys, makes a failed health check fatal, reads the new gateway revision back (Gate B, gateway side) and only then points telephony at it, followed by Gate B over both services. The deploy scripts never enable anything: `deploy-telephony.sh` pauses an existing job and the queue and does not create a missing job; `infra/enable-dispatch.sh` is the one separate step that resumes or creates the job, after an owner-confirmed Gate C (`GATE_C_CONFIRMED=<PROJECT_ID>:<gateway revision>:<telephony revision>`, composed by the operator after observing `accepted:<label>`, checked against the revisions serving now, and re-checked after the job is enabled, which pauses it again if a revision moved) and only while the queue has been deliberately resumed, after Gate C. The `outbound-calls` queue stays paused through the Gate C confirmation call, which `infra/run-gate-c-call.sh` runs by task name (`gcloud tasks run`, an owner-approved operational step) without resuming the queue. `infra/deploy-code.sh` no longer accepts `voice-gateway` (it would skip Gate A). The `--set-env-vars` and `--set-secrets` strings are rendered and validated as a whole in Node before any change.
   - **Verification plans:** the [Firestore emulator plan](docs/verification/firestore-emulator-plan.md) was run in Phase 3B (results in its section 9; its index-verification step I1 against a non-production project was not run); the [provider verification plan](docs/verification/provider-verification-plan.md) is proposed, not yet run. Every step that touches a real service needs separate owner approval.

   - **Web deploy workflow configuration.** `.github/workflows/deploy-web.yml` fails at its *Check configuration* step on every push to `main` (runs 50917449155 and 50917531687, 2026-12-21) because the repository or `production` environment variables `FIREBASE_PROJECT_ID`, `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_API_BASE`, `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_DEPLOY_SERVICE_ACCOUNT` are not set. Nothing was built or deployed. Setting them enables production deploys of Hosting and Firestore rules and indexes, so it needs owner approval.
1. **Twilio (`+65` Voice & SMS):**
   - Enable Singapore (`+65`) Voice & Messaging Geo Permissions in Twilio Console.
   - Provision `TWILIO_VOICE_FROM` and `TWILIO_SMS_FROM` (E.164 `+65...`) and create a Standard API Key (`SK...`).
   - Add `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, and the `+65` numbers to local `.env` and to **GCP Secret Manager** (`twilio-account-sid`, `twilio-auth-token`, `twilio-api-key-sid`, `twilio-api-key-secret`).
2. **SendGrid Email Alerts *(optional)*:**
   - Verify a sender email (`EMAIL_FROM`), create a `Mail Send` API key, and store it in local `.env` and GCP Secret Manager as `sendgrid-api-key`.
3. **Deploy Cloud Run Services & Firebase Hosting (`kopichat-cfb13`):**
   ```bash
   export PROJECT_ID=kopichat-cfb13
   export RECORDINGS_BUCKET=kopichat-cfb13.firebasestorage.app
   export TWILIO_VOICE_FROM=+65XXXXXXXX
   export TWILIO_SMS_FROM=+65XXXXXXXX
   export EMAIL_FROM=alerts@yourdomain.sg   # optional, only if sendgrid-api-key exists
   # Required by both Twilio-facing scripts (ADR 0009): a pinned version of the twilio-auth-token secret, never latest.
   export TWILIO_AUTH_TOKEN_SECRET_VERSION=<N>
   # Required by the gateway script, no default: only enforce is accepted, forms joined by + (not a comma).
   export STREAM_SIGNATURE_MODE=enforce
   export STREAM_SIGNATURE_FORMS=<owner-approved labels, e.g. wss+wss_slash>
   # The scripts refuse to change anything until Gate A passes (docs/verification/twilio-ws-signature-plan.md 3.7).
   # Do not run this block as a whole for the first signed deploy: it needs the owner's approval step by step.

   ./infra/deploy-telephony.sh
   ./infra/deploy-voice-gateway.sh
   ./infra/deploy-notifier.sh
   ./infra/deploy-analyzer.sh
   ./infra/deploy-api.sh

   npm run build -w @kopichat/web
   firebase deploy --project kopichat-cfb13 --only hosting,firestore
   ```
   *(Update `hosting[0].site` in [firebase.json](firebase.json) to match your Firebase Hosting site ID before deploying hosting.)*
4. **Verify a Real AAC & Place a Live Test Call:**
   - Create a non-demo AAC organization in KopiChat and mark it verified: `node infra/verify-organization.mjs kopichat-cfb13 <org-id>`.
   - Enroll a test senior with a consented `+65` phone number and click **Call now** to validate the live Twilio ↔ Gemini Live audio bridge, post-call `I1`–`I5` analysis, and alert outbox end-to-end.
5. **Hackathon Stretch Goals:**
   - Multilingual & dialect support (Mandarin, Malay, Tamil, Hokkien, Cantonese).
   - WhatsApp voice calling integration alongside PSTN landlines.
   - Real HDB postal-code geocoding on the 3D Singapore Triage Map.

---

## License

[Apache License 2.0](LICENSE)
