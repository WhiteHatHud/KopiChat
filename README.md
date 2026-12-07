# KopiChat

## Inspiration
By 2030, one in four Singaporeans will be aged 65 and above, and a growing number of seniors live alone in HDB flats across the island. While Singapore has strong community touchpoints—from **Active Ageing Centres (AACs)** and **Silver Generation Ambassadors** to community nursing posts—care teams and busy working children simply cannot call every vulnerable senior every single day.

At the same time, digital check-in apps routinely leave behind the seniors who need them most. Many elderly residents in their late 70s and 80s struggle with smartphones, app updates, Singpass logins, or small touchscreens—or simply rely on a basic landline or feature phone beside their armchair. Yet everyone knows how to pick up a phone call and chat over a cup of _kopi_. We built **KopiChat** to turn an ordinary voice call into a warm, zero-friction daily safety net that detects early warning signs before they become emergencies.

## What it does
**KopiChat** phones each enrolled senior once a day for a friendly, unhurried conversation—requiring **nothing more than a regular telephone** (no smartphone, no app, no Wi-Fi, no passwords).

During and after every call, KopiChat listens to both **what** the senior says and **how** they say it, turning daily chats into a prioritised triage queue for AAC care staff and community nurses while keeping next-of-kin reassured:

* **Four-Rule Clinical & Behavioral Triage (R1–R4):**
  * **R1 — Acute Symptoms (Immediate Action):** Detects emergencies happening in real time (e.g., chest pain, breathlessness, or _"I fell in the toilet and can't get up"_—even when downplayed with _"aiyah, nothing serious lah"_). Triggers an immediate alert, advises calling **995**, and initiates a live three-way bridge to connect family or care staff directly into the call (`Press 1 to connect`).
  * **R2 — Nutrition & Meal Tracking (Monitor / Review Today):** Tracks consecutive days of skipped meals inside natural small talk (_"Have you eaten lunch yet?"_).
  * **R3 — Personalised Speech & Cognitive Baseline (Monitor / Review Soon):** Measures response latency, self-repairs, lexical diversity (MATTR), and topic coherence against the senior's **own** 28-day rolling baseline—never a generic population average—to flag subtle cognitive or fatigue shifts early.
  * **R4 — Silence as a Signal (Monitor / Review Today):** Recognises when a senior picks up the phone but stays silent through prompts, or repeatedly trails off mid-call.
* **I5 — Body Pain and Aches:** Recognises when seniors complain of pain and soreness, and suggests exercises or connection to a doctor.
* **Privacy-First Family & Staff Dashboards:** Care staff see full triage queues, transcripts, and stereo recordings for clinical follow-up. Next-of-kin receive a clean, read-only dashboard with plain-language daily summaries and call status—preserving the senior's dignity and independence so they can talk openly without feeling surveilled.

## How we built it
We engineered KopiChat around a low-latency, resilient voice pipeline built specifically for real-world telephony rather than clean browser microphones:

* **Real-Time Telephony & Audio Bridging:** Using **Twilio Media Streams** (`+65` voice and SMS) bridged to the **Gemini Live API** (`gemini-3.8-live`) on **Google Cloud Run**, we convert \( \mu\text{-law}\ 8\text{ kHz} \) telephony audio to \( \text{PCM}\ 16\text{ kHz} \) inbound and \( \text{PCM}\ 24\text{ kHz} \) back to \( \mu\text{-law}\ 8\text{ kHz} \) outbound in \( 40\text{ ms} \) chunks—complete with natural barge-in handling so seniors can interrupt naturally.
* **Dual-Channel Stereo Recording:** Inbound caller audio (left channel) and AI voice (right channel) are recorded separately as stereo WAV files in **Cloud Storage**, enabling accurate voice-activity detection (VAD) for response latency without transcript lag.
* **Event-Driven Orchestration & Post-Call Analysis:** **Cloud Scheduler** and idempotent **Cloud Tasks** ensure every senior is called reliably once per schedule. Post-call workers powered by **Gemini 3.8 Flash** evaluate R1–R4 rules via structured outputs, compute baseline deltas, and rank cases in **Firestore** for an outbox notifier (**SMS, Email, Voice Alerts, and Web Push**).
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
* **Real-World AAC Pilot:** Partnering with local Active Ageing Centres in Singapore to calibrate R3 speech baselines on consented real-world calls and add medication-adherence and heat-stress check-in rules.
* **WhatsApp Voice Calling Integration:** Adding WhatsApp voice call support alongside PSTN landlines for seniors whose families already stay in touch via WhatsApp.
