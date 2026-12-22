# Plan: Twilio Media Streams WebSocket signature verification (Phase 3D)

- Status: proposed. **Documents only.** No code was changed, no provider, project, tunnel or deploy script was touched, and nothing here has been run against Twilio.
- Date: 2026-12-22
- Base: `d0a5297` (`origin/faheem`)
- Closes (when implemented): Phase E of the [provider verification plan](provider-verification-plan.md#5-phase-e-websocket-authentication-twilio-media-streams-to-the-voice-gateway), README "What To Do Next" step 0, ADR 0006 section 3 ("assessed, not implemented"), and the destination-allowlist gap in that plan's section 0, item 1
- Decision record: [ADR 0009 (draft)](../adr/0009-twilio-media-stream-signature-verification.md)
- Rules this plan follows: `AGENTS.md` sections 2 to 6, 8 and 10, and its "Safety and integration constraints". Section 6 applies: this is auth plus a telephony webhook path, so the implementation needs independent review.

Citation convention: repo claims are `file:line` at base `d0a5297`, **verified** by reading. Provider claims carry a URL and are **verified** (the page says it, read 2026-12-22), **assumed** (the docs are silent or ambiguous) or **to observe** (only a real call can settle it). Every step that touches a real service is marked **REQUIRES SEPARATE OWNER APPROVAL**.

## 0. Summary

1. Twilio's docs say a Media Streams handshake carries `X-Twilio-Signature` and the application must validate it. They do **not** say which URL string is signed (scheme, port, trailing slash). That is the one fact only a real call can give us.
2. The signature can only cover the URL: `<Stream url>` takes no query string, and the per-call values arrive later in the `start` message. So the signature is **the same for every call** until the auth token changes. It is a gate on who may open a socket, not a per-call credential. The stream token, attempt id and call id checks stay and remain the per-call binding.
3. Three modes: `off` (code default, local only), `report` (log which URL form matched, never block), `enforce` (reject the upgrade before any session, Firestore read, Gemini session or media handling).
4. Enforcement uses one configured public URL, never the `Host` header, and requires the operator to name the form that was observed (`STREAM_SIGNATURE_FORMS`), so it cannot be switched on without the evidence.
5. A wrong `enforce` setting looks like a gateway outage to the product: every attempt is rejected, three attempts are used per call, the senior hears an apology, and the daily retry rings again. The voice breaker does **not** trip. No emergency is detected during that time because detection needs a stream. Emergencies already on the call still reach the conference. Section 4 analyses this.
6. The destination gap is four dial sites in `test-phases/*` that bypass ADR 0005. Section 8 proposes a minimal guard.

## 1. Documentation findings

Fetched 2026-12-22 from official pages. Twilio pages are served with a modified date in October to December 2026.

| # | Question | Finding | Source | Status |
| --- | --- | --- | --- | --- |
| R1 | Does Twilio send `X-Twilio-Signature` on the Media Streams upgrade? | The Media Streams overview lists "Can validate the `X-Twilio-Signature` header on requests from Twilio" as a prerequisite, and says "You must also configure your application to validate the `X-Twilio-Signature` header. This is how your application verifies that a Media Stream is coming from an authentic Twilio source." | <https://www.twilio.com/docs/voice/media-streams> | **Verified (documented).** Not yet observed on a real call. |
| R2 | Which URL is signed? | **Not stated.** The only hint is on the security page: "For voice WSS handshake requests: If you are having trouble verifying a WebSocket handshake request (for example, for Programmable Voice Media Streams), try appending a trailing `/` character to the URL that you pass to the signature validation method." Scheme (`wss` or `https`), port and slash are not defined. | <https://www.twilio.com/docs/usage/security> | **Assumed / to observe.** |
| R3 | What does the URL look like? | `<Stream url>` accepts a relative or absolute URL, `wss` is the only supported protocol, and "the `url` does not support query string parameters". Error 31920 repeats that a query string "can cause your application to reject the request". | <https://www.twilio.com/docs/voice/twiml/stream>, <https://www.twilio.com/docs/api/errors/31920> | **Verified.** |
| R4 | How are parameters included? | Custom `<Parameter>` values arrive in the `start` message (`start.customParameters`), not in the handshake. So the handshake has no form body and no query. The general algorithm (URL plus sorted POST params) therefore reduces to the URL alone with empty params. | <https://www.twilio.com/docs/voice/media-streams/websocket-messages>, security page | Parameters in `start`: **verified.** "Signed string = URL only": **assumed.** |
| R5 | Port handling | For voice callbacks over HTTPS Twilio drops the port before signing; for SMS callbacks it keeps it. Nothing is said for `wss`. | security page | **Assumed** for `wss`. |
| R6 | How does the `twilio` Node helper apply? | `validateRequest(authToken, header, url, params)` is constant-time (`timingSafeEqual` after a length check). It tries the URL as given with the port removed and with a port added, then `new URL()`-normalised and legacy-querystring forms. Its `addPort` adds `:443` **only** when the scheme is `https://`, and `:80` for anything else, so for a `wss://` URL it tries `wss://host/path` and `wss://host:80/path`. It never swaps `wss` for `https` and never adds or removes a trailing slash. | <https://github.com/twilio/twilio-node/blob/main/src/webhooks/webhooks.ts> (`main`, read 2026-12-22; the repo has no `twilio` dependency, so the installed version is not applicable); Context7 `/twilio/twilio-node` | **Verified** for `main`. The helper alone does not cover the forms we need. |
| R7 | Signature algorithm | The security page says HMAC-SHA1 keyed with the Auth Token. The helper also knows an `X-Twilio-Webhooks-Signature-Settings` header (`key=…,algorithm=HMAC_SHA256`) for SharedKey-signed webhooks. | security page; twilio-node source above | SHA-1 + Auth Token: **verified (documented).** Whether a Media Streams handshake can carry the settings header: **assumed no**; handled as "unknown, mismatch". |
| R8 | Known-answer vector | The security page gives a worked example: URL `https://example.com/myapp.php?foo=1&bar=2`, POST params `Digits=1234, To=+18005551212, From=+14158675310, Caller=+14158675310, CallSid=CA1234567890ABCDE`, token `12345`, signature `L/OH5YylLD5NRKLltdqwSvS0BnU=`. A local HMAC-SHA1 over that string (plain Node `crypto`, no repo code, no network) gave the same value. | security page | **Verified.** Used as an independent test vector (section 6). |
| R9 | Token rotation | "Make sure you are using your primary AuthToken as the key. If you have recently created a secondary AuthToken, you still need to use your previous AuthToken until the secondary one has been promoted." | security page | **Verified.** So the gateway needs the primary and, during a rotation, both. |
| R10 | Source IPs | Firewall guidance: allow TCP 443 "from Twilio to your WebSocket servers from any public IP address". | Media Streams overview | **Verified.** An IP allowlist is not the documented control. |
| R11 | What Twilio does after a non-101 handshake | Error 31920 says Twilio returns it when the endpoint answers the connection request with "an HTTP status other than 101". The page does not say whether the call then continues to the TwiML after `<Connect>`. ADR 0008 and this plan assume it does (the `<Redirect>`, then `/twilio/after-stream`). `<Stream statusCallback>` would report `stream-error` with `StreamError` text. | 31920 page; stream page | 31920 **verified.** Continuation to the next TwiML: **assumed, to observe** (section 7, E5 part c, called C2). |
| R12 | Cloud Run and WebSockets | Cloud Run serves WebSockets as long-lived HTTP requests, subject to the request timeout (up to 60 minutes). | <https://cloud.google.com/run/docs/triggering/websockets> | **Verified.** What Host and `X-Forwarded-*` the Cloud Run frontend presents to the container: **not read; assumed** variable. That is why the design ignores them. |
| R13 | Fastify hook behaviour | `@fastify/websocket` upgrade requests pass through `onRequest`, `preParsing`, `preValidation` and `preHandler`, and a hook that replies (for example `reply.code(401).send()`) gives the client an HTTP response, not a 101. `injectWS(path, { headers })` rejects with `Unexpected server response: <status>`. The lockfile pins `@fastify/websocket` 11.3.1 and `fastify` 5.12.5 (`package-lock.json:537`, `:3792`); `node_modules` is not installed in this worktree, so behaviour was read from the library docs (Context7 `/fastify/fastify-websocket`), not run. | Context7 `/fastify/fastify-websocket` | **Verified from docs, to confirm** by the first red test. |
| R14 | HTTP Basic credentials in the `wss` URL | The security page describes Basic and Digest auth for TwiML URLs. It does not say whether `wss://user:pass@host/…` is honoured for `<Stream url>`. | security page | **Unknown.** Not relied on; listed under alternatives. |

Side observation, not acted on here: the `stop` message doc says Twilio sends `stop` "when the Stream has stopped or the call has ended" and that for a bidirectional stream the stream stops "when the call ends or when your WebSocket server closes the connection". It still does not say that `stop` precedes the socket close on a hang-up, so ADR 0006's open question is unchanged.

## 2. What exists today (verified, base `d0a5297`)

- `/twilio/stream` is registered with `{ websocket: true }` and no hook: `services/voice-gateway/src/app.ts:20-40`. The only pre-`start` control is a 10 s timer that closes a socket that never sends `start` (`:30-32`).
- The gateway config reads no `TWILIO_*` variable and no public URL: `services/voice-gateway/src/config.ts:121-153`. `server.ts` builds the server from that config (`services/voice-gateway/src/server.ts`).
- Admission is in `onStart` (`services/voice-gateway/src/session.ts:314-345`): live call, `attemptAdmissible`, status, `streams < 3`, media not expired, resident active, consent, stream token in constant time (`tokensMatch`, `:135-139`), non-empty `callSid` equal to the recorded one. A failure logs `rejected media stream` with `residentId` and `callId` and closes the socket.
- Telephony signs and verifies webhooks with `signTwilioWebhook` / `verifyTwilioWebhook` (`services/telephony/src/twilio.ts:132` and `:137`): HMAC-SHA1 base64, `timingSafeEqual` after a length check, params sorted. The webhook URL is built from the **configured** `PUBLIC_BASE_URL`, not a header (`services/telephony/src/app.ts:96`; `config.ts:86`). This plan reuses that approach.
- The TwiML stream URL is `VOICE_STREAM_URL`, validated as `wss:` with trailing slashes stripped (`services/telephony/src/config.ts:72`, `:95`), rendered as `<Stream url="…">` plus `<Parameter>`s for `residentId`, `callId`, `streamToken` and `attemptId` (`services/telephony/src/twilio.ts:100-111`). No query string is built into it.
- The gateway deploy script sets `VOICE_STREAM_URL=wss://${GATEWAY_URL#https://}/twilio/stream` on telephony after deploying (`infra/deploy-voice-gateway.sh:116`), uses `--allow-unauthenticated` with the comment "Twilio cannot send Google credentials" (`:99`, `:106`), and **replaces the whole environment** with `--set-env-vars` (`:108`). It passes no secrets to the gateway. Telephony gets its secrets with `--set-secrets` (`infra/deploy-telephony.sh:98`) and the notifier script grants `roles/secretmanager.secretAccessor` (`deploy-notifier.sh:57`). **Read only; never run.**
- No `STREAM_SIGNATURE_*`, `PUBLIC_STREAM_URL`, `TWILIO_AUTH_TOKEN_NEXT` or `TEST_DESTINATION*` name exists anywhere in the repo except the provider plan's proposals (grep, **verified**). `.env.example` has no `STREAM`, `PUBLIC` or `TWILIO_AUTH` entries.

## 3. Design

### 3.1 Configuration (all names **proposed**, none exist today)

| Name | Service | Meaning |
| --- | --- | --- |
| `STREAM_SIGNATURE_MODE` | gateway | `off` \| `report` \| `enforce`. Kept from the provider plan (section 5.2). Unset means `off`. |
| `PUBLIC_STREAM_URL` | gateway | The exact URL telephony renders in `<Stream url>`: `wss://<host>/twilio/stream`. Kept from the provider plan. Must be `wss:`, no userinfo, no query, no fragment, default port only; trailing slashes stripped exactly as telephony does (`config.ts:72`). |
| `TWILIO_AUTH_TOKEN` | gateway | The **same name** telephony already uses (`config.ts:91`), mounted from Secret Manager `twilio-auth-token` (`README.md:213`). The primary token. |
| `TWILIO_AUTH_TOKEN_NEXT` | gateway | Optional. The secondary token during a rotation (R9). |
| `STREAM_SIGNATURE_FORMS` | gateway | Comma list of form labels accepted (section 3.3). Optional in `report` (default: all). **Required in `enforce`**, which forces the operator to record what E3 observed. |

Startup rules (the gateway throws, so a bad revision never receives traffic, which is the safe failure on Cloud Run):

- an unknown mode is an error;
- `report` or `enforce` without `TWILIO_AUTH_TOKEN` or `PUBLIC_STREAM_URL` is an error;
- `enforce` without `STREAM_SIGNATURE_FORMS` is an error;
- `off` logs one startup warning line `stream signature check is off`.

One source for the URL: the deploy script must derive both telephony's `VOICE_STREAM_URL` and the gateway's `PUBLIC_STREAM_URL` from the same shell expression (today `:116`), so they cannot drift. A drift would make every real signature mismatch.

### 3.2 Environment defaults

| Environment | Code default when unset | Deployed value |
| --- | --- | --- |
| Local tests, `preview:local`, `test-phases/phase3` | `off` | `off`, tests set the mode explicitly |
| Non-production verification project | n/a | `report` for E1 to E4, then `enforce` (E5) |
| Production | n/a | Never `off`. First deploy only after the non-production evidence; see open question Q1 |

The **deploy script must require an explicit mode** and pass `STREAM_SIGNATURE_MODE`, `PUBLIC_STREAM_URL`, `STREAM_SIGNATURE_FORMS` and `--set-secrets TWILIO_AUTH_TOKEN=twilio-auth-token:latest` (and grant the gateway runtime service account `secretAccessor`). Reason: `--set-env-vars` replaces the whole environment (`deploy-voice-gateway.sh:108`), so a mode set by hand is erased by the next deploy and enforcement would silently disappear. An unset value in the script must fail the script, not default.

### 3.3 Candidate URL forms

Only the configured `PUBLIC_STREAM_URL` is used. Never `Host`, `X-Forwarded-Proto` or `X-Forwarded-Host`: they are client-influenced and, behind the Cloud Run frontend, their values are not documented here (R12). This **supersedes** the provider plan's allowance to derive report-mode candidates from `Host`. Twilio signs the URL it connected to, which is the one in the TwiML, which is `VOICE_STREAM_URL`, which is the configured value; so the configured URL is the right input by construction (assumed).

Eight labels, from {`wss`, `https`} × {no slash, trailing slash} × {no port, explicit `:443`}:

| Label | String signed |
| --- | --- |
| `wss` | `wss://<host>/twilio/stream` |
| `wss_slash` | `wss://<host>/twilio/stream/` |
| `https` | `https://<host>/twilio/stream` |
| `https_slash` | `https://<host>/twilio/stream/` |
| `wss_443`, `wss_slash_443`, `https_443`, `https_slash_443` | the same with `:443` after the host |

The signed string is the URL alone (`signTwilioWebhook(token, url, {})`, R4). Evaluate **every** form and both tokens without an early exit, then take the first match, so timing does not reveal which form matched.

`report` tries all eight (or `STREAM_SIGNATURE_FORMS`). `enforce` accepts only the labels in `STREAM_SIGNATURE_FORMS`. Reason for narrowing even though each form still needs the Auth Token: the evidence from E3 is one observed form, and accepting unobserved forms is accepting something nobody has seen Twilio send. A fixed set of the four no-port forms would be acceptable security-wise; the forcing function is the point.

### 3.4 Request target and query handling

The raw request target (`req.raw.url`) must equal the configured path exactly, with no query string. Fastify routes `/twilio/stream?x=1` to the same handler, so without this check a valid signature for the bare URL would admit a tampered query. In `enforce`, a request with a query, or any other path form, is rejected (`bad_target`); in `report` it is logged as `bad_target` and not blocked. Trailing-slash paths 404 today because Fastify does not ignore trailing slashes by default (assumed; confirmed by test T-route in section 6). The slash labels exist only because Twilio may sign a slash form while requesting the bare path (R2).

### 3.5 Comparison

Reuse `signTwilioWebhook` and the constant-time rule from `twilio.ts:132` and `:137`, but do not import telephony from the gateway. Move the two pure functions to `packages/cloud` (which the gateway already depends on, `server.ts:4`) and re-export them from `services/telephony/src/twilio.ts`, so existing imports (`services/telephony/test/*`, and `test-phases/phase2` and `phase3` via `services/telephony/dist/twilio.js`) keep working. Header handling:

- accept only a single string header; an array, an empty string or a value over 64 characters is `malformed` (SHA-1 base64 is 28 characters);
- compare as Buffers with a length check first, then `timingSafeEqual`;
- the signature, token, URL and host are never logged.

Why not add the `twilio` package: it is not a dependency today, its `validateRequest` does not cover our forms (R6: `wss` gets `:80`, no scheme swap, no slash), it cannot report **which** form matched, and it adds a dependency tree to a Cloud Run image to do one HMAC. A test pins our function to the published vector (R8) instead.

### 3.6 Unknown signature settings

If `X-Twilio-Webhooks-Signature-Settings` is present (R7) the algorithm or key is not the Auth-Token SHA-1 we implement. Treat it as a mismatch with label `settings_header`; `report` logs it, `enforce` rejects. Do not guess an algorithm. This fails closed and shows up in E3 as an observation.

## 4. Modes and their interaction with ADR 0008 and emergencies

### 4.1 Modes

- **`off`**: today's behaviour. No check, no log line.
- **`report`**: the verdict is computed on the upgrade and **never** changes the outcome, including when the verifier itself throws (it logs `signature: 'error'` and continues). The verdict is held on the connection and logged **once, at `start`**, when `residentId`, `callId` and `attemptId` are known, next to the existing `rejected media stream` line:
  `{ residentId, callId, attemptId, signature: 'matched:<label>' | 'none' | 'no_header' | 'malformed' | 'settings_header' | 'bad_target' | 'error', tokenSlot: 'primary' | 'next' | null, hostMatchesConfigured: boolean }`.
  A socket that never sends `start` is logged at close with `reqId` instead of ids. **Ids and labels only.** Never the signature, token, URL, host, phone number or Twilio call id. `hostMatchesConfigured` is a boolean so a proxy that rewrites Host is visible without logging it.
- **`enforce`**: fails closed. The check runs in an `onRequest` hook scoped to the `/twilio/stream` route (R13), so `/health` is unaffected. Any verdict other than a match against an allowed label, including any exception, replies `403` before the upgrade: no `VoiceCallSession`, no Firestore read, no Gemini session, no cost reservation, no media handling. The rejection logs `{ event: 'stream_upgrade_rejected', reason, reqId }` only: no ids exist at that point.

### 4.2 What a rejected upgrade does to a call (ADR 0008)

1. Telephony reserves attempt N **before** rendering `<Connect>`, and counts it (`connection.attempts`), ADR 0008 section 2. A rejected upgrade never sets `connection.admittedId`.
2. Twilio sees a non-101 response (error 31920, R11). **Assumed, to observe (C2, section 7 step E5c):** it then continues to the `<Redirect>` and requests `/twilio/after-stream` for attempt N, the same path ADR 0008 relies on for any upgrade failure.
3. `decideAfterStream` (`services/telephony/src/bridge.ts`): no emergency; call live; `currentId === attemptId`; no ending written for this attempt (no session ever existed), so it falls through to reservation. The never-admitted attempt waits one step, not two seconds (ADR 0008 section 5, test `connectionAttempts.test.ts:188`).
4. It reserves attempt N+1 and renders another `<Connect>`, until `attempts` reaches `MAX_STREAMS` (3). Then the senior hears the apology and, for a daily check-in, `enqueueCheckInRetry` schedules another attempt after `retryDelaySec` (default 180 s, up to `maxAttempts` 3; `services/telephony/src/config.ts`, `calls.ts:281-303`).

So a mis-set `enforce` costs, per resident per day, up to three call placements that each ring a senior, and end in an apology. That is a product outage for every senior, not a security event.

**The voice breaker does not trip.** Only the gateway reports `gateway_error` with a recorded Live failure (ADR 0006 section 1), and a rejected upgrade never reaches the gateway's session. ADR 0002's intent, "do not dial a call known to fail", is therefore **not** met for this failure. This is a gap, stated plainly. Do **not** close it by letting upgrade rejections trip the breaker: anyone who can reach the public endpoint could then send unsigned upgrades and stop every check-in. The proposed mitigations are operational (section 7 stop conditions, a log-based alert on `stream_upgrade_rejected`, a Twilio Console 31920 count) and one telephony-side idea for the owner (open question Q3: a signal on repeated never-admitted attempts across residents).

### 4.3 Emergencies (analysed, not assumed)

- **Detection is lost while upgrades are rejected.** Acute-symptom detection and `report_emergency` live in the gateway session (`AcuteSymptomWatcher`, `session.ts`). No stream means nothing listens to the senior. The senior hears at most the apology. This equals a gateway outage today, and is the strongest reason enforcement comes last, in non-production first, with a one-step rollback.
- **An emergency already raised is not blocked.** `decideAfterStream` checks `c.emergency` first and returns the conference (`bridge.ts`, `decideAfterStream`, ADR 0008 section 5 step 1), so an emergency raised on attempt 1 still bridges when attempt 2's upgrade is rejected. The conference is `<Dial><Conference>`, not a media stream. The emergency transfer task (`EMERGENCY_TRANSFER_PATH`), the alert legs and their `/twilio/leg-status` callbacks, and the notifier outbox all go through telephony and the notifier, never through `/twilio/stream`, so signature enforcement cannot reach them.
- **The check never runs after the upgrade.** Mode changes affect new upgrades only. Whether a Cloud Run revision change cuts sockets already open on the old revision is **assumed** not to; confirm during E5 before relying on it.
- **Emergency escalation is never blocked by the spend cap** (AGENTS.md). Signature enforcement is not a cost guard, but the same principle applies: nothing in this plan adds a check on the emergency transfer path.
- Test coverage required: an after-stream decision for a call with `emergency` set and a never-admitted attempt returns the conference. Check whether `connectionAttempts.test.ts` already pins it; add it if not (section 6, T-E).

## 5. Why the signature is not enough, and what else stays

The signature is constant per (URL, token) (section 0, item 2). Anyone who captures one valid handshake header, from a log, a debugging proxy or a leaked screenshot, can replay it for as long as the token is unchanged. It proves "built by Twilio or by someone holding the token for this URL". It does not bind a call, an attempt or a time.

Therefore:

- It is **additive**. The stream token (constant-time), `callSid`, attempt id, call status, stream cap, consent and resident checks stay exactly as they are (ADR 0006 sections 2 and 3, ADR 0008 section 4). Nothing in this change relaxes them.
- A replayed valid signature **passes** the signature check. The test for that case (section 6, T-R) asserts that and then asserts admission still refuses on token, attempt and `callSid`, with nothing written.
- What it adds: unauthenticated clients can no longer open sockets that hold one of the 20 concurrent slots per instance for up to 10 s each, trigger Firestore reads in `onStart`, or probe tokens without first passing a cheap HMAC gate.

## 6. Tests (written first, public interfaces, mocked, no network)

Public interfaces under test: the new `streamSignature.ts` exports (`readStreamSignatureConfig`, `streamSignatureForms`, `verifyStreamHandshake`), `createGatewayServer({...deps, streamSignature})` driven with `app.injectWS(path, { headers })`, `VoiceCallSession` logging, and the moved `signTwilioWebhook` / `verifyTwilioWebhook`. Tests live in `services/voice-gateway/test/streamSignature.test.ts` (new), `services/voice-gateway/test/app.test.ts` and `session.test.ts` (extend), `packages/cloud/test/twilioSignature.test.ts` (new) and `services/telephony/test/twilio.test.ts` (re-export). Mocked Twilio means a test helper that signs with the same function; **that proves consistency, not Twilio's behaviour** (the point ADR 0006 section 3 makes). Two things reduce that gap: the published vector (R8) is an independent check of the algorithm, and the only evidence for the URL form is the real call in E2/E3.

Confirm each new test **fails first**, as AGENTS.md section 5 requires.

**Config (T-C)**
- unknown mode throws; `report` or `enforce` without token or URL throws; `enforce` without `STREAM_SIGNATURE_FORMS` throws; unknown form label throws;
- `PUBLIC_STREAM_URL` must be `wss:`, with no query, fragment, userinfo or non-default port; trailing slashes are stripped as telephony does;
- `off` ignores token and URL; unset equals `off`;
- error messages never echo the token.

**Signature primitive (T-S, in `packages/cloud`)**
- the published vector (R8) signs to `L/OH5YylLD5NRKLltdqwSvS0BnU=`;
- a verify with the wrong token, a changed URL, a missing, empty or different-length header returns false and does not throw;
- telephony still exports both names.

**Positive (T-P)**
- for each of the eight labels, a header signed over that form verifies and reports that label (`report`) / is accepted when listed (`enforce`);
- a header signed with `TWILIO_AUTH_TOKEN_NEXT` verifies with `tokenSlot: 'next'`; with only the primary configured, the next-token signature does not (rotation window);
- a form not in `STREAM_SIGNATURE_FORMS` is rejected in `enforce` even with a valid signature, and accepted-and-labelled in `report`.

**Negative (T-N)** in `enforce` (each: `injectWS` rejects `Unexpected server response: 403`, `live.sessions` is empty, the call record is unchanged: no `streams` increment, no `connection.admittedId`, no `conversation`)
- header missing; header empty; header duplicated (array); header 64+ characters;
- a wrong signature (valid shape, wrong token);
- the wrong host (signature over `wss://other.example/twilio/stream`);
- the wrong path;
- a tampered query: the request target `/twilio/stream?x=1` with a valid signature for the bare URL is `bad_target`, rejected;
- a signature computed over a URL that includes the query is not accepted for the bare URL;
- `X-Twilio-Webhooks-Signature-Settings` present: `settings_header`, rejected;
- a SHA-256 signature is a mismatch.

**Replay (T-R)**
- a valid signature replayed on a second connection passes the signature check (the constant-signature property, stated in the test name);
- the same replayed handshake followed by a `start` with a wrong stream token, a different `attemptId` or a different `callSid` is refused by admission, with `rejected media stream` logged and nothing written (extends `session.test.ts` admission cases).

**Fail closed (T-F)**
- `enforce` plus a verifier that throws: rejected, not admitted, not a 500 that leaves the socket open;
- `enforce` plus a missing token at runtime (cleared after startup in a test seam): rejected;
- `/health` and `/healthz` still answer in `enforce`;
- the 10 s `start` timer is not started for a rejected upgrade (no `VoiceCallSession` constructed: spy).

**Report never blocks (T-B)**
- `report` with no header, a wrong header, a malformed header, `bad_target`, and a throwing verifier: the upgrade succeeds, the session admits the call normally, and the `start` log line carries the right label;
- the log lines contain none of: the signature, any token, the URL, the host, a phone number, the Twilio call id (capturing logger asserts on the serialised line);
- a socket that never sends `start` logs once at close with `reqId`;
- `off` produces no verdict log.

**Emergency and attempts (T-E, telephony)**
- a call with `emergency` set and an attempt that was never admitted: after-stream returns the conference (add only if not already pinned);
- an attempt that was never admitted, no emergency, `attempts` below the cap: reserves the next attempt; at the cap: apology and one retry task (exists: `connectionAttempts.test.ts:40`; confirm it covers the rejected-upgrade shape).

**Deploy script (T-D)**: there is no test harness for `infra/*.sh`. Review it by reading, with a checklist in the PR: mode required, forms required for enforce, URL derived once, secret mounted, accessor granted, `FORCE_LIVE_DROP` handling unchanged.

## 7. Rollout

Each step needs its own owner approval; approval of one is not approval of the next. All Cloud Run work is in a **non-production** project (provider plan G2). Nothing below has been run.

| Step | What | Approval |
| --- | --- | --- |
| S0 | Implement section 9 test-first on a branch; `npm run check`, `npm run build`, independent review (AGENTS.md section 6, provider plan G10). No provider touched. | Plan approval (section 2 of AGENTS.md); review |
| S1 | Read the changed `infra/deploy-voice-gateway.sh` as a diff against this plan's checklist. Do not run it. | Reviewer |
| E1 | Deploy the gateway to the **non-production** project with `STREAM_SIGNATURE_MODE=report`, the Auth Token mounted from Secret Manager, `PUBLIC_STREAM_URL` set, `--max-instances` low (owner's value), `FORCE_LIVE_DROP` unset, and the other provider-plan 5.4 conditions. | **REQUIRES SEPARATE OWNER APPROVAL** (deploy, new secret mount, IAM grant, a public endpoint) |
| E2 | **One** owner-approved real check-in call to a registered test phone, through the deployed non-production services (provider plan B5). Set `MAX_CONVERSATION_SEC` to its minimum (90 s, `config.ts` bounds 90 to 900) for the call. | **REQUIRES SEPARATE OWNER APPROVAL.** Counts against the proposed USD 5 live budget. Cost per call is **not estimated here**; confirm against current Twilio and Vertex price lists and the owner's caps before approving. |
| E3 | Read the one `start` log line. A `matched:<label>` is the form Twilio signs. `none`, `no_header`, `malformed`, `settings_header` or `bad_target` means **do not enforce**: record it and investigate (the other candidate forms, the token, the Cloud Run URL form, the docs). | Owner reads the result |
| E4 | Repeat the observation on a **reconnect** (provider plan B6) and on a second fresh call, to show the form is stable across attempts and calls. A signature that is constant per URL makes this cheap to predict and cheap to confirm. | **REQUIRES SEPARATE OWNER APPROVAL** (a second real call; B6 needs a mid-call revision replacement) |
| E5 | Set `STREAM_SIGNATURE_FORMS` to the one observed label (add its slash or `:443` twin only if E3 showed it) and `STREAM_SIGNATURE_MODE=enforce` in the non-production project. (a) Run one local `ws` client against the deployed service with no header, then with a wrong header: both must be refused (403), and the stream-token check is still behind the signature. (b) Place one approved real call: it must connect. (c) **C2, what Twilio does after a refused upgrade, is not settled by (a)**, because a probe is not Twilio. It is observed only if the owner approves one more call with a deliberately wrong `PUBLIC_STREAM_URL` on a throwaway revision; otherwise C2 stays an assumption and the rollback path is the only protection. | **REQUIRES SEPARATE OWNER APPROVAL** (deploy, and up to one more real call) |
| E6 | **Rollback drill in non-production before any production step:** switch back to `report` through the previous revision or a variable change, and confirm calls connect. | **REQUIRES SEPARATE OWNER APPROVAL** |
| E7 | Production: a separate decision (open question Q1), with a written one-step rollback. | **REQUIRES SEPARATE OWNER APPROVAL** |

Real calls in this plan: at most three or four (E2, E4, E5b, and E5c if approved), each at the minimum conversation length, to registered test phones only. Local `ws` probes place no call but touch a deployed service, so they also need approval.

**Stop conditions:** a `none`/`no_header` in `report` for a real Twilio call (do not enforce); any `stream_upgrade_rejected` for a real Twilio call in `enforce` (roll back at once); a call that does not connect after enabling `enforce`; a second call or a call to an unregistered number; a signature, token or URL appearing in any log (rotate the Auth Token and record only that it happened); spend above the approved limit.

**Rollback (one step, no build):** shift traffic to the previous revision (`gcloud run services update-traffic`, **not run here**), or set `STREAM_SIGNATURE_MODE=report` on the service. Because the deploy script replaces the environment, a hand edit is only a stopgap; the script's explicit value is the durable fix. Rolling back never touches Firestore or telephony.

**Evidence to keep (provider plan section 7):** the matched label, counts, status codes. Never the signature, token, URL, host, number or call SID.

### 7.1 No public unsecured endpoint

Today's gateway is public by necessity: **Cloud Run IAM cannot be used**, because Twilio cannot send Google credentials (`infra/deploy-voice-gateway.sh:99`; provider plan section 0, item 3). Do not turn IAM on to "fix" exposure; Twilio would then fail to connect. R10 rules out an IP allowlist as the documented control.

Define **secured** precisely: a gateway is secured when `STREAM_SIGNATURE_MODE=enforce` with a named form, **and** the existing admission checks hold. During the `report` window (E1 to E4) the endpoint is public with the admission checks only. That window is permitted only if all of these are true:

1. owner approval for that deploy, naming project and service (G1);
2. the project is non-production, with synthetic data and a demo organisation (G2, G3); no real resident, number or address;
3. time-boxed: the service is sent zero traffic or deleted when E4 ends or the owner stops;
4. `--max-instances` set low, and the owner has accepted that an unauthenticated socket can hold a slot for up to 10 s (`app.ts:30-32`);
5. the local negative admission tests pass at the deployed commit (provider plan 5.4, item 4);
6. `FORCE_LIVE_DROP` is unset and checked afterwards;
7. spend caps and budget alert active (G6);
8. a written rollback and teardown, and no scheduled production traffic pointed at it;
9. the code that is deployed has already been reviewed (S0), because it is the thing protecting the window.

**Before any production gateway is public:** the code is merged and reviewed, a non-production run has produced a matched label, the rollback drill (E6) has succeeded, and the production deploy sets an explicit mode that is never `off`. Production in `report` is a public endpoint with admission checks only; whether to accept that for one synthetic call is Q1.

## 8. Destination allowlist for `test-phases/*`

### 8.1 Gap (verified at `d0a5297`)

ADR 0005's `isTargetAddressPermitted` / `isSandboxOrg` (`packages/store/src/accounts.ts:85-103`) are never imported by `test-phases` (grep: zero hits for `isTargetAddressPermitted`, `isSandboxOrg`, `demo` allowlist, **verified**). `TEST_CALL_TO` is read from the gitignored env file and dialled directly at **four** sites:

| Script | Read `TEST_CALL_TO` | Dial site | What it dials |
| --- | --- | --- | --- |
| `phase1-ring-test.mjs` | `:78` (E.164 and not equal to `from` only, `:79-86`) | `:131` `To: config.to` then `fetch` at `:139` (`--minimal` and `--demo-url` branch, `:128-139`) | Twilio REST |
| `phase1-ring-test.mjs` | same | `:167-168` `client.placeCall({ to: config.to … })` (default branch) | the real `TwilioVoiceClient` |
| `phase2-webhook-test.mjs` | `:98` (format, `from !== to`, `:100-101`) | `:183` `To: cfg.to` then `fetch` at `:197` inside `placePhase2Call` | Twilio REST |
| `phase3-voice-test.mjs` | `:117` (format, `from !== to`, `:135-136`) | `:696` `To: cfg.to` then `fetch` at `:697` inside `POST /api/dial` (`:620`) | Twilio REST |

Also relevant: phase 3 puts `cfg.to` in the in-memory resident's `phone` (`:650`) and `cfg.from` in the staff contact, but it uses `MemoryStore` and a local emergency stand-in, so no other number is dialled (provider plan section 0, item 2). Mitigating, **verified**: the two local servers refuse `/api/dial` unless the request is direct localhost (`isDirectLocalhost`: phase 2 `:260-266`, enforced at `:527`; phase 3 `:455-461`, `guardLocal` `:518-522`, `:621`), so a visitor through the public tunnel cannot trigger a dial. The remaining risk is the operator's own typo or stale value in `TEST_CALL_TO`.

### 8.2 Proposed minimal change (plan only)

1. **One pure guard in a package so Vitest can cover it.** In `packages/store/src/accounts.ts`, next to `findSandboxDestination`, add `assertTestPhoneAllowed(allowlist: readonly string[], to: string): void`. It throws if the list is empty or malformed (so it cannot fail open: note `isTargetAddressPermitted` returns **true** for an org with no `demo`, `accounts.ts:99-103`, which a naive reuse would hit), if `to` is not E.164, or if `to` is not in the list. Implement it through `findSandboxDestination` over a synthetic `{ demo: { destinations } }` so ADR 0005's matching rule stays in one place. Export it from the package index.
2. **A new gitignored variable**, `TEST_DESTINATION_ALLOWLIST` (**proposed**, comma-separated E.164, documented in `test-phases/phase1.env.example` and `test-phases/README.md`). Missing or empty means the scripts refuse to dial.
3. **Guard at every dial site, not only at config load.** Call the helper immediately before the four dial statements above (and at config load for early failure). A new dial path added later without the call is the failure this prevents; item 5 pins it.
4. **Say what it is.** The list lives in the same gitignored file as `TEST_CALL_TO`, so it is **self-attested**: it catches a typo, a stale value or a copied-over number, not a deliberate choice. It does not read the registered destinations in Firestore (the scripts make no such call) and does not prove consent. The owner remains responsible for who holds the phone (provider plan G4). Stronger enforcement would read the non-production project's demo destinations, which needs credentials and approval, and is not proposed here.
5. **Pin the call sites.** `test-phases` is not a workspace, and Vitest's include list covers only `packages/*/test`, `services/*/test` and `apps/*/test` (`vitest.config.ts:13`). Test the helper in `packages/store/test/accounts.test.ts`. Add one source-scan test in `services/telephony/test/` that reads the three scripts as text and asserts each file imports the guard and calls it before each dial statement (`Calls.json` fetch or `placeCall`). It is a blunt test; its purpose is to fail when a new dial site is added unguarded.

### 8.3 Files and tests for the allowlist change

Files: `packages/store/src/accounts.ts`, `packages/store/src/index.ts` (export), `test-phases/phase1-ring-test.mjs`, `phase2-webhook-test.mjs`, `phase3-voice-test.mjs`, `test-phases/phase1.env.example`, `test-phases/README.md`.
Tests: `packages/store/test/accounts.test.ts` (empty list throws; unset throws; malformed entry throws; non-E.164 `to` throws; `to` not listed throws; `to` listed passes; whitespace and duplicate entries handled; an org with no `demo` is **not** treated as permitting everything); `services/telephony/test/testPhasesGuard.test.ts` (source scan). No test places a call. Docs: `test-phases/README.md`, provider plan section 0 item 1 (note the closure). No phase script is run to verify it.

## 9. Files to change (implementation, later; not part of this plan)

| File | Change |
| --- | --- |
| `packages/cloud/src/twilioSignature.ts` (new), `packages/cloud/src/index.ts` | `signTwilioWebhook`, `verifyTwilioWebhook` moved here |
| `services/telephony/src/twilio.ts` | re-export both so existing imports and `test-phases` keep working |
| `services/voice-gateway/src/streamSignature.ts` (new) | config reader, forms, `verifyStreamHandshake` (pure) |
| `services/voice-gateway/src/config.ts` | read the five names, startup rules |
| `services/voice-gateway/src/app.ts` | scoped `onRequest` hook; hold the verdict; pass it to the session |
| `services/voice-gateway/src/session.ts` | optional handshake verdict, logged once in `onStart` |
| `services/voice-gateway/src/server.ts` | pass the config through |
| `infra/deploy-voice-gateway.sh` | explicit mode, forms, URL derived once, `--set-secrets`, accessor grant (read and reviewed; run only with approval) |
| `.env.example`, `README.md` | the new names, the rollout state |
| `docs/adr/0009-…` | Proposed to Accepted after the owner decides |
| `docs/adr/0006-…` | supersede note for section 3 (follow-up, not edited here) |
| `AGENTS.md` | add ADR 0009 to the docs table (follow-up, not edited here) |
| allowlist files | section 8.3 |

## 10. Risks

| Risk | Severity | Mitigation |
| --- | --- | --- |
| The signed URL form is none of the eight | High (enforce would reject everything) | Report mode first; `enforce` cannot start without a named observed form |
| A correct but unobserved Cloud Run host variant (two `run.app` URL shapes exist; the deploy script uses the project-number form) | Medium | URL derived once in the script; `hostMatchesConfigured` in report |
| Mis-set `enforce` is a silent product outage; breaker does not trip | High | Non-production first, rollback drill, log alert, Q3 |
| No emergency detection while rejecting | High | Same as above; existing emergencies still bridge (section 4.3) |
| Constant signature is replayable | Medium | Additive only; admission checks stay; per-attempt path listed as a later option |
| Deploy script erases the mode | High | Explicit mode in the script, fails when unset |
| Auth Token rotation breaks webhooks as well | Medium | `TWILIO_AUTH_TOKEN_NEXT` for the gateway; telephony takes one token today (`config.ts:91`), so rotation needs its own change |
| The report window is a public endpoint | Medium | Section 7.1 conditions, time-boxed, non-production |
| Twilio continues past a refused upgrade only by assumption (R11) | Medium | C2 observation; rollback path regardless |
| Mocked tests share the signing function with the code | Medium | Published vector R8; the real call is the only true evidence |

## 11. Estimate

Implementation and tests: about 1.5 to 2 engineer-days (new module and hook about half a day, the package move and re-export about a quarter, session logging and the deploy script about half, tests about a day with the capturing logger and the injectWS cases). Independent review: half a day. The allowlist change: about half a day. Live steps E1 to E6 are calendar-bound by owner approvals and cost real calls and a small Cloud Run spend; not estimated here.

## 12. Acceptance criteria

- All section 6 tests exist, failed before the change, and pass; `npm run check` and `npm run build` pass; no test needs network or credentials.
- `off` changes no behaviour; `report` never changes an outcome, including on a verifier error; `enforce` rejects before any session, store read, Gemini session, cost reservation or media handling, and fails closed on any error.
- Logs carry ids and labels only; a capturing-logger test proves it.
- `enforce` cannot start without an auth token, a configured URL and a named form; the deploy script cannot run without an explicit mode.
- The stream token, call id, attempt, status, cap and consent checks are unchanged and still tested.
- After E3, the observed form is recorded in ADR 0009 and the status moves from Proposed to Accepted by the owner.
- `test-phases/*` refuse to dial a number that is not in `TEST_DESTINATION_ALLOWLIST`, at each of the four sites, and the helper's tests include the empty-list case.
- Independent review recorded (AGENTS.md section 6); README and the provider plan reflect the real state.

## 13. Alternatives considered

- **Per-attempt URL path** (`/twilio/stream/<attemptId>`): Twilio signs the whole URL, so the signature would bind to one attempt and a replay would be useless on another call. It changes the TwiML in telephony and the route in the gateway, and Cloud Run logs would carry the attempt id in the path. Deferred until the constant-signature gate is observed working; it does not remove the need for the stream token.
- **Credentials in the `wss` URL** (R14): the docs do not say Twilio honours them for `<Stream>`. Not relied on.
- **IP allowlisting or Cloud Armor**: Twilio documents "any public IP" (R10); a load balancer is its own design.
- **Use the `twilio` package**: section 3.5.
- **Trust `Host` and `X-Forwarded-*` in report mode**: rejected; the configured URL is sufficient and the headers' values behind Cloud Run are not documented here.
- **Enforce straight away**: ADR 0006 section 3 already rejected this; one wrong guess is an outage.
- **Let rejections trip the voice breaker**: lets anyone with the public URL stop all check-ins.
- **A short-lived token in the stream parameters**: a separate hardening of the existing token check; not a substitute for a signature gate.

## 14. Open questions for the owner

- **Q1.** For the first production deploy: go straight to `enforce` using the forms observed in non-production (recommended if the production URL shape is identical), or run one synthetic call in `report` first and accept a public endpoint with admission checks only for that window?
- **Q2.** Budget: is the proposed USD 5 enough for up to three short real calls plus a small Cloud Run run? Per-call cost is not estimated here.
- **Q3.** Do you want a telephony-side signal for "attempts reserved but never admitted" across residents (alert or breaker input), given the breaker does not trip on rejected upgrades? It is a larger change to ADR 0002/0008 territory.
- **Q4.** Add `<Stream statusCallback>` so Twilio reports `stream-error` with `StreamError` text? It helps diagnose C2 and 31920 but is a telephony TwiML change and a new signed route.
- **Q5.** Auth Token rotation: should the telephony webhooks also accept a second token, so a rotation does not break both services?
- **Q6.** Is a self-attested `TEST_DESTINATION_ALLOWLIST` acceptable for the phase scripts, or should they read the non-production project's registered destinations (needs credentials and approval)?
- **Q7.** Should the `report` window use the existing non-production gateway project, or a dedicated throwaway project torn down afterwards?
