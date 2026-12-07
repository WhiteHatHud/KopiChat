## Inspiration
By 2030, one in four Singaporeans will be aged 65 and above, and a growing number of seniors live alone in HDB flats across the island. While Singapore has strong community touchpoints—from **Active Ageing Centres (AACs)** and **Silver Generation Ambassadors** to community nursing posts—care teams and busy working children simply cannot call every vulnerable senior every single day.

At the same time, digital check-in apps routinely leave behind the seniors who need them most. Many elderly residents in their late 70s and 80s struggle with smartphones, app updates, Singpass logins, or small touchscreens—or simply rely on a basic landline or feature phone beside their armchair. Yet everyone knows how to pick up a phone call and chat over a cup of _kopi_. We built **KopiChat** to turn an ordinary voice call into a warm, zero-friction daily safety net that detects early warning signs before they become emergencies.

## What it does
**KopiChat** phones each enrolled senior once a day for a friendly, unhurried conversation—requiring **nothing more than a regular telephone** (no smartphone, no app, no Wi-Fi, no passwords).

During and after every call, KopiChat listens to both **what** the senior says and **how** they say it, turning daily chats into a prioritised triage queue for AAC care staff and community nurses while keeping next-of-kin reassured:

* **5 Impacts (I1 to I5):**
  * **I1 — Acute Symptoms (Immediate Action):** Detects emergencies happening in real time (e.g., chest pain, breathlessness, or _"I fell in the toilet and can't get up"_—even when downplayed with _"aiyah, nothing serious lah"_). Triggers an immediate alert, advises calling **995**, and initiates a live three-way bridge to connect family or care staff directly into the call (`Press 1 to connect`).
  * **I2 — Nutrition & Meal Tracking (Monitor / Review Today):** Tracks consecutive days of skipped meals inside natural small talk (_"Have you eaten lunch yet?"_).
  * **I3 — Personalised Speech & Cognitive Baseline (Monitor / Review Soon):** Measures response latency, self-repairs, lexical diversity (MATTR), and topic coherence against the senior's **own** 28-day rolling baseline—never a generic population average—to flag subtle cognitive or fatigue shifts early.
  * **I4 — Silence as a Signal (Monitor / Review Today):** Recognises when a senior picks up the phone but stays silent through prompts, or repeatedly trails off mid-call.
  * **I5 — Tracks body pain and aches:** Recognises when seniors complain of pain and soreness and suggest for exercises or connect to a doctor.
  
* **Privacy-First Family & Staff Dashboards:** Care staff see full triage queues, transcripts, and stereo recordings for clinical follow-up. Next-of-kin receive a clean, read-only dashboard with plain-language daily summaries and call status—preserving the senior's dignity and independence so they can talk openly without feeling surveilled.

## How we built it
We engineered KopiChat around a low-latency, resilient voice pipeline built specifically for real-world telephony rather than clean browser microphones:

* **Real-Time Telephony & Audio Bridging:** Using **Twilio Media Streams** (`+65` voice and SMS) bridged to the **Gemini Live API** (`gemini-3.8-live`) on **Google Cloud Run**, we convert \( \mu\text{-law}\ 8\text{ kHz} \) telephony audio to \( \text{PCM}\ 16\text{ kHz} \) inbound and \( \text{PCM}\ 24\text{ kHz} \) back to \( \mu\text{-law}\ 8\text{ kHz} \) outbound in \( 40\text{ ms} \) chunks—complete with natural barge-in handling so seniors can interrupt naturally.
* **Dual-Channel Stereo Recording:** Inbound caller audio (left channel) and AI voice (right channel) are recorded separately as stereo WAV files in **Cloud Storage**, enabling accurate voice-activity detection (VAD) for response latency without transcript lag.
* **Event-Driven Orchestration & Post-Call Analysis:** **Cloud Scheduler** and idempotent **Cloud Tasks** ensure every senior is called reliably once per schedule. Post-call workers powered by **Gemini 3.8 Flash** evaluate **I1–I5** impacts via structured outputs, compute baseline deltas, and rank cases in **Firestore** for an outbox notifier (**SMS, Email, Voice Alerts, and Web Push**).
* **Hard Cost & Safety Guardrails:** Atomic Firestore transactions enforce monthly AI budget ceilings before placing routine calls (while never blocking emergency escalations), and strict RBAC rules isolate care organisation data under Singapore's PDPA principles.

## Challenges we ran into
* **Handling Singlish, Hedging, and Code-Switching:** Singaporean seniors frequently downplay acute pain (_"chest a bit tight only, later see how"_) or mix Singlish particles and local terms into English sentences. We had to tune both the real-time in-call tool (`report_emergency`) and post-call structured prompts to distinguish genuine hedged emergencies from past medical anecdotes.
* **Telephony Audio vs. Clean Speech:** Standard \( \mu\text{-law}\ 8\text{ kHz} \) phone lines compress audio and introduce line noise, which can distort speech-rate and hesitation metrics. Splitting the stream into stereo channels and filtering out calls with background noise or temporary illnesses (like a mild flu) prevented false cognitive flags.
* **Seamless WebSocket Reconnection:** Mobile and landline connections occasionally stutter. Implementing Gemini Live session resumption handles allowed the backend to recover dropped WebSockets silently without forcing the senior to repeat themselves.

