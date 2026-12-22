# Plan: Twilio Media Streams WebSocket signature verification (Phase 3D)

- Status: proposed, revision 2 (2026-12-22, after Sol's security review of `4adbb6f`). **Documents only.** No code was changed, no provider, project, tunnel or deploy script was touched, and nothing here has been run against Twilio.
- Date: 2026-12-22
- Base: `d0a5297` (`origin/faheem`)
- Closes (when implemented): Phase E of the [provider verification plan](provider-verification-plan.md#5-phase-e-websocket-authentication-twilio-media-streams-to-the-voice-gateway), README "What To Do Next" step 0, ADR 0006 section 3 ("assessed, not implemented"), and the destination-allowlist gap in that plan's section 0, item 1
- Decision record: [ADR 0009 (draft)](../adr/0009-twilio-media-stream-signature-verification.md)
- Rules this plan follows: `AGENTS.md` sections 2 to 6, 8 and 10, and its "Safety and integration constraints". Section 6 applies: this is auth plus a telephony webhook path, so the implementation needs independent review.

Citation convention: repo claims are `file:line` at base `d0a5297`, **verified** by reading. Provider claims carry a URL and are **verified** (the page says it, read 2026-12-22), **assumed** (the docs are silent or ambiguous) or **to observe** (only a real call can settle it). Every step that touches a real service is marked **REQUIRES SEPARATE OWNER APPROVAL**, and each revision change, each probe and each call needs **its own** approval.

## 0. Summary

1. Twilio's docs say a Media Streams handshake carries `X-Twilio-Signature` and the application must validate it. They do **not** say which URL string is signed (scheme, port, trailing slash). That is the one fact only a real call can give us.
2. The signature can only cover the URL: `<Stream url>` takes no query string, and the per-call values arrive later in the `start` message. So the signature is **the same for every call** until the auth token changes. It is a gate on who may open a socket, not a per-call credential. The stream token, attempt id and call id checks stay and remain the per-call binding.
3. **No unsigned upgrade is ever accepted on a reachable endpoint.** `report` mode exists for **local and test use only** and is never deployed; a deployed gateway runs `enforce` from its first revision. The signed form is found by **fail-closed discovery**: enforce against a bounded, owner-approved set of candidate forms, record which label matched, then narrow the set to it (section 7).
4. Enforcement uses one configured public URL, never the `Host` header, and requires the operator to name the approved forms (`STREAM_SIGNATURE_FORMS`).
5. Deployment checks must prove **readiness**, not only config shape: exact path, endpoint and Twilio account alignment, the approved mode, and the same URL in both deploy paths (section 3.7).
6. A wrong `enforce` setting looks like a gateway outage. What happens next depends on Twilio behaviour after a refused upgrade that its docs do not state; the emergency and outage statements in section 4 are conditional on that.
7. The destination gap is four dial sites in `test-phases/*` that bypass ADR 0005. Section 8 proposes a guard that lives inside `test-phases`.

## 1. Documentation findings

Fetched 2026-12-22 from official pages. Twilio pages are served with a modified date in October to December 2026.

| # | Question | Finding | Source | Status |
| --- | --- | --- | --- | --- |
| R1 | Does Twilio send `X-Twilio-Signature` on the Media Streams upgrade? | The Media Streams overview lists "Can validate the `X-Twilio-Signature` header on requests from Twilio" as a prerequisite, and says "You must also configure your application to validate the `X-Twilio-Signature` header. This is how your application verifies that a Media Stream is coming from an authentic Twilio source." | <https://www.twilio.com/docs/voice/media-streams> | **Verified (documented).** Not yet observed on a real call. |
| R2 | Which URL is signed? | **Not stated.** The only hint is on the security page: "For voice WSS handshake requests: If you are having trouble verifying a WebSocket handshake request (for example, for Programmable Voice Media Streams), try appending a trailing `/` character to the URL that you pass to the signature validation method." Scheme (`wss` or `https`), port and slash are not defined. | <https://www.twilio.com/docs/usage/security> | **Assumed / to observe.** |
| R3 | What does the URL look like? | `<Stream url>` accepts a relative or absolute URL, `wss` is the only supported protocol, and "the `url` does not support query string parameters". Error 31920 repeats that a query string "can cause your application to reject the request". | <https://www.twilio.com/docs/voice/twiml/stream>, <https://www.twilio.com/docs/api/errors/31920> | **Verified.** |
| R4 | How are parameters included? | Custom `<Parameter>` values arrive in the `start` message (`start.customParameters`), not in the handshake. So the handshake has no form body and no query. The general algorithm (URL plus sorted POST params) therefore reduces to the URL alone with empty params. | <https://www.twilio.com/docs/voice/media-streams/websocket-messages>, security page | Parameters in `start`: **verified.** "Signed string = URL only": **assumed.** |
| R5 | Port handling | For voice callbacks over HTTPS Twilio drops the port before signing; for SMS callbacks it keeps it. Nothing is said for `wss`. | security page | **Assumed** for `wss`. |
| R6 | How does the `twilio` Node helper apply? | `validateRequest(authToken, header, url, params)` compares each candidate in constant time (`timingSafeEqual` after a length check) but evaluates candidates with `.some(...)`, so it **short-circuits** across candidates. In its first pass it tries `removePort(url)` and `addPort(url)`. `addPort` returns the URL unchanged if it already has a port, adds `:443` only for `https://`, and adds `:80` for anything else, so a portless `wss://host/path` is tried as itself and as `wss://host:80/path`; a `wss://host:443/path` that was supplied is kept in that first pass. It then tries `new URL()`-normalised and legacy-querystring forms. It never swaps `wss` for `https` and never adds or removes a trailing slash. | <https://github.com/twilio/twilio-node/blob/main/src/webhooks/webhooks.ts> (`main`, read 2026-12-22; the repo has no `twilio` dependency, so the installed version is not applicable); Context7 `/twilio/twilio-node` | **Verified** for `main`. The helper alone does not cover the forms we need. |
| R7 | Signature algorithm | The security page says HMAC-SHA1 keyed with the Auth Token. The helper also knows an `X-Twilio-Webhooks-Signature-Settings` header (`key=…,algorithm=HMAC_SHA256`) for SharedKey-signed webhooks. | security page; twilio-node source above | SHA-1 + Auth Token: **verified (documented).** Whether a Media Streams handshake can carry the settings header: **assumed no**; handled as "unknown, mismatch". |
| R8 | Known-answer vector | The security page gives a worked example: URL `https://example.com/myapp.php?foo=1&bar=2`, POST params `Digits=1234, To=+18005551212, From=+14158675310, Caller=+14158675310, CallSid=CA1234567890ABCDE`, token `12345`, signature `L/OH5YylLD5NRKLltdqwSvS0BnU=`. A local HMAC-SHA1 over that string (plain Node `crypto`, no repo code, no network) gave the same value. | security page | **Verified.** Used as an independent test vector (section 6). |
| R9 | Token rotation | "Make sure you are using your primary AuthToken as the key. If you have recently created a secondary AuthToken, you still need to use your previous AuthToken until the secondary one has been promoted." | security page | **Verified.** So the gateway needs the primary and, during a rotation, both. |
| R10 | Source IPs | Firewall guidance: allow TCP 443 "from Twilio to your WebSocket servers from any public IP address". | Media Streams overview | **Verified.** An IP allowlist is not the documented control. |
| R11 | What Twilio does after a non-101 handshake | Error 31920 says Twilio returns it when the endpoint answers the connection request with "an HTTP status other than 101". The page does not say whether the call then continues to the TwiML after `<Connect>`. ADR 0008 and this plan assume it does (the `<Redirect>`, then `/twilio/after-stream`). `<Stream statusCallback>` would report `stream-error` with `StreamError` text. | 31920 page; stream page | 31920 **verified.** Continuation to the next TwiML: **assumed, to observe** (section 7, step E6, called C2). |
| R12 | Cloud Run and WebSockets | Cloud Run serves WebSockets as long-lived HTTP requests, subject to the request timeout (up to 60 minutes). | <https://cloud.google.com/run/docs/triggering/websockets> | **Verified.** What Host and `X-Forwarded-*` the Cloud Run frontend presents to the container: **not read; assumed** variable. That is why the design ignores them. |
| R13 | Fastify hook behaviour | `@fastify/websocket` upgrade requests pass through `onRequest`, `preParsing`, `preValidation` and `preHandler`, and a hook that replies (for example `reply.code(401).send()`) gives the client an HTTP response, not a 101. `injectWS(path, { headers })` rejects with `Unexpected server response: <status>`. The lockfile pins `@fastify/websocket` 11.3.1 and `fastify` 5.12.5 (`package-lock.json:537`, `:3792`); `node_modules` is not installed in this worktree, so behaviour was read from the library docs (Context7 `/fastify/fastify-websocket`), not run. | Context7 `/fastify/fastify-websocket` | **Verified from docs, to confirm** by the first red test. |
| R14 | HTTP Basic credentials in the `wss` URL | The security page describes Basic and Digest auth for TwiML URLs. It does not say whether `wss://user:pass@host/…` is honoured for `<Stream url>`. | security page | **Unknown.** Not relied on; listed under alternatives. |
| R15 | Do Cloud Run revision tags stay reachable at zero traffic? | Yes, by design: a tagged revision is reachable at its own URL (for example `https://green---myservice-abcdef.a.run.app`) "without serving traffic", and the doc says to remove tags you no longer need. Rolling back is `update-traffic --to-revisions REVISION=100`; changing traffic does not drop in-flight requests. | <https://cloud.google.com/run/docs/rollouts-rollbacks-traffic-migration> | **Verified.** So "zero traffic" is not "unreachable": teardown must verify every public URL (section 7.3). |
| R16 | gcloud list and dict flags | A comma separates items; to put commas inside values use an alternate delimiter such as `^:^`. `--set-env-vars` is a dict-type flag. | <https://cloud.google.com/sdk/gcloud/reference/topic/escaping> | **Verified.** The forms list must not use commas, or the script must use an alternate delimiter (section 3.1). |
| R17 | Cloud Run automatic request logs | Platform request logs are written by Cloud Run, outside the application, and are **assumed** to include the request URL (host and query) even for rejected requests. Not read by me; raised by the reviewer. | reviewer note; <https://cloud.google.com/run/docs/logging> | **Assumed.** Handled by policy in section 4.1. |
| R18 | Secondary Auth Token and subaccounts | The security page says to keep using the primary token "until the secondary one has been promoted". It says nothing about a subaccount having its own token or about demoting a promoted token. | security page | Subaccount token and demotion: **assumed, confirm in Twilio docs before use** (section 7.2). |

Side observation, not acted on here: the `stop` message doc says Twilio sends `stop` "when the Stream has stopped or the call has ended" and that for a bidirectional stream the stream stops "when the call ends or when your WebSocket server closes the connection". It still does not say that `stop` precedes the socket close on a hang-up, so ADR 0006's open question is unchanged.

## 2. What exists today (verified, base `d0a5297`)

- `/twilio/stream` is registered with `{ websocket: true }` and no hook: `services/voice-gateway/src/app.ts:20-40`. The only pre-`start` control is a 10 s timer that closes a socket that never sends `start` (`:30-32`).
- The gateway config reads no `TWILIO_*` variable and no public URL: `services/voice-gateway/src/config.ts:121-153`. `server.ts` builds the server from that config (`services/voice-gateway/src/server.ts`).
- Admission is in `onStart` (`services/voice-gateway/src/session.ts:314-345`): live call, `attemptAdmissible`, status, `streams < 3`, media not expired, resident active, consent, stream token in constant time (`tokensMatch`, `:135-139`), non-empty `callSid` equal to the recorded one. A failure logs `rejected media stream` with `residentId` and `callId` and closes the socket.
- Telephony signs and verifies webhooks with `signTwilioWebhook` / `verifyTwilioWebhook` (`services/telephony/src/twilio.ts:132` and `:137`): HMAC-SHA1 base64, `timingSafeEqual` after a length check, params sorted. The webhook URL is built from the **configured** `PUBLIC_BASE_URL`, not a header (`services/telephony/src/app.ts:96`; `config.ts:86`). This plan reuses that approach.
- The TwiML stream URL is `VOICE_STREAM_URL`, validated as `wss:` with trailing slashes stripped (`services/telephony/src/config.ts:72`, `:95`), rendered as `<Stream url="…">` plus `<Parameter>`s for `residentId`, `callId`, `streamToken` and `attemptId` (`services/telephony/src/twilio.ts:100-111`). No query string is built into it.
- The gateway deploy script sets `VOICE_STREAM_URL=wss://${GATEWAY_URL#https://}/twilio/stream` on telephony after deploying (`infra/deploy-voice-gateway.sh:116`), uses `--allow-unauthenticated` with the comment "Twilio cannot send Google credentials" (`:99`, `:106`), and **replaces the whole environment** with `--set-env-vars` (`:108`). It passes no secrets to the gateway. `infra/deploy-telephony.sh:85` **re-derives** `VOICE_STREAM_URL` on every telephony deploy (from `PROJECT_NUMBER` and `GATEWAY_REGION`), and mounts the token as `twilio-auth-token:latest` (`:98`). Telephony gets its secrets with `--set-secrets` (`infra/deploy-telephony.sh:98`) and the notifier script grants `roles/secretmanager.secretAccessor` (`deploy-notifier.sh:57`). **Read only; never run.**
- No `STREAM_SIGNATURE_*`, `PUBLIC_STREAM_URL`, `TWILIO_AUTH_TOKEN_NEXT` or `TEST_DESTINATION*` name exists anywhere in the repo except the provider plan's proposals (grep, **verified**). `.env.example` has no `STREAM`, `PUBLIC` or `TWILIO_AUTH` entries.

## 3. Design

### 3.1 Configuration (all names **proposed**, none exist today)

| Name | Service | Meaning |
| --- | --- | --- |
| `STREAM_SIGNATURE_MODE` | gateway | `off` \| `report` \| `enforce`. Kept from the provider plan (section 5.2). Unset means `off`. **On Cloud Run (`K_SERVICE` set; assumed to be set by the platform, confirm) only `enforce` is accepted**: `off` and `report` make startup fail. They exist for local runs and tests, which set the mode explicitly. |
| `PUBLIC_STREAM_URL` | gateway | The exact URL telephony renders in `<Stream url>`: `wss://<host>/twilio/stream`. Kept from the provider plan. Must be `wss:`, path exactly `/twilio/stream`, no userinfo, no query, no fragment, default port only; trailing slashes stripped exactly as telephony does (`config.ts:72`). |
| `TWILIO_AUTH_TOKEN` | gateway | The **same name** telephony already uses (`config.ts:91`), mounted from Secret Manager at a **pinned secret version**, never `:latest` (section 7.2). |
| `TWILIO_AUTH_TOKEN_NEXT` | gateway | Optional. The secondary token during a rotation (R9), also pinned. |
| `STREAM_SIGNATURE_FORMS` | gateway | The approved candidate forms, separated by **`+`**, for example `wss+wss_slash`. No commas, because gcloud treats a comma as an item separator (R16). **Required in `enforce`.** In the local-only `report` mode an unset list means all eight forms; a set list limits `report` too (one rule for both modes, resolving the earlier §3.3 / T-P disagreement). |

Startup rules (the gateway throws, so a bad revision never receives traffic, which is the safe failure on Cloud Run):

- an unknown mode is an error, and on Cloud Run any mode but `enforce` is an error;
- `report` or `enforce` without `TWILIO_AUTH_TOKEN` or `PUBLIC_STREAM_URL` is an error;
- `enforce` without `STREAM_SIGNATURE_FORMS`, or with an unknown label, is an error;
- `off` logs one startup warning line `stream signature check is off`.

These prove the **shape** of the configuration only. A recognised label, a well-formed but wrong URL, or the wrong Twilio account's token all pass startup and `/health`. Readiness is a separate check (section 3.7).

One source for the URL: telephony's `VOICE_STREAM_URL` is derived in **two** places today, `infra/deploy-voice-gateway.sh:116` and `infra/deploy-telephony.sh:85` (the second rebuilds it from `PROJECT_NUMBER` and `GATEWAY_REGION` and runs on every telephony deploy). Both scripts, and the gateway's `PUBLIC_STREAM_URL`, must come from one shared definition, and section 3.7 verifies they agree.

### 3.2 Environment defaults

| Environment | Mode |
| --- | --- |
| Local tests, `preview:local`, `test-phases/phase3` | `off` by default; `report` or `enforce` set explicitly by tests |
| Any deployed environment (isolated verification project, production) | `enforce` only, from the first revision, with the approved forms. There is no deployed `report` or `off`. |

The **deploy scripts must require an explicit mode** and pass `STREAM_SIGNATURE_MODE`, `PUBLIC_STREAM_URL`, `STREAM_SIGNATURE_FORMS` and pinned secrets. Reason: `--set-env-vars` replaces the whole environment (`deploy-voice-gateway.sh:108`), so a value set by hand is erased by the next deploy. An unset value in the script must fail the script, not default.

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

The signed string is the URL alone (`signTwilioWebhook(token, url, {})`, R4). Evaluate **every** form and both tokens without an early exit, then take the first match, so timing does not reveal which form matched (our own function; note `twilio-node` short-circuits, R6).

**Which forms are evaluated.** `enforce` accepts only the labels in `STREAM_SIGNATURE_FORMS`, which the owner approves explicitly as a bounded set for discovery (section 7) and narrows to the observed label afterwards. To make a failed discovery call informative without admitting anything, a refused upgrade is also evaluated against **all eight** forms for diagnostics only, and the log line carries `diagnostic: [<labels that would have matched>]`. The diagnostic never changes the verdict, which stays reject. This costs one extra HMAC set on a request that is already refused.

### 3.4 Request target and query handling

The raw request target (`req.raw.url`) must equal the configured path exactly, with no query string. Fastify routes `/twilio/stream?x=1` to the same handler, so without this check a valid signature for the bare URL would admit a tampered query. In `enforce`, a request with a query, or any other path form, is rejected (`bad_target`); in `report` it is logged as `bad_target` and not blocked. Trailing-slash paths 404 today because Fastify does not ignore trailing slashes by default (assumed; confirmed by test T-route in section 6). The slash labels exist only because Twilio may sign a slash form while requesting the bare path (R2).

### 3.5 Comparison

Reuse `signTwilioWebhook` and the constant-time rule from `twilio.ts:132` and `:137`, but do not import telephony from the gateway. Move the two pure functions to `packages/cloud` (which the gateway already depends on, `server.ts:4`) and re-export them from `services/telephony/src/twilio.ts`, so existing imports (`services/telephony/test/*`, and `test-phases/phase2` and `phase3` via `services/telephony/dist/twilio.js`) keep working. Header handling:

- accept only a single string header **received as exactly one header line** (`req.raw.rawHeaders` contains one `X-Twilio-Signature`; Node joins repeated lines into one `, `-separated value in `req.headers`, so both the repeated-line and the joined forms are `malformed`); an empty string or a value over 64 characters is `malformed` too (SHA-1 base64 is 28 characters);
- compare as Buffers with a length check first, then `timingSafeEqual`;
- the signature, token, URL and host are never logged.

Why not add the `twilio` package: it is not a dependency today, its `validateRequest` does not cover our forms (R6: a portless `wss` URL is tried as itself and with `:80`, no scheme swap, no slash, and it short-circuits across candidates), it cannot report **which** form matched, and it adds a dependency tree to a Cloud Run image to do one HMAC. A test pins our function to the published vector (R8) instead.

### 3.6 Unknown signature settings

If `X-Twilio-Webhooks-Signature-Settings` is present (R7) the algorithm or key is not the Auth-Token SHA-1 we implement. Treat it as a mismatch with label `settings_header`; `report` logs it, `enforce` rejects. Do not guess an algorithm. This fails closed and shows up in E4 as an observation.

### 3.7 Deployment readiness checks (before any traffic, any scheduler job, any call)

Both deploy paths are in scope: `infra/deploy-voice-gateway.sh` and `infra/deploy-telephony.sh`. **Read-only for now; never run.** Each needs the changes below, reviewed by reading, and a pre-flight that fails closed. A passing startup and `/health` is not readiness.

| # | Check | How |
| --- | --- | --- |
| D1 | The mode is the approved one | The script refuses an unset mode; after deploy, a read-back of the service shows the mode, the forms and the pinned secret version equal the approved values, and `FORCE_LIVE_DROP` unset |
| D2 | The path is exactly `/twilio/stream` | The script parses `PUBLIC_STREAM_URL` and `VOICE_STREAM_URL`, and fails unless the scheme is `wss`, the path is exactly `/twilio/stream`, and there is no query, fragment, userinfo or port |
| D3 | The URL is the target gateway's | Gateway `PUBLIC_STREAM_URL` host equals the deployed gateway service URL; telephony `VOICE_STREAM_URL` equals it **byte for byte**, whichever script set it (`deploy-voice-gateway.sh:116`, `deploy-telephony.sh:85`). A mismatch makes every real signature fail |
| D4 | Endpoint and Twilio account line up | Gateway and telephony mount the **same secret name at the same pinned version** for the token (so one Twilio account signs for both), and for the verification project that secret is the isolated subaccount's token. No secret value is read or printed; the check compares resource names and versions only |
| D5 | The observed form is valid for the target configuration | An offline helper takes the recorded observed label and the target config values, builds the signed string and asserts the label is in `STREAM_SIGNATURE_FORMS` and the path matches. It proves consistency of config with the observation, not Twilio's behaviour |
| D6 | No scheduled traffic until a real call in the target environment matched | Cloud Scheduler jobs for the target stay paused (provider plan G7) until the owner has seen an `accepted:<label>` line from an approved real call in that same environment |
| D7 | Forms parsing survives deployment | `+` separates labels (R16). A script-level test renders the env string for 1, 2 and 8 labels and asserts no value contains a comma and that the rendered `--set-env-vars` splits into the expected keys. If an alternate delimiter such as `^@^` is used instead, the same test covers it. No `gcloud` call is made |
| D8 | Tags and URLs | No revision tags remain, and every public URL for the service is enumerated and accounted for (section 7.3) |

The checklist D1 to D8 is in the PR description for S1; the scripts are never run by this plan.

## 4. Modes and their interaction with ADR 0008 and emergencies

### 4.1 Modes and logging

- **`off`**: today's behaviour. No check, no log line. Local only.
- **`report`**: local and test use only; never deployed (section 3.1 makes a deployed `report` a startup error). The verdict never changes the outcome, including when the verifier throws (`signature: 'error'`).
- **`enforce`**: fails closed. The check runs in an `onRequest` hook scoped to the `/twilio/stream` route (R13), so `/health` is unaffected. Any verdict other than a match against an allowed label, including any exception, a request target with a query, more than one `X-Twilio-Signature` header line, or the settings header, replies `403` before the upgrade: no `VoiceCallSession`, no Firestore read, no Gemini session, no cost reservation, no media handling.

**Logging policy for the whole path.**

- **Server-generated request id only, until admission.** An unadmitted connection is identified by Fastify's `req.id` (server-generated). The `start` message's `residentId`, `callId` and `attemptId` are client-supplied and are **not ids** until admission has bound them to a stored call. So the verdict line and any rejection line before admission carry `reqId` and a label only. The ids are logged only after the admission write succeeds. This also applies to the existing `rejected media stream` line, which today logs client-supplied `residentId` and `callId` (`session.ts:343`, `:382`); the implementation changes it to `reqId` and the reason (a small code change, listed in section 9).
- **Labels, never values.** Never the signature, token, URL, host, query, phone number, Twilio call id, `streamToken` or any `customParameters` value. `hostMatchesConfigured` is a boolean.
- **Application request logs.** `server.ts:82` sets `logger: true`, and Fastify's default request log includes the URL. For the stream route the implementation sets a `req` serializer that logs method and the fixed route name only (no query, no host, no headers), or disables request logging for that route.
- **Cloud Run platform request logs (R17, assumed).** The application cannot change them. Policy: the stream URL carries no secret by design (no query, no tokens; the signature is a header), so the platform log can hold only the public host, the fixed path and whatever an attacker puts in a probe's query string. Platform logs are never copied into evidence or tickets, access is limited to the owner, and the evidence rules of the provider plan (section 7) apply unchanged. The owner confirms in the log viewer, during the approved isolated run, which `httpRequest` fields appear.
- **Tested with synthetic sensitive values** in the request target and in the `start` fields (section 6, T-L).

### 4.2 What a rejected upgrade does to a call (ADR 0008)

What is verified in the repo, and what is not:

1. **Verified.** Telephony reserves attempt N **before** rendering `<Connect>` and counts it (`connection.attempts`, ADR 0008 section 2). A rejected upgrade never sets `connection.admittedId`.
2. **Not documented.** Twilio's error 31920 page says a non-101 answer is a handshake error. It does **not** say what the call does next (R11). Everything below is **conditional on Twilio continuing to the next TwiML and requesting `/twilio/after-stream`**. If Twilio instead ends the call, there is no apology, no retry and no conference from this path, and the plan has no evidence either way. ADR 0008 already assumes continuation for any upgrade failure; this plan does not strengthen that assumption.
3. **If** Twilio requests after-stream, `decideAfterStream` (`services/telephony/src/bridge.ts`) with no emergency and no ending for this attempt falls through to reservation, a never-admitted attempt waits one step (ADR 0008 section 5; test `connectionAttempts.test.ts:188`), and attempts N+1 to `MAX_STREAMS` (3) follow, then the apology and, for a daily check-in, `enqueueCheckInRetry` after `retryDelaySec` (`calls.ts:281-303`). A staff-requested call has no next attempt (`bridge.ts:198`).

So, **if** Twilio continues, a mis-set `enforce` costs per resident per day up to three attempts on one call and then a scheduled retry that rings the senior again. That is a product outage, not a security event.

**Raw rejections stay out of the voice breaker.** The breaker answers whether Gemini Live works (ADR 0006 section 1). A rejected upgrade never reaches the gateway session, so the breaker does not trip, and ADR 0002's intent ("do not dial a call known to fail") is **not met** for this failure. Do not close it by letting rejections trip the breaker: anyone with the public URL could send unsigned upgrades and stop every check-in.

**Rollback decisions use a signal tied to known Twilio calls, not an aggregate count.** An aggregate `stream_upgrade_rejected` count cannot tell an operator whether legitimate calls are failing, because probes and scanners also produce it. The decision signal is per known call: for a call the owner placed, the call record (`connection.attempts` increased while `streams` and `connection.admittedId` did not, `failure.code`) and Twilio's own call status and error for that call (Console, call SID last four characters; a 31920 on that call). The aggregate count is context only.

**The rejection drill is one staff "Call now"**, to a registered test phone in the demo organisation, with `MAX_CONVERSATION_SEC` at its minimum. **Automatic retries are excluded from its approval and its budget**: a staff-requested call has no check-in retry (`bridge.ts:198`), the daily scheduler for the demo organisation is off (ADR 0005 `demo_scheduled_off`), and the Cloud Tasks placement retries for a provider error (`PLACEMENT_RETRIES`, `calls.ts`) are not part of the approved scope; if a second call appears the run stops (section 7 stop conditions).

### 4.3 Emergencies (analysed, conditional)

- **Detection is lost while upgrades are rejected.** Acute-symptom detection and `report_emergency` live in the gateway session (`AcuteSymptomWatcher`, `session.ts`). No stream means nothing listens to the senior. This is unconditional and equals a gateway outage today.
- **An emergency already raised on the call** is bridged by `decideAfterStream`, which checks `c.emergency` first (`bridge.ts`, ADR 0008 section 5 step 1), **only if `/twilio/after-stream` is reached**. Whether Twilio reaches it after a refused upgrade is not documented (R11). So the claim "an existing emergency still bridges when a later upgrade is rejected" is **conditional**, and the plan does not rely on it.
- **Separately triggered work is outside the gateway check.** The emergency transfer task (`EMERGENCY_TRANSFER_PATH`), the alert legs and their `/twilio/leg-status` callbacks, and the notifier outbox go through telephony and the notifier, never through `/twilio/stream`. If a transfer task was already queued, signature enforcement cannot stop it.
- **Mode changes affect new upgrades only.** Cloud Run does not drop in-flight requests on a traffic change (R15), so sockets already open on the old revision continue. 
- **Emergency escalation is never blocked by the spend cap** (AGENTS.md). Signature enforcement is not a cost guard, and this plan adds no check on the emergency transfer path.
- Test coverage: an after-stream decision for a call with `emergency` set and a never-admitted attempt returns the conference (section 6, T-E). That test proves the repo logic, not Twilio's behaviour.

## 5. Why the signature is not enough, and what else stays

The signature is constant per (URL, token) (section 0, item 2). Anyone who captures one valid handshake header can replay it for as long as the token is unchanged. It proves "built by Twilio or by someone holding the token for this URL". It does not bind a call, an attempt or a time.

Therefore:

- It is **additive**. The stream token (constant-time), `callSid`, attempt id, call status, stream cap, consent and resident checks stay exactly as they are (ADR 0006 sections 2 and 3, ADR 0008 section 4).
- **What the existing admission does and does not give**, read from `session.ts:157-160` and `:355-377` (**verified**):
  - A call with a `connection` admits only its `currentId`, and only once (`admittedId !== attemptId`), so replaying the **original valid `start`** after the first admission is refused. The claim is made in the same store write as the slot (`:355`).
  - `callSid` is compared only when the call already has a `providerCallId` (`:372`). Before the status webhook binds one, the first valid `start` binds **any non-empty `callSid`** (`:380`). So at first bind `callSid` adds no independent protection beyond the token and attempt checks; this is a property of today's code, recorded here, not changed by this plan.
  - A **legacy call** (no `connection`) admits only a `start` that names **no** attempt (`attemptAdmissible`, `:157-160`). The stream token is still required.
- What the signature adds: unauthenticated clients can no longer open sockets that hold one of the 20 concurrent slots per instance for up to 10 s each, trigger the Firestore reads in `onStart`, or probe tokens without first passing a cheap HMAC gate. Because an unsigned upgrade is **rejected before any of that**, this is exactly why no deployed phase may accept unsigned upgrades (section 7).

## 6. Tests (written first, public interfaces, mocked, no network)

Public interfaces under test: the new `streamSignature.ts` exports (`readStreamSignatureConfig`, `streamSignatureForms`, `verifyStreamHandshake`), `createGatewayServer({...deps, streamSignature})` driven with `app.injectWS(path, { headers })`, `VoiceCallSession` logging, and the moved `signTwilioWebhook` / `verifyTwilioWebhook`. Tests live in `services/voice-gateway/test/streamSignature.test.ts` (new), `app.test.ts` and `session.test.ts` (extend), `packages/cloud/test/twilioSignature.test.ts` (new), `services/telephony/test/twilio.test.ts` (re-export). Mocked Twilio means a helper that signs with the same function; **that proves consistency, not Twilio's behaviour** (the point ADR 0006 section 3 makes). The published vector (R8) is an independent check of the algorithm; the isolated real call is the only evidence for the URL form.

Confirm each new test **fails first** (AGENTS.md section 5).

**Spies (apply to every enforce-reject test).** Spy directly on: `store.getCall`, `store.getResident`, `store.updateCall` (and any other store method the session calls), `VoiceCallSession` construction, `live.connect` (Gemini), and the budget or cost-reservation function the session calls. Assert **zero calls** on a rejected upgrade. An unchanged call record alone does not prove a read did not happen.

**Config (T-C)**
- unknown mode throws; with `K_SERVICE` set, `off` and `report` throw; `report`/`enforce` without token or URL throws; `enforce` without `STREAM_SIGNATURE_FORMS` throws; unknown label throws;
- `PUBLIC_STREAM_URL` must be `wss:`, path exactly `/twilio/stream`, no query, fragment, userinfo or non-default port; trailing slashes stripped as telephony does;
- `STREAM_SIGNATURE_FORMS` parses `+`-separated labels and rejects commas and empty entries;
- `off` ignores token and URL; unset equals `off`; error messages never echo a token.

**Signature primitive (T-S, in `packages/cloud`)**
- the published vector (R8) signs to `L/OH5YylLD5NRKLltdqwSvS0BnU=`;
- wrong token, changed URL, missing, empty or different-length header return false without throwing; telephony still exports both names.

**Positive (T-P)**
- for each of the eight labels, a header signed over that form is accepted when the label is listed in `STREAM_SIGNATURE_FORMS`, and logs `accepted:<label>`;
- a form **not listed** is rejected in `enforce` even with a valid signature, and is limited the same way in local `report` (one rule); an **unset** list means all eight only in local `report`;
- a refused upgrade whose signature matches an unlisted form logs `diagnostic: [<label>]` and is still refused;
- a header signed with `TWILIO_AUTH_TOKEN_NEXT` is accepted with `tokenSlot: 'next'`.

**Header and request-target cases (T-N)**, each: `injectWS` rejects `Unexpected server response: 403`, and the spies in the Spies paragraph show zero calls
- header missing, empty, 64+ characters; a wrong signature; the wrong host; the wrong path;
- **duplicate headers, two ways:** two separate `X-Twilio-Signature` lines on the wire (checked through `req.raw.rawHeaders`) are `malformed`, and a single joined value `"<valid>, <valid>"` is `malformed`; in both cases a valid signature in one of them does not rescue the request;
- a tampered query: `/twilio/stream?x=1` with a signature valid for the bare URL is `bad_target`; a signature over a URL that includes the query is not accepted for the bare URL;
- `X-Twilio-Webhooks-Signature-Settings` present is `settings_header`; a SHA-256 signature is a mismatch.

**Host independence (T-H)**
- one valid header gives the **same verdict** whatever `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto` or `Forwarded` values the request carries (accepted with all of them changed; rejected the same way when the header is wrong). `hostMatchesConfigured` changes, the verdict does not.

**Replay (T-R)**
- a valid signature replayed on a second connection **passes** the signature check (the constant-signature property, in the test name), and the replayed handshake then followed by a `start` with a wrong stream token, a different `attemptId` or a different `callSid` is refused by admission, nothing written;
- **same-attempt replay:** admit attempt A with its valid `start`, then open a new connection with a valid signature and the **identical original `start`**: admission refuses it (`admittedId === attemptId`), `streams` stays 1, no second Gemini session;
- **first-bind:** with no `providerCallId` stored, the first valid `start` binds the `callSid` it names, and a later `start` with a different `callSid` is refused (documents section 5);
- **legacy:** a call with no `connection` admits a `start` with no `attemptId` and refuses one that names an attempt.

**Fail closed (T-F)**
- `enforce` plus a verifier that throws: rejected, spies at zero;
- `enforce` plus a token missing at runtime (test seam): rejected;
- `/health` and `/healthz` still answer in `enforce`; no `VoiceCallSession` is constructed and no 10 s start timer is armed for a rejected upgrade.

**Report never blocks (T-B, local mode)**
- `report` with no header, wrong header, malformed header, `bad_target` and a throwing verifier: the upgrade succeeds, admission proceeds normally, the verdict line carries `reqId` and the label;
- `off` produces no verdict log.

**Logging (T-L)**
- a capturing logger records **everything** the gateway and Fastify emit (including request logs). Send a request target with `?token=SECRET_Q&callSid=CA_SECRET_Q`, an `X-Twilio-Signature` of `SIG_SECRET`, and `start` fields with synthetic `residentId`, `callId`, `attemptId` and `streamToken` values (`SECRET_RES`, `SECRET_CALL`, `SECRET_ATT`, `SECRET_TOK`). Assert none of those strings, the configured URL, the host or a phone number appears in any line;
- before admission, lines carry only `reqId`, a label and a reason; after a successful admission the line may carry the now-bound ids; a rejected admission logs `reqId` and the reason, not the client-supplied ids (changes `session.ts:343`, `:382`).

**Token cutover (T-K)**
- with primary and next configured, signatures from both are accepted; after the cutover configuration (the new token as primary, the old removed), a header signed with the **old** token is rejected, and so is a header signed with the previous primary when it is neither primary nor next.

**Emergency and attempts (T-E, telephony)**
- a call with `emergency` set and a never-admitted attempt: after-stream returns the conference (add only if not already pinned); proves repo logic only;
- a never-admitted attempt, no emergency, below the cap reserves the next attempt; at the cap, apology and one retry task for a daily check-in and none for a staff call (`connectionAttempts.test.ts:40`; confirm coverage).

**Deploy scripts (T-D)**: there is no harness for `infra/*.sh`. Add a pure shell-rendering test (no `gcloud`) per section 3.7 D2, D3 and D7 where the render functions can be exercised, and review the rest against D1 to D8 by reading.

## 7. Rollout (fail-closed from the first public byte)

**Rule:** no phase runs with unsigned upgrades accepted on a reachable endpoint. Every deployed revision is `enforce`. `report` is local and test only. Each step needs its own owner approval; approval of one is not approval of the next. **Each revision change, each probe and each call is a separate approval.** All cloud work is in an **isolated non-production project** (provider plan G2) and uses an **isolated Twilio account or subaccount** with its own token (section 7.2). Nothing below has been run.

| Step | What | Approval |
| --- | --- | --- |
| S0 | Implement section 9 test-first on a branch; `npm run check`, `npm run build`, independent review (AGENTS.md section 6, provider plan G10). No provider touched. | Plan approval (AGENTS.md section 2); review |
| S1 | Read the changed `deploy-voice-gateway.sh` and `deploy-telephony.sh` against checklist D1 to D8. Do not run them. | Reviewer |
| E1 | **Approve the candidate set.** The owner names the bounded forms to try first (suggested: `wss` and `wss_slash`; the `https` and `:443` forms only by a further approval). No deploy. | **REQUIRES SEPARATE OWNER APPROVAL** (the list) |
| E2 | Deploy the isolated gateway revision with `STREAM_SIGNATURE_MODE=enforce` and the approved forms, token pinned from the isolated Twilio account's secret, `--max-instances` low, `FORCE_LIVE_DROP` unset, and telephony pointed at it. The D1 to D8 pre-flight must pass first; scheduler jobs stay paused. Because this revision is already `enforce`, an unsigned upgrade is refused before any store read. | **REQUIRES SEPARATE OWNER APPROVAL** (deploy, secret mount at a pinned version, IAM grant, public endpoint) |
| E3 | **One** staff "Call now" to a registered test phone in the demo organisation, `MAX_CONVERSATION_SEC` at its minimum (90 s, `config.ts` bounds 90 to 900). Retries are excluded from the approval and budget (section 4.2). | **REQUIRES SEPARATE OWNER APPROVAL.** Counts against the proposed USD 5 budget. Per-call cost is **not estimated here**; confirm against current price lists and the owner's caps. |
| E4 | Read the evidence for that one call. If it connected, the log line `accepted:<label>` names the form Twilio signs. If it was refused, the refusal line's `diagnostic` lists which of the eight forms would have matched, and the call record shows attempts used without admission. Either way nothing unsigned was ever accepted. If no label matched even in the diagnostic, **do not widen blindly**: investigate (token or account mismatch, URL, docs) and treat any new set as a new E1. | Owner reads the result |
| E5 | **Narrow** `STREAM_SIGNATURE_FORMS` to the one observed label (add its twin only if E4 showed it). This is a revision change. Re-run the pre-flight D5 against the new config. | **REQUIRES SEPARATE OWNER APPROVAL** (revision change) |
| E6 | **Negative probes and the rejection drill, one approval each.** (a) one local `ws` client to the deployed isolated service with no header, then (b) a wrong header: both must be refused (403). (c) **C2 drill:** one staff "Call now" against a revision deliberately configured with a form set that excludes the observed label, to see what Twilio does after a refused upgrade (R11). Per-call evidence only (section 4.2); retries excluded. If (c) is not approved, C2 stays an assumption and the rollback path is the only protection. | **REQUIRES SEPARATE OWNER APPROVAL** for each of (a), (b), (c) |
| E7 | One confirming real call on the narrowed config, and the cutover drill of section 7.2 in the isolated Twilio account. | **REQUIRES SEPARATE OWNER APPROVAL** (call; revision changes) |
| E8 | **Rollback drill** (section 7.3) before any production step. | **REQUIRES SEPARATE OWNER APPROVAL** |
| E9 | Production: a separate decision (open question Q1), always `enforce`, with the observed form, pinned secrets, D1 to D8 passed, scheduler paused until a real call in production matched (D6), and a written rollback. | **REQUIRES SEPARATE OWNER APPROVAL** |

Real calls in this plan: E3, E6(c) if approved, E7, so at most three, each to registered test phones only. Local probes place no call but touch a deployed service, so each needs its own approval.

**Stop conditions:** any unsigned upgrade accepted; a second call or a call to an unregistered number; a call (not the aggregate) that fails to connect after a narrowing or cutover (roll back at once); a signature, token or URL appearing in any application log (rotate the token, record only that it happened); spend above the approved limit; the owner says stop.

**Evidence to keep (provider plan section 7):** the matched label, counts, status codes, call-record fields, last four characters of ids. Never the signature, token, URL, host, number or call SID, and never platform request logs.

### 7.1 No public endpoint accepts unsigned upgrades

Today's gateway is public by necessity: **Cloud Run IAM cannot be used**, because Twilio cannot send Google credentials (`infra/deploy-voice-gateway.sh:99`; provider plan section 0, item 3). Do not turn IAM on to "fix" exposure; Twilio would then fail to connect. R10 rules out an IP allowlist as the documented control. Unlike the first draft, this plan has **no time-boxed report window**: such a window would let an unsigned connection hold a WebSocket slot and reach the store reads in `onStart`, and "synthetic data" and a time limit only reduce the impact.

Must be true before **any** public gateway URL exists (record each):

1. the signature code is merged, reviewed (S0) and the first deployed revision is `enforce` with an owner-approved forms list;
2. the project is isolated non-production, with synthetic data, a demo organisation and a dedicated Twilio account or subaccount (G2, G3, section 7.2); no real resident, number or address;
3. the token secret is pinned, scoped to the gateway's service account (section 7.2), and D1 to D8 passed;
4. `--max-instances` is low, `FORCE_LIVE_DROP` is unset and checked, spend caps and budget alert are active (G6), scheduler jobs are paused;
5. the local negative admission tests pass at the deployed commit (provider plan 5.4, item 4);
6. a written rollback and teardown exist (section 7.3), and no production traffic points at it;
7. owner approval for that deploy names the project, service and revision.

### 7.2 Token cutover (coordinated)

- **Pin, do not float.** Mount the token with an explicit version (`twilio-auth-token:<N>`), never `:latest`. With `:latest`, old and newly started Cloud Run instances can hold different values, and telephony validates against one token (`config.ts:91`). Telephony's current `:latest` (`deploy-telephony.sh:98`) is pinned in the same change.
- **Scope access.** Grant the gateway's runtime service account `secretAccessor` on **that one secret**, not project-wide (the notifier script grants a secret-level binding, `deploy-notifier.sh:57`; read the scope before reuse).
- **Isolated Twilio account.** Verification uses a dedicated account or subaccount, so a verification token never signs production traffic (R18: **assumed**, confirm in Twilio docs).
- **Procedure (isolated account first, never production-first):**
  1. Create the secondary token in Twilio; add it as a new secret version (R9).
  2. Deploy the gateway with `TWILIO_AUTH_TOKEN`=old (pinned) and `TWILIO_AUTH_TOKEN_NEXT`=new (pinned). Telephony still uses old. Both signers still work.
  3. **Telephony coordination is a precondition:** telephony accepts only one token, and Twilio signs webhooks with the primary until promotion. Before promotion telephony must be able to verify with both, or be redeployed with the new token in the same window. Until telephony supports two tokens (Q5), a production rotation is not planned. In the isolated account the owner accepts a short webhook gap.
  4. Promote the secondary in Twilio. The gateway accepts the new token via `NEXT`.
  5. Redeploy telephony with the new pinned version.
  6. **Remove the old verifier key**: redeploy the gateway with the new token as primary and no `NEXT`, pinned. Test T-K: a header signed with the old token is rejected.
  7. Disable the old secret version after the drain.
- **Rollback:** keep the old version enabled until step 6 is confirmed by a real call; to roll back before step 6, redeploy with old as primary. Whether Twilio can demote a promoted token is **not documented here** (R18); do not assume it, and treat step 4 as one-way.

### 7.3 Rollback, withdrawal and teardown

- **Rollback means returning to a known-good secured revision.** Shift traffic to the previous `enforce` revision (`gcloud run services update-traffic SERVICE --to-revisions REVISION=100`, R15; **not run here**). Never roll back to an unsigned or `report` revision; none is ever deployed. The deploy script replaces the environment, so a hand edit is only a stopgap.
- **Or withdraw the endpoint.** Unset `VOICE_STREAM_URL` on telephony (it then plays the test message and bridges no stream, `twilio.ts` renders without `streamUrl`) and delete the gateway service. Each is a revision or deletion needing its own approval.
- **Teardown is verified at every public URL.** Because a tagged revision stays reachable at zero traffic (R15), list every URL the service answers on: the service URL, **every revision tag URL**, and any custom domain. Remove tags (`update-traffic --remove-tags`), then confirm each URL no longer reaches a gateway (a 404 or no route) from the owner's shell. Record the list and the result. Rolling back never touches Firestore.

## 8. Destination allowlist for `test-phases/*`

### 8.1 Gap (verified at `d0a5297`)

ADR 0005's `isTargetAddressPermitted` / `isSandboxOrg` (`packages/store/src/accounts.ts:85-103`) are never imported by `test-phases` (grep: zero hits for `isTargetAddressPermitted`, `isSandboxOrg`, `demo` allowlist, **verified**). `TEST_CALL_TO` is read from the gitignored env file and dialled directly at **four** sites:

| Script | Read `TEST_CALL_TO` | Dial site | What it dials |
| --- | --- | --- | --- |
| `phase1-ring-test.mjs` | `:78` (E.164 and not equal to `from` only, `:79-86`) | `:131` `To: config.to` then `fetch` at `:139` (`--minimal` and `--demo-url` branch, `:128-139`) | Twilio REST |
| `phase1-ring-test.mjs` | same | `:167-168` `client.placeCall({ to: config.to … })` (default branch) | the real `TwilioVoiceClient` |
| `phase2-webhook-test.mjs` | `:98` (format, `from !== to`, `:100-101`) | `:183` `To: cfg.to` then `fetch` at `:197` inside `placePhase2Call` | Twilio REST |
| `phase3-voice-test.mjs` | `:117` (format, `from !== to`, `:135-136`) | `:696` `To: cfg.to` then `fetch` at `:697` inside `POST /api/dial` (`:620`) | Twilio REST |

Phase 3 also puts `cfg.to` in the in-memory resident's `phone` (`:650`), but it uses `MemoryStore` and a local emergency stand-in, so no other number is dialled (provider plan section 0, item 2). Mitigating, **verified**: the two local servers refuse `/api/dial` unless the request is direct localhost (phase 2 `:260-266`, enforced at `:527`; phase 3 `:455-461`, `guardLocal` `:518-522`, `:621`), so a visitor through the public tunnel cannot trigger a dial. The remaining risk is the operator's own typo or stale value.

### 8.2 Proposed minimal change (plan only)

1. **The guard lives inside `test-phases`, not in `packages/store`.** A new pure module `test-phases/lib/destinationGuard.mjs` (with a `.d.mts` type file) exports `parseAllowlist(raw)` and `guardedDial(to, allowlist, dial)`. It reads no environment and has no import-time side effects. A missing, empty or malformed allowlist, a non-E.164 `to`, or a `to` not in the list **refuses to dial** (throws before `dial` is called). Entries are compared as exact E.164 strings after trimming; duplicates are harmless; no org object is involved, so the `isTargetAddressPermitted` fail-open for an org without `demo` (`accounts.ts:99-103`) cannot occur.
2. **`guardedDial` is the dial boundary.** The scripts call `guardedDial(config.to, allowlist, (checkedTo) => <the fetch or placeCall, using checkedTo>)`. The destination that was checked is, by construction, the one handed to the provider call. Each of the four sites uses it; the config-load check stays for early failure.
3. **A new gitignored variable**, `TEST_DESTINATION_ALLOWLIST` (**proposed**, comma-separated E.164; it is read from the scripts' own env file, never through gcloud), documented in `test-phases/phase1.env.example` and `test-phases/README.md`.
4. **State what it is.** The list is in the same gitignored file as `TEST_CALL_TO`, so it is **self-attested**: it catches a typo, a stale or copied number, not a deliberate choice. It does not read the registered destinations in Firestore and does not prove consent. **Registration and consent still require the owner's verification** (provider plan G3, G4; ADR 0005 `consentedAt`, `holder`).
5. **Tests in a workspace that Vitest discovers.** `test-phases` is not a workspace, and Vitest includes only `packages/*/test`, `services/*/test` and `apps/*/test` (`vitest.config.ts:13`). The tests live in `services/telephony/test/testPhasesDestination.test.ts` and import `../../../test-phases/lib/destinationGuard.mjs`. Whether the typecheck accepts a `.mjs` import (a `.d.mts` sibling, or `allowJs`) must be confirmed by the first failing test; it is a stated implementation risk.
6. **Behaviour tests at the dial boundary, preferred over a source scan.** With a mock `dial` function: allowed `to` calls `dial` once with exactly that `to`; refused `to` never calls `dial`; the value passed to `dial` is the checked one even if the caller mutates its variable afterwards; empty, undefined, whitespace-only and malformed lists refuse; a non-E.164 `to` refuses. Plus a **mocked fetch/placeCall test** that drives the same wrapper with the exact shapes of the three scripts (`URLSearchParams` `To`, and `placeCall({to})`). A **source scan** (each script imports the guard and each `Calls.json` or `placeCall` call is inside a `guardedDial` callback) stays only as a secondary tripwire, since a scan alone can pass when the guard sits in a different branch from the dial.

### 8.3 Files and tests for the allowlist change

Files: `test-phases/lib/destinationGuard.mjs`, `test-phases/lib/destinationGuard.d.mts`, `test-phases/phase1-ring-test.mjs`, `phase2-webhook-test.mjs`, `phase3-voice-test.mjs`, `test-phases/phase1.env.example`, `test-phases/README.md`. **No change to `packages/store`.**
Tests: `services/telephony/test/testPhasesDestination.test.ts` (item 6). No test places a call. Docs: `test-phases/README.md`, provider plan section 0 item 1 (note the closure). No phase script is run to verify it.

## 9. Files to change (implementation, later; not part of this plan)

| File | Change |
| --- | --- |
| `packages/cloud/src/twilioSignature.ts` (new), `packages/cloud/src/index.ts` | `signTwilioWebhook`, `verifyTwilioWebhook` moved here |
| `services/telephony/src/twilio.ts` | re-export both so existing imports and `test-phases` keep working |
| `services/voice-gateway/src/streamSignature.ts` (new) | config reader, forms, `verifyStreamHandshake` (pure), diagnostics |
| `services/voice-gateway/src/config.ts` | read the five names, startup rules (including the `K_SERVICE` rule) |
| `services/voice-gateway/src/app.ts` | scoped `onRequest` hook; hold the verdict; route-specific `req` serializer |
| `services/voice-gateway/src/session.ts` | verdict logged by `reqId`; ids only after admission; change the two `rejected media stream` lines (`:343`, `:382`) |
| `services/voice-gateway/src/server.ts` | pass the config through; request-log settings (`:82`) |
| `infra/deploy-voice-gateway.sh` | explicit mode, forms (`+` separated), URL from one shared definition, pinned `--set-secrets`, secret-level accessor grant, D1 to D8 (**read-only until approved; never run**) |
| `infra/deploy-telephony.sh` | the same shared `VOICE_STREAM_URL` definition (`:85`), pinned token version (`:98`), D3 agreement check (**read-only; never run**) |
| `infra/` shared helper (new) | one definition of the stream URL and the forms rendering used by both scripts |
| `.env.example`, `README.md` | the new names, the rollout state |
| `docs/adr/0009-…` | Proposed to Accepted after the owner decides |
| allowlist files | section 8.3 |
| **On acceptance** | a supersede note in `docs/adr/0006-…` section 3, and ADR 0009 added to the `AGENTS.md` docs table |

## 10. Risks

| Risk | Severity | Mitigation |
| --- | --- | --- |
| The signed URL form is none of the approved forms | Medium (one refused discovery call) | Fail-closed discovery; diagnostic labels on refusal; widening is a new approval |
| A correct but unobserved Cloud Run host variant (two `run.app` URL shapes exist; the scripts use the project-number form) | Medium | One shared URL definition; D3; `hostMatchesConfigured` |
| Mis-set `enforce` is a product outage; breaker does not trip | High | Isolated first, rollback drill, per-call signals (section 4.2), Q3 |
| No emergency detection while rejecting; the existing-emergency path depends on Twilio continuing to after-stream | High | Conditional statements in 4.3; rollback to a secured revision; Twilio behaviour observed once (C2) |
| Constant signature is replayable | Medium | Additive only; admission checks stay (section 5); per-attempt path listed |
| First-bind `callSid` adds no independent check | Low (existing) | Documented; test pins it |
| Deploy script erases the mode or drifts the URL between two scripts | High | Explicit mode, shared definition, D1 to D3 |
| Token `:latest` lets instances differ; telephony takes one token | High | Pinned versions, coordinated cutover, Q5 before any production rotation |
| Platform request logs hold the host and any probe query | Low to Medium | Policy in 4.1; no secret in the URL by design |
| A revision tag stays reachable at zero traffic | Medium | Teardown enumerates every URL (7.3) |
| `.mjs` import in a typechecked test | Low | Confirm with the first failing test; `.d.mts` |
| Mocked tests share the signing function with the code | Medium | Published vector R8; the real call is the only true evidence |

## 11. Estimate

Implementation and tests: about 1.5 to 2 engineer-days (new module and hook about half a day, the package move and re-export about a quarter, session logging and the deploy script about half, tests about a day with the capturing logger and the injectWS cases). Independent review: half a day. The allowlist change: about half a day. Live steps E1 to E9 are calendar-bound by owner approvals and cost real calls and a small Cloud Run spend; not estimated here.

## 12. Acceptance criteria

- All section 6 tests exist, failed before the change, and pass; `npm run check` and `npm run build` pass; no test needs network or credentials.
- `off` changes no behaviour; `report` (local only) never changes an outcome, including on a verifier error; `enforce` rejects before any session, store read, Gemini session, cost reservation or media handling (spies at zero), and fails closed on any error.
- On Cloud Run only `enforce` starts. No deployed revision ever accepts an unsigned upgrade.
- Logs carry `reqId`, labels and, only after admission, bound ids; the capturing-logger test proves no synthetic secret appears anywhere.
- `enforce` cannot start without a token, a configured URL and a named forms list; both deploy scripts cannot run without an explicit mode, share one URL definition, pin the secret version, and pass D1 to D8.
- The stream token, call id, attempt, status, cap and consent checks are unchanged and still tested, including same-attempt replay, first-bind and legacy cases.
- After E4, the observed form is recorded in ADR 0009 and the owner moves the status from Proposed to Accepted.
- The cutover test T-K passes and the isolated-account drill was run once.
- Teardown of every public URL, tags included, is verified and recorded.
- `test-phases/*` refuse to dial a number not in `TEST_DESTINATION_ALLOWLIST` at each of the four sites through `guardedDial`, with boundary tests that include the empty-list case.
- Independent review recorded (AGENTS.md section 6); README and the provider plan reflect the real state.

## 13. Alternatives considered

- **A time-boxed `report` window on a deployed endpoint** (the first draft): rejected. It lets an unsigned connection hold a socket slot and trigger the store reads before admission. Discovery is instead fail-closed against an approved candidate set, with diagnostic labels on refusal.
- **Per-attempt URL path** (`/twilio/stream/<attemptId>`): Twilio signs the whole URL, so the signature would bind to one attempt. It changes the TwiML and the route, and Cloud Run logs would carry the attempt id. Deferred until the constant-signature gate is observed working; it does not remove the need for the stream token.
- **Credentials in the `wss` URL** (R14): not documented for `<Stream>`. Not relied on.
- **IP allowlisting or Cloud Armor**: Twilio documents "any public IP" (R10); a load balancer is its own design.
- **Use the `twilio` package**: section 3.5.
- **Trust `Host` and `X-Forwarded-*`**: rejected; the configured URL is sufficient.
- **Enforce straight away with one guessed form**: rejected as in ADR 0006; the bounded approved set plus diagnostics is the safe version.
- **Let rejections trip the voice breaker**: lets anyone with the public URL stop all check-ins.
- **Aggregate rejection count as the rollback trigger**: cannot separate legitimate failures from probes.
- **A short-lived token in the stream parameters**: a separate hardening of the existing token check.
- **Guard in `packages/store`**: rejected; the guard is a harness concern and stays inside `test-phases`.

## 14. Open questions for the owner (revision 2)

Merged with the earlier seven; resolved ones are dropped (the report window question and the throwaway-project question are answered by the revised rollout, which is isolated and `enforce`-only).

- **Q1.** First production deploy: `enforce` with the form observed in isolation, always (the only option now that no `report` is deployed). Do you also want an additional real-call confirmation in production before scheduler jobs are enabled (D6 assumes yes)?
- **Q2.** Budget: is the proposed USD 5 enough for the real calls in section 7 (E3, E6c, E7: at most three) plus a small isolated Cloud Run run? Per-call cost is not estimated here.
- **Q3.** Do you want a telephony-side signal for "attempts reserved but never admitted" (alert, not a breaker input), given the breaker will not and should not trip on rejected upgrades? It is a larger change in ADR 0002/0008 territory.
- **Q4.** Add `<Stream statusCallback>` so Twilio reports `stream-error` text for C2 and 31920? It is a telephony TwiML change and a new signed route.
- **Q5.** Should telephony webhooks also accept a second token? This is now a **precondition** for any production Auth Token rotation (section 7.2).
- **Q6.** Is a self-attested `TEST_DESTINATION_ALLOWLIST` acceptable, with registration verified by you separately, or should the scripts read the isolated project's registered destinations (needs credentials and approval)?
- **Q7 (new).** Approve the first candidate set for E1: `wss` and `wss_slash` only, with `https` and `:443` forms added by a later approval?
- **Q8 (new).** Is a dedicated Twilio subaccount for verification available, with its own token (assumed, R18)? If not, which isolation do you accept?
- **Q9 (new).** Is the rejection drill (C2) worth one extra staff "Call now", or do you accept leaving Twilio's behaviour after a refused upgrade as an assumption protected only by rollback?
- **Q10 (new).** May `server.ts` request logging for the stream route be reduced to method and route name, and do you accept the platform-log policy in section 4.1 (host and probe queries may appear in Cloud Run request logs)?
