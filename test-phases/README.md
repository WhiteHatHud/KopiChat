# KopiChat Local Testing — Phase by Phase

This folder walks through testing KopiChat's calling pipeline locally, one layer at a time, before deploying to Google Cloud.

## Phases

| Phase | Goal | Script | Needs GCP Billing? | Needs Tunnel? |
| --- | --- | --- | --- | --- |
| **Phase 1** | Dial a real phone number via Twilio and play KopiChat's Singapore English check-in greeting | `phase1-ring-test.mjs` | No | No |
| **Phase 2** | Serve KopiChat's real `/twiml` greeting via `Url` (Twilio Trial-compatible) & receive signed `/twilio/status` callbacks | `phase2-webhook-test.mjs` | No | Yes (`cloudflared`) |
| **Phase 3** | Live two-way AI voice conversation (Twilio Media Streams ↔ local `voice-gateway` ↔ Gemini Live) | `phase3-voice-test.mjs` | No (`GEMINI_API_KEY`) | Yes (`cloudflared`) |
| **Phase 4** | End-to-end trigger from Staff Dashboard + post-call `I1`–`I5` analysis | *(next)* | Firestore / Vertex AI | Yes |

---

## Prerequisites (One-Time Setup)

1. **Node.js >= 22.12** (`node -v`)
2. **Install & build the workspace:**
   ```zsh
   npm ci
   npm run build
   ```

---

## Phase 1 — Outbound Ring & Greeting Test

Verifies that KopiChat's real `TwilioVoiceClient` and `renderCheckInTwiml` (`services/telephony/src/twilio.ts`) can authenticate with Twilio, dial your phone, and speak KopiChat's check-in test greeting.

### 1. Prepare Twilio Console
- Copy your **Account SID** (`AC...`) from the Twilio Console homepage.
- Create a **Standard API Key** under **Account → API keys & tokens → Create API key** and copy its **SID** (`SK...`) and **Secret**.
- Copy your **Twilio Voice Phone Number** (E.164 format, e.g. `+1...` or `+65...`).
- Under **Voice → Settings → Geo Permissions**, enable **Singapore (`+65`)** (or whichever country you are calling).
- *(Twilio Trial accounts only)* Add your destination phone number under **Phone Numbers → Manage → Verified Caller IDs**.

### 2. Configure Phase 1 env file (gitignored)
```zsh
cp test-phases/phase1.env.example test-phases/.env.local
```
Open `test-phases/.env.local` and fill in your Twilio values, `TEST_CALL_TO` and `TEST_DESTINATION_ALLOWLIST` (see below).

#### Destination allowlist (all three phases)
Every dial in phases 1, 2 and 3 goes through a destination guard (`test-phases/lib/dial.mjs`, `destinationGuard.mjs`). The call is **refused before any request is sent** unless `TEST_CALL_TO` is listed in `TEST_DESTINATION_ALLOWLIST`: a comma-separated list of E.164 numbers in the same gitignored env file, for example `TEST_DESTINATION_ALLOWLIST=+65XXXXXXXX,+65YYYYYYYY` (non-dialable placeholders: the guard refuses them until you replace them with your own registered test phones). A missing, empty or malformed list refuses too: there is no default.

This list is **self-attested**. It catches a typo, a stale or copied number; it does not read the registered destinations in Firestore and does not prove consent. Registration and consent still need your own verification (provider verification plan G3, G4; ADR 0005). The guard is tested with mocked providers in `services/telephony/test/testPhasesDestination.test.ts` and `testPhasesWiring.test.ts`; those tests never run a phase script.

### 3. Dry run (validates config & prints TwiML without dialing)
```zsh
node test-phases/phase1-ring-test.mjs --dry-run
```

### 4. Place the real test call
```zsh
node test-phases/phase1-ring-test.mjs
```
Your phone should ring, and when you answer you should hear KopiChat's Singapore English test check-in greeting.

*(Note: Twilio Trial accounts block inline `Twiml` and require `Url`; use `--demo-url` in Phase 1 to verify ringing, then use Phase 2 below to hear KopiChat's actual greeting via `Url`.)*

---

## Phase 2 — Local TwiML & Webhook Server (Trial-Compatible)

Serves KopiChat's real `renderCheckInTwiml()` at `POST /twiml`, verifies `X-Twilio-Signature` with KopiChat's real `verifyTwilioWebhook()`, and provides a localhost-only test console at `http://127.0.0.1:8787`.

### 1. *(Optional)* Enable Twilio signature verification
Add your Twilio **Auth Token** (Twilio Console homepage) to `test-phases/.env.local`:
```env
TWILIO_AUTH_TOKEN=your_twilio_auth_token
```

### 2. Start the Phase 2 localhost server
```zsh
node test-phases/phase2-webhook-test.mjs
```
Open **`http://127.0.0.1:8787`** in your browser.

### 3. Open a Cloudflare Quick Tunnel (in a second terminal)
```zsh
cloudflared tunnel --url http://127.0.0.1:8787
```
Copy the printed `https://<random>.trycloudflare.com` URL.

### 4. Place a Phase 2 test call
Either paste the tunnel URL into **`http://127.0.0.1:8787`** and click **Place Phase 2 Test Call**, or run:
```zsh
node test-phases/phase2-webhook-test.mjs --dial https://<random>.trycloudflare.com
```
*(If your Twilio Trial account blocks `StatusCallback` too, uncheck "Request StatusCallback events" in the UI or add `--url-only`.)*

When your phone rings and you answer, Twilio fetches `POST /twiml` from your Mac and speaks KopiChat's real Singapore English check-in greeting!

---

## Phase 3 — Live Two-Way AI Voice Conversation

Runs KopiChat's real `createGatewayServer` + `VoiceCallSession` (`services/voice-gateway`) locally on port `8787`, bridging Twilio Media Streams (`wss://.../twilio/stream`) directly to the Gemini Live API.

- **Twilio Trial-compatible:** Dials via `Url` → `POST /twiml` → `<Connect><Stream>`.
- **No GCP billing required:** Uses a free `GEMINI_API_KEY` from Google AI Studio (also supports `GEMINI_AUTH_MODE=vertex` if you later switch to Vertex AI).
- **Local persistence:** Saves dual-channel stereo `.wav` recordings and `.transcript.json` files to `test-phases/recordings/` (gitignored).

### 1. Add your Gemini API key to `test-phases/.env.local`
Get a free key at **https://aistudio.google.com/apikey**, then add:
```env
GEMINI_API_KEY=AIza...
```

### 2. Start the Phase 3 server
```zsh
node test-phases/phase3-voice-test.mjs
```
Keep your Cloudflare Quick Tunnel running (`cloudflared tunnel --url http://127.0.0.1:8787`).

### 3. Test in the Phase 3 Console (`http://127.0.0.1:8787`)
1. Click **Test Gemini Live Connection** to confirm your API key & model handshake succeed before dialing.
2. Paste your `https://<random>.trycloudflare.com` tunnel URL and click **Place Phase 3 AI Call**.
3. Answer your phone, chat with KopiChat (test barge-in, saying goodbye to trigger `end_call`, silence prompts, or a test phrase like *"I have chest pain"* to see `report_emergency` logged safely locally).
4. Replay the stereo `.wav` and view the `.transcript.json` right in the console (stored in `test-phases/recordings/`).