## Accomplishments that we're proud of
* **True Zero-Tech Accessibility:** Seniors do not need to learn a single button or install an app—answering a familiar phone ring is the entire user interface.
* **In-Call Three-Way Emergency Bridging:** Moving beyond passive notifications so a family member or AAC staff member can press `1` and immediately join the live call while the senior is still on the line.
* **Sub-10ms Latency Measurement Accuracy:** Validated end-to-end across synthetic longitudinal cohorts (15 calls per subject), accurately detecting scripted speech and hesitation changes with zero false positives on stable baselines.

## What we learned
* **Silence and Hesitation Carry Clinical Weight:** In elderly care, _how_ someone pauses before answering a simple question—or picking up without speaking—is often more informative than the words themselves.
* **Dignity Drives Adoption:** Seniors are far more candid about loneliness, dizziness, or skipping dinner when they know their children receive a gentle summary rather than a word-for-word transcript.

## What's next for KopiChat
* **Multilingual & Dialect Support:** Expanding beyond English and Singlish to **Mandarin, Malay, Tamil, Hokkien, and Cantonese** so KopiChat can serve every pioneer-generation household in Singapore.
* **Real-World AAC Pilot:** Partnering with local Active Ageing Centres in Singapore to calibrate **I3** speech baselines on consented real-world calls and expand medication-adherence and heat-stress check-in rules.
* **WhatsApp Voice Calling Integration:** Adding WhatsApp voice call support alongside PSTN landlines for seniors whose families already stay in touch via WhatsApp.

## Repository Layout

```text
packages/core            Domain logic: I1–I5 impacts, triage ranking, alert planning, speech baseline, PDPA consent, budget guardrails
packages/store           Firestore and in-memory data adapters
packages/cloud           Cloud Tasks queue helpers and OIDC verification
services/telephony       Cloud Scheduler/Tasks dialling, Twilio +65 webhooks, live 3-way emergency bridge
services/voice-gateway   Twilio Media Streams <-> Gemini Live audio bridge, in-call I1 watcher, stereo WAV recording
services/analyzer        Post-call Gemini Flash review (I1–I5), stereo voice timing, PDPA media retention purge
services/notifier        Outbox delivery worker (SMS +65, email, voice alerts, web push)
services/api             REST API for AAC staff triage and read-only next-of-kin dashboard
apps/web                 React + Vite PWA (AAC staff queue, senior management, family dashboard, public PDPA privacy page)
infra                    Singapore Cloud Run (asia-southeast1) deploy scripts and operator utilities
scripts                  Local interactive preview harness (no cloud keys required)
docs                     PDPA privacy & consent guide, AI spend control, AAC demo guide, and ADRs
```

## Local Development & Interactive Preview

Requires **Node.js 22.12+**.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

### Try the full web app locally (no API keys required)
Start the self-contained Singapore AAC preview with three fictional Active Ageing Centres (**Toa Payoh Active Ageing Centre**, **Tampines Silver Care AAC**, and **Tiong Bahru Community Care AAC**), seniors, `I1`–`I5` triage cases, and a read-only next-of-kin dashboard:

```bash
npm run preview:local
```

Open **`http://127.0.0.1:5190`** in your browser. See [docs/DEMO_COMPANIES.md](docs/DEMO_COMPANIES.md) for walkthrough steps.

## Deployment (Google Cloud Singapore)

Prerequisites: a Google Cloud project with billing enabled, Firestore (Native mode), a private Cloud Storage bucket for stereo recordings, a Twilio account (`+65` voice/SMS), and Secret Manager secrets (`twilio-account-sid`, `twilio-auth-token`, `twilio-api-key-sid`, `twilio-api-key-secret`, plus optional `sendgrid-api-key`).

Copy [.env.example](.env.example) for environment variable reference (keep real Firebase web keys in gitignored `apps/web/.env.local`):

```bash
export PROJECT_ID=your-gcp-project-id
export RECORDINGS_BUCKET=your-recordings-bucket
export TWILIO_VOICE_FROM=+65XXXXXXXX
export TWILIO_SMS_FROM=+65XXXXXXXX

./infra/deploy-telephony.sh
./infra/deploy-voice-gateway.sh
./infra/deploy-notifier.sh
./infra/deploy-analyzer.sh
./infra/deploy-api.sh

npm run build -w @kopichat/web
firebase deploy --project "$PROJECT_ID" --only hosting,firestore
```

Services deploy to **`asia-southeast1` (Singapore)** by default, while `kopichat-voice-gateway` deploys to `us-central1` alongside the Gemini Live API for minimum audio latency. See [docs/CONSENT_AND_PRIVACY.md](docs/CONSENT_AND_PRIVACY.md) and [docs/COST_CONTROL.md](docs/COST_CONTROL.md) for PDPA and AI budget configuration details.

## License

[Apache License 2.0](LICENSE)