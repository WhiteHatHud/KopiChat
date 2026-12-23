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
| R17 | Cloud Run automatic request logs | Platform request logs are written by Cloud Run, outside the application. Cloud Logging's `HttpRequest` fields include `requestUrl`, which holds the host, path and query. Which fields appear for a **rejected upgrade** specifically is not documented. | <https://cloud.google.com/logging/docs/reference/v2/rest/v2/LogEntry#HttpRequest>, <https://cloud.google.com/run/docs/logging> (reviewer-verified) | `requestUrl` contents: **verified.** Fields on a rejected upgrade: **owner observation** (section 4.1). |
| R18 | Secondary Auth Token, promotion, subaccounts | Promoting the secondary token "instantly and automatically removes your old existing primary Auth Token"; afterwards requests using the old token fail with 401 / error 20003. Twilio signs webhooks with the **primary** token, so code validating with the old token starts rejecting valid requests after promotion. API keys are not affected by token rotation for REST requests. The page says nothing about demoting. Subaccounts have unique Auth Tokens (reviewer-verified); how a subaccount's number signs webhooks is not documented. | <https://help.twilio.com/articles/223136027-Auth-Tokens-and-How-to-Change-Them> (read 2026-12-22) | Immediate removal and signing with the primary: **verified.** No demotion: **not documented, do not assume.** Subaccount signing behaviour: **owner observation.** |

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
| `STREAM_SIGNATURE_MODE` | gateway | `off` \| `report` \| `enforce`. Kept from the provider plan (section 5.2). Unset means `off`. **On Cloud Run (`K_SERVICE` set; **verified** by the Cloud Run container contract, <https://cloud.google.com/run/docs/container-contract>, per the reviewer) only `enforce` is accepted**: `off` and `report` make startup fail. They exist for local runs and tests, which set the mode explicitly. |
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

### 3.7 Deployment readiness gates

Both deploy paths are in scope: `infra/deploy-voice-gateway.sh` and `infra/deploy-telephony.sh`. **Read-only for now; never run.** A passing startup and `/health` is not readiness. The checks are split into three gates by **when they can be evaluated**, because some need a deployed revision and some need an observation.

**Gate A: pre-deploy preflight** (offline reading, or one read-only account check; must pass before a deploy is approved)

| # | Check | How |
| --- | --- | --- |
| A1 | Mode, forms and secret versions are the approved ones | The script refuses an unset mode; the rendered deploy command shows `enforce`, the approved forms and **pinned** secret versions, and no `FORCE_LIVE_DROP` |
| A2 | Path is exactly `/twilio/stream` | The script parses `PUBLIC_STREAM_URL` and `VOICE_STREAM_URL`; it fails unless scheme `wss`, path exactly `/twilio/stream`, no query, fragment, userinfo or port |
| A3 | One URL definition | Gateway `PUBLIC_STREAM_URL` and telephony `VOICE_STREAM_URL` render **byte for byte** equal from the shared definition used by both scripts (`deploy-voice-gateway.sh:116`, `deploy-telephony.sh:85`) |
| A4 | The signing secret belongs to the same Twilio account as the Account SID and dialling credentials | See "How A4 is checked" below |
| A5 | Forms parsing survives deployment | `+` separates labels (R16). A script-level test renders the env string for 1, 2 and 8 labels, asserts no value contains a comma and that `--set-env-vars` splits into the expected keys (or covers the `^@^` alternate delimiter). No `gcloud` call |

**How A4 is checked without printing secrets.** Mounting the same secret name at the same pinned version in both services proves only that both mount the **same value**, not that the value is the right account's. The check is two read-only Twilio REST reads the owner runs on their own shell (real credentials, so it **REQUIRES SEPARATE OWNER APPROVAL**). **A Twilio Standard API key cannot be used for either read:** the key types page says Standard keys have access to everything except the Accounts (`/Accounts`) and Keys (`/Accounts/{SID}/Keys`, `/v1/Keys`) resources, which need a Main key or the Account SID and Auth Token ([key types](https://www.twilio.com/docs/iam/api-keys/key-resource-v1#types-of-keys), **verified**; account fetch: [Account resource](https://www.twilio.com/docs/iam/api/account#fetch-an-account-resource)). A 401 on those resources with a Standard key therefore proves nothing about the account, so a Standard key is never the credential of this check.
1. **Signing token belongs to the account (A4a).** Fetch `GET /2010-04-01/Accounts/{TWILIO_ACCOUNT_SID}.json` authenticated with the Account SID and the pinned auth token. Expected: HTTP 200 and a returned `sid` equal to `TWILIO_ACCOUNT_SID` (printed only as a match boolean).
2. **The exact dialling key belongs to that account (A4b), by account-scoped key inventory.** Using the **same** Account SID and token credentials (not the key being proved), fetch that key under the account: `GET /2010-04-01/Accounts/{TWILIO_ACCOUNT_SID}/Keys/{TWILIO_API_KEY_SID}.json` (Key resource v2010, [page](https://www.twilio.com/docs/iam/api-keys/key-resource-v2010); that the endpoint accepts Account SID and token is **verified** from the v1 page's Main-key note, the exact v2010 path shape is **assumed**, confirm on the page before the owner runs it). Expected: HTTP 200 and a returned `sid` equal to the dialling key SID (match boolean only). Alternative if the v2010 path is not as assumed: `GET https://iam.twilio.com/v1/Keys?AccountSid={TWILIO_ACCOUNT_SID}` (**verified** on the v1 page: returns the keys of that account) and check that the dialling key SID is among them, paging until found; print only found true or false. A 404 or absent key means the key is **not** in that account. This proves **membership only**, not that the key's secret is correct; the secret is proved by the dial itself (E3) and is not re-tested here. It also works for any key type, because it never authenticates with the key.
3. **Credential handling.** The Account SID, token and key SID are read from Secret Manager into a protected temporary curl config on stdin or a mode-600 file (never argv, never the process list). Response bodies are discarded after the two comparisons are made in memory; **only the HTTP status codes and the two match booleans are printed.** The script deletes the temporary file and records nothing else. A4 passes only if A4a and A4b both pass.

**Gate B: post-deploy read-back** (after the revision exists, before any call, any scheduler job or any traffic beyond the health check)

| # | Check | How |
| --- | --- | --- |
| B1 | The deployed values are the approved ones | Read back the service: mode `enforce`, forms, pinned secret versions equal the approved values; `FORCE_LIVE_DROP` unset |
| B2 | The URL agreement holds as deployed | Read back both services: gateway `PUBLIC_STREAM_URL` host equals the deployed gateway service URL, telephony `VOICE_STREAM_URL` equals it byte for byte, whichever script set it last |
| B3 | Traffic, tags and URLs | The serving revision is the intended one; no stray revision tags; every public URL is enumerated and accounted for (section 7.3) |
| B4 | The drill queue limit, when a drill is planned | `gcloud tasks queues describe` read-back shows **both** `retryConfig.maxAttempts` = 1 **and** `retryConfig.maxRetryDuration` = 0s on the isolated call queue (section 4.2) |

**Gate C: post-observation readiness** (after an owner-approved real call has been observed)

| # | Check | How |
| --- | --- | --- |
| C1 | The observed form is valid for the target configuration | An offline helper takes the recorded observed label and the target config values, builds the signed string and asserts the label is in `STREAM_SIGNATURE_FORMS` and the path matches. It proves config consistency with the observation, not Twilio's behaviour |
| C2 | **Confirmation call on the exact target configuration, mandatory before scheduled traffic** | An owner-approved real call (staff "Call now" to a registered test phone) against the exact configuration that will serve scheduled traffic, showing `accepted:<label>`. Cloud Scheduler jobs for the target stay paused (provider plan G7) until this passes. This is **required, not optional**, in the isolated project and again in production |

**How the deploy scripts order the gates (review round 1).** `infra/deploy-voice-gateway.sh`: Gate A and every rendered string; dispatch (Cloud Scheduler) and the `outbound-calls` queue confirmed paused (a redeploy is already on the live call path); deploy; a fatal health check; **gateway-side Gate B** (B1 to B3 for what the gateway alone shows); only then telephony's `VOICE_STREAM_URL`; then Gate B over both services (`infra/gate-b-readback.sh`). `infra/deploy-telephony.sh` reads an existing gateway back the same way before it re-points `VOICE_STREAM_URL`, and pauses dispatch and the queue before it builds. Neither script enables anything: a missing scheduler job is not created, and the queue is left paused because staff "Call now" and retries use it too. **The queue stays PAUSED through Gate C2**: resuming it for one confirmation call would also dispatch every queued scheduled dial, retry and staff request. Staff makes one "Call now" (a paused queue accepts it) and `infra/run-gate-c-call.sh` (`GATE_C_TASK=<task id>`) refuses unless the queue reads PAUSED, requires that task to be in the queue, runs only it with `gcloud tasks run` (documented "for manual debugging"; an owner-approved operational step; documented to dispatch a named task even on a paused queue, **not observed**), re-checks the queue is still PAUSED and never resumes it; the confirmation call is not retried automatically while paused. After C2 passes and the owner approves, the operator reviews the backlog and resumes the queue deliberately, and `infra/enable-dispatch.sh` (separate; requires `GATE_C_CONFIRMED=<PROJECT_ID>:<gateway serving revision>:<telephony serving revision>`, composed by the operator after observing `accepted:<label>` and checking the revisions in that call's logs, since `run-gate-c-call.sh` prints only a pre-dispatch snapshot of the serving revisions; checked against the revisions serving now; re-reads Gate B; refuses unless the queue is `RUNNING`; re-reads both services after the resume or the create and pauses the job again (read back `PAUSED`) if Gate B fails or a revision moved, so run it with one operator and no deploy in flight) is the only place that resumes or creates the job. The gateway-side read-back requires `PUBLIC_STREAM_URL` to equal the derived URL exactly before telephony is attached, and `deploy-telephony.sh` repeats the exact check on both services before it finishes. The emergency queue is never touched. `infra/deploy-code.sh` does not accept the gateway, because it keeps the running configuration and would skip Gate A. A read-back whose URL inventory cannot be read, or that shows any `TWILIO_AUTH_TOKEN_NEXT` entry when none is expected, does not pass.

**Which gates apply at each rollout step** is in the section 7 table. Gate A is the only gate that can precede E2; B needs the E2 revision; C needs E3/E4. **E6(c) is an expected-fail drill**: its configuration deliberately excludes the observed label, so C1 is expected to fail and the drill's approval says so; A, B1 to B4 still must pass for it.

The checklist is in the PR description for S1; the scripts are never run by this plan.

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

**The rejection drill is one staff "Call now"**, to a registered test phone in the demo organisation, with `MAX_CONVERSATION_SEC` at its minimum. **Automatic retries are excluded from its approval and its budget, and prevented, not merely watched.** A staff-requested call has no check-in retry (`bridge.ts:198`) and the demo organisation has no daily schedule (ADR 0005 `demo_scheduled_off`). But a **retryable placement failure** returns `retry_later` (`calls.ts:552`) and the route answers HTTP 503 (`services/telephony/src/app.ts:145`, the `PLACE_CALL_PATH` handler at `:127` maps `retry_later` to 503, **verified**), so Cloud Tasks redelivers the placement and Twilio may be asked to dial again; the queue allows 10 attempts (`deploy-telephony.sh:66-67`) on top of the code's `PLACEMENT_RETRIES` of 3 (`calls.ts:65`). **`max-attempts 1` alone is not enough:** Cloud Tasks "stops retrying only when `max_attempts` and `max_retry_duration` are both satisfied", and a positive `max_retry_duration` keeps retries eligible until that time has passed ([RetryConfig](https://cloud.google.com/tasks/docs/reference/rpc/google.cloud.tasks.v2#retryconfig), **verified**). For the isolated drill the preventive control is therefore **both `--max-attempts 1` and `--max-retry-duration 0s` on the isolated project's call queue** (so the attempt count alone ends retries; whether `0s` is accepted by the queue update is **assumed**, confirm in the `gcloud tasks queues update` reference, else name an equivalent value or control before the drill), for the duration of the drill (read-back B4 of both fields, restored afterwards, each queue change its own approval). "Stop when a second call appears" stays only as a secondary stop condition. **Future implementation item:** `deploy-telephony.sh` takes explicit `CALL_QUEUE_MAX_ATTEMPTS` and `CALL_QUEUE_MAX_RETRY_DURATION` (proposed names; defaults unchanged) so the isolated queue limits are set and read back by the script, not by a hand edit; no code change to `PLACEMENT_RETRIES` is needed for the drill.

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

**Logging (T-L)**, a capturing logger records everything the gateway and Fastify emit (including request logs). Two separate cases:
- **T-L1, rejected request target:** in `enforce`, send a request target `?token=SECRET_Q&callSid=CA_SECRET_Q` (wrong or missing signature, `X-Twilio-Signature: SIG_SECRET`). Assert it is refused and that none of `SECRET_Q`, `CA_SECRET_Q`, `SIG_SECRET`, the configured URL, the host or a phone number appears in any line; the lines carry only `reqId`, a label and a reason.
- **T-L2, `start` after a successful upgrade:** with a valid signature, send a `start` carrying synthetic `residentId`, `callId`, `attemptId`, `streamToken` values (`SECRET_RES`, `SECRET_CALL`, `SECRET_ATT`, `SECRET_TOK`) and a `callSid`. (i) When admission is **refused** (wrong token or attempt), assert no client-supplied value appears, only `reqId` and the reason (this changes `session.ts:343`, `:382`). (ii) When admission **succeeds**, ids that are now bound to a stored call may appear; `streamToken`, `callSid` and all `customParameters` values still must not.

**Token cutover (T-K)**
- with primary and next configured, signatures from both are accepted; after the cutover configuration (the new token as primary, the old removed), a header signed with the **old** token is rejected, and so is a header signed with the previous primary when it is neither primary nor next.

**Emergency and attempts (T-E, telephony)**
- a call with `emergency` set and a never-admitted attempt: after-stream returns the conference (add only if not already pinned); proves repo logic only;
- a never-admitted attempt, no emergency, below the cap reserves the next attempt; at the cap, apology and one retry task for a daily check-in and none for a staff call (`connectionAttempts.test.ts:40`; confirm coverage).

**Deploy scripts (T-D)**: there is no harness for `infra/*.sh`. Add a pure shell-rendering test (no `gcloud`) per section 3.7 A2, A3 and A5 where the render functions can be exercised, and review the rest against Gates A to C by reading.

## 7. Rollout (fail-closed from the first public byte)

**Rule:** no phase runs with unsigned upgrades accepted on a reachable endpoint. Every deployed revision is `enforce`. `report` is local and test only. Each step needs its own owner approval; approval of one is not approval of the next. **Each revision change, each probe and each call is a separate approval.** All cloud work is in an **isolated non-production project** (provider plan G2) and uses an **isolated Twilio account or subaccount** with its own token (section 7.2). Nothing below has been run.

| Step | What | Approval |
| --- | --- | --- |
| S0 | Implement section 9 test-first on a branch; `npm run check`, `npm run build`, independent review (AGENTS.md section 6, provider plan G10). No provider touched. | Plan approval (AGENTS.md section 2); review |
| S1 | Read the changed `deploy-voice-gateway.sh` and `deploy-telephony.sh` against Gates A to C (section 3.7). Do not run them. | Reviewer |
| E1 | **Approve the candidate set.** The owner names the bounded forms to try first (suggested: `wss` and `wss_slash`; the `https` and `:443` forms only by a further approval). No deploy. | **REQUIRES SEPARATE OWNER APPROVAL** (the list) |
| E2 | Deploy the isolated gateway revision with `STREAM_SIGNATURE_MODE=enforce` and the approved forms, token pinned from the isolated Twilio account's secret, `--max-instances` low, `FORCE_LIVE_DROP` unset, and telephony pointed at it. **Gate A must pass first** (A4 needs its own approval). Scheduler jobs stay paused. Because this revision is already `enforce`, an unsigned upgrade is refused before any store read. | **REQUIRES SEPARATE OWNER APPROVAL** (deploy, secret mount at a pinned version, IAM grant, public endpoint). **Then Gate B must pass before E3.** |
| E3 | **One** staff "Call now" to a registered test phone in the demo organisation, `MAX_CONVERSATION_SEC` at its minimum (90 s, `config.ts` bounds 90 to 900). Gate B passed. Retries are excluded from the approval and budget and prevented by the queue limit if a drill is planned (section 4.2). | **REQUIRES SEPARATE OWNER APPROVAL.** Counts against the proposed USD 5 budget. Per-call cost is **not estimated here**; confirm against current price lists and the owner's caps. |
| E4 | Read the evidence for that one call. If it connected, the log line `accepted:<label>` names the form Twilio signs. If it was refused, the refusal line's `diagnostic` lists which of the eight forms would have matched, and the call record shows attempts used without admission. Either way nothing unsigned was ever accepted. If no label matched even in the diagnostic, **do not widen blindly**: investigate (token or account mismatch, URL, docs) and treat any new set as a new E1. | Owner reads the result |
| E5 | **Narrow** `STREAM_SIGNATURE_FORMS` to the one observed label (add its twin only if E4 showed it). This is a revision change. This revision needs Gate A and Gate B again, then C1 against the observed label. | **REQUIRES SEPARATE OWNER APPROVAL** (revision change) |
| E6 | **Negative probes and the rejection drill, one approval each.** (a) one local `ws` client to the deployed isolated service with no header, then (b) a wrong header: both must be refused (403). (c) **C2 drill (an expected-fail drill):** one staff "Call now" against a revision deliberately configured with a form set that excludes the observed label, to see what Twilio does after a refused upgrade (R11). Gate C1 is **expected to fail** for this configuration and the approval says so; Gates A and B (including B4, queue max attempts 1) must pass. Per-call evidence only (section 4.2); retries prevented, not just excluded. If (c) is not approved, C2 stays an assumption and the rollback path is the only protection. | **REQUIRES SEPARATE OWNER APPROVAL** for each of (a), (b), (c) |
| E7 | One confirming real call on the narrowed config (Gate C1 and C2 pass), . The token rotation drill is **not** part of E7 (see E7R). | **REQUIRES SEPARATE OWNER APPROVAL** (call; revision changes) |
| E7R | **Optional token rotation drill** (section 7.2 procedure) in the isolated Twilio account: its own approval and its own budget, **not** included in the four-call ceiling. It places exactly **two** further real calls: one **pre-promotion** call on old primary plus `NEXT` (7.2 step 2) and one **post-promotion** call (7.2 step 5), and it includes the revision changes, the promotion and the old-token removal. Needs the telephony second-token precondition (Q5) unless the owner accepts a webhook gap in the isolated account. If not approved, the cutover procedure stays a written, untested procedure and no production Auth Token rotation is planned. | **REQUIRES SEPARATE OWNER APPROVAL** (each call, each revision change, and the promotion) |
| E8 | **Rollback drill** (section 7.3) before any production step. | **REQUIRES SEPARATE OWNER APPROVAL** |
| E9 | Production deploy, a separate decision, always `enforce`, with the observed form and pinned secrets. Gate A, then Gate B on the production revision, then **a mandatory approved confirmation call on the exact production configuration (Gate C2)**; scheduled traffic stays paused until it matched. Written rollback ready (section 7.3). | **REQUIRES SEPARATE OWNER APPROVAL** for the deploy, **separately** for the confirmation call, and separately for enabling scheduler jobs. |

Real calls in this plan (E8 and the E9 deploy place none; E7R's two are separate): E3, E6(c) if approved, E7, and the mandatory production confirmation call in E9, so at most **four** in the main path, each a staff "Call now" to a registered test phone, each counted against the main budget. E7R, if separately approved, adds **exactly two** more calls under its own budget; the combined worst case is six. Local probes place no call but touch a deployed service, so each needs its own approval.

**Stop conditions:** any unsigned upgrade accepted; a second call or a call to an unregistered number; a call (not the aggregate) that fails to connect after a narrowing or cutover (roll back or roll forward as section 7.2 and 7.3 say); a signature, token or URL appearing in any application log (rotate the token, record only that it happened); spend above the approved limit; the owner says stop.

**Evidence to keep (provider plan section 7):** the matched label, counts, status codes, call-record fields, last four characters of ids. Never the signature, token, URL, host, number or call SID, and never platform request logs.

### 7.1 No public endpoint accepts unsigned upgrades

Today's gateway is public by necessity: **Cloud Run IAM cannot be used**, because Twilio cannot send Google credentials (`infra/deploy-voice-gateway.sh:99`; provider plan section 0, item 3). Do not turn IAM on to "fix" exposure; Twilio would then fail to connect. R10 rules out an IP allowlist as the documented control. Unlike the first draft, this plan has **no time-boxed report window**: such a window would let an unsigned connection hold a WebSocket slot and reach the store reads in `onStart`, and "synthetic data" and a time limit only reduce the impact.

Must be true before **any** public gateway URL exists (record each):

1. the signature code is merged, reviewed (S0) and the first deployed revision is `enforce` with an owner-approved forms list;
2. the project is isolated non-production, with synthetic data, a demo organisation and a dedicated Twilio account or subaccount (G2, G3, section 7.2); no real resident, number or address;
3. the token secret is pinned, scoped to the gateway's service account (section 7.2), and Gate A passed (Gate B follows the deploy, before any call);
4. `--max-instances` is low, `FORCE_LIVE_DROP` is unset and checked, spend caps and budget alert are active (G6), scheduler jobs are paused;
5. the local negative admission tests pass at the deployed commit (provider plan 5.4, item 4);
6. a written rollback and teardown exist (section 7.3), and no production traffic points at it;
7. owner approval for that deploy names the project, service and revision.

### 7.2 Token cutover (coordinated)

- **Pin, do not float.** Mount the token with an explicit version (`twilio-auth-token:<N>`), never `:latest`. With `:latest`, old and newly started Cloud Run instances can hold different values, and telephony validates against one token (`config.ts:91`). Telephony's current `:latest` (`deploy-telephony.sh:98`) is pinned in the same change.
- **Scope access.** Grant the gateway's runtime service account `secretAccessor` on **that one secret**, not project-wide (the notifier script grants a secret-level binding, `deploy-notifier.sh:57`; read the scope before reuse).
- **Isolated Twilio account.** Verification uses a dedicated account or subaccount, so a verification token never signs production traffic (R18: **assumed**, confirm in Twilio docs).
- **Twilio's behaviour (R18, verified):** promoting the secondary **instantly removes the old primary**. After promotion requests with the old token fail (401, error 20003) and webhooks are signed with the new primary. Twilio's own advice is to update every application with the secondary token **before** promoting.
- **Budget and approval:** this procedure is the E7R drill. Its two real calls (step 2 before promotion, step 5 after) are **outside** the four-call ceiling of section 7 and need their own approval and budget (Q14).
- **Procedure (isolated account first, never production-first):**
  1. Check nothing else still uses the old primary (environment variables, Secret Manager consumers, scheduled jobs, CLI profiles; the REST dial path uses API keys, not the token, per `twilio.ts` and R18). Create the secondary token; add it as a new pinned secret version.
  2. Deploy the gateway with `TWILIO_AUTH_TOKEN`=old (pinned) and `TWILIO_AUTH_TOKEN_NEXT`=new (pinned). Gate B, then a real call (**E7R call 1**).
  3. **Telephony precondition:** telephony verifies webhooks (status, **after-stream**, leg-status) with one token (`config.ts:91`). Before promotion it must verify with both (Q5), so it keeps working whichever token signs. Without that, a production rotation is not planned; in the isolated account the owner accepts a webhook gap.
  4. **Point of no return: promote.** From this instant the old token is dead for Twilio.
  5. Verify with one real call (**E7R call 2**; Gate C1/C2 on the promoted state); watch for 401 / 20003 in the owner's own logs.
  6. **Remove the old verifier key** from both services (new token as primary, no `NEXT`, pinned). Test T-K proves the old key is then rejected. Disable the old secret version after the drain.
- **Recovery splits at promotion.**
  - **Before promotion** (steps 1 to 3): the old token is still valid. Restore the previous configuration: redeploy the gateway with old as primary and no `NEXT`, and discard or delete the secondary. A previous revision is a valid rollback target.
  - **After promotion** (steps 4 on): the old token no longer works anywhere, and Twilio does not document demotion. **Both services must keep the new token.** A previous revision qualifies as a rollback target **only if its credential configuration works with the promoted token** (that is, it references the new pinned version, or the new token as `NEXT`). A revision that pins the old version fails every signature and every webhook. If no such revision exists, **roll forward** by redeploying with the new token, or **withdraw the endpoint** (section 7.3). Do not shift traffic to an old-token revision.

### 7.3 Rollback, withdrawal and teardown

- **Rollback means returning to a known-good secured revision** that is valid for the current token state (section 7.2: after a token promotion an old-token revision is not a rollback target). Shift traffic to the previous `enforce` revision (`gcloud run services update-traffic SERVICE --to-revisions REVISION=100`, R15; **not run here**). Never roll back to an unsigned or `report` revision; none is ever deployed. The deploy script replaces the environment, so a hand edit is only a stopgap.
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
5. **Tests in a workspace that Vitest discovers.** `test-phases` is not a workspace, and Vitest includes only `packages/*/test`, `services/*/test` and `apps/*/test` (`vitest.config.ts:13`). The tests live in `services/telephony/test/` and import the `test-phases/lib/*.mjs` modules. A sibling `.d.mts` makes the `.mjs` import typecheck (**verified by the reviewer**).
6. **Move each branch's actual dial invocation into an import-safe entry point.** The scripts execute at top level (they load `.env.local` and read credentials), so none of their dial code can be imported by a test today. Move the **actual dial invocation** of each of the four branches into `test-phases/lib/dial.mjs` (with `dial.d.mts`), which reads no env, no files and no credentials at import and takes everything as arguments, including the `fetch` function or the `client`. One exported entry point per real path, **the scripts call these with their own inputs and no longer contain a `Calls.json` request or a `placeCall` call**:
   - `dialPhase1Minimal({ fetch, accountSid, authHeader, to, from, url, allowlist })`: phase 1 `--minimal`/`--demo-url` (`phase1-ring-test.mjs:131`, `:139`).
   - `dialPhase1Client({ client, to, from, twiml, allowlist, ... })`: phase 1 default branch (`phase1-ring-test.mjs:167-168`, `client.placeCall({ to, ... })`).
   - `dialPhase2({ fetch, accountSid, authHeader, to, from, url, statusCallback, allowlist })`: `placePhase2Call` (`phase2-webhook-test.mjs:183`, `:197`).
   - `dialPhase3({ fetch, accountSid, authHeader, to, from, url, statusCallback, allowlist })`: `POST /api/dial` (`phase3-voice-test.mjs:696`, `:697`).
   Inside each entry point the `to` goes through `guardedDial(to, allowlist, (checkedTo) => ...)` and the request or `placeCall` argument is **built there from `checkedTo`**, so the checked destination is the one sent. Each script keeps loading its config and passes its own values in; shared body building (`Url`, `StatusCallback`, TwiML) either stays in the script and is passed as the already-built non-destination arguments, or moves with the entry point, as the implementer finds smaller. **No phase script is run to verify the refactor.**
7. **Tests call the real entry points, not a reconstruction.** Tests must **not** rebuild the REST form or the `placeCall` argument and then call a shared helper (that would not prove the scripts' branches use the guard). They import the four exported entry points of item 6 (the same functions the scripts call) and drive them with a mocked `fetch` or `client.placeCall`. Per entry point: a refused destination (not listed; empty, missing, malformed or whitespace list; non-E.164) makes **zero** `fetch` or `placeCall` calls and throws; an allowed destination makes exactly one call whose `To` form field (parsed from the request body) or `to` argument equals the checked destination. Also assert the destination cannot change between check and call (mutating the caller's arguments after the check does not change what was sent). A **source scan** stays only a **secondary** tripwire (each script imports `dial.mjs`, and no `Calls.json` or `placeCall` occurs in the scripts outside it), because a scan alone can pass when the guard sits in a different branch from the dial.

### 8.3 Files and tests for the allowlist change

Files: `test-phases/lib/destinationGuard.mjs`, `test-phases/lib/destinationGuard.d.mts`, `test-phases/lib/dial.mjs`, `test-phases/lib/dial.d.mts` (the four dial entry points of 8.2 item 6, replacing only the dial invocations at the listed sites), `test-phases/phase1-ring-test.mjs`, `phase2-webhook-test.mjs`, `phase3-voice-test.mjs`, `test-phases/phase1.env.example`, `test-phases/README.md`. **No change to `packages/store`.**
Tests: `services/telephony/test/testPhasesDestination.test.ts` and `testPhasesDial.test.ts` (items 6 and 7, driving the exported entry points). No test places a call. Docs: `test-phases/README.md`, provider plan section 0 item 1 (note the closure). No phase script is run to verify it.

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
| `infra/deploy-voice-gateway.sh` | explicit mode, forms (`+` separated), URL from one shared definition, pinned `--set-secrets`, secret-level accessor grant, the A4 account check helper, Gates A to C (**read-only until approved; never run**) |
| `infra/deploy-telephony.sh` | the same shared `VOICE_STREAM_URL` definition (`:85`), pinned token version (`:98`), the A3 and B2 agreement checks, and explicit `CALL_QUEUE_MAX_ATTEMPTS` (default 10, `:66-67`) and `CALL_QUEUE_MAX_RETRY_DURATION` (**read-only; never run**) |
| `infra/` shared helper (new) | one definition of the stream URL and the forms rendering used by both scripts |
| `.env.example`, `README.md` | the new names, the rollout state |
| `docs/adr/0009-…` | Proposed to Accepted after the owner decides |
| allowlist files | section 8.3 |
| **On acceptance** | a supersede note in `docs/adr/0006-…` section 3, and ADR 0009 added to the `AGENTS.md` docs table |

## 10. Risks

| Risk | Severity | Mitigation |
| --- | --- | --- |
| The signed URL form is none of the approved forms | Medium (one refused discovery call) | Fail-closed discovery; diagnostic labels on refusal; widening is a new approval |
| A correct but unobserved Cloud Run host variant (two `run.app` URL shapes exist; the scripts use the project-number form) | Medium | One shared URL definition; A3 and B2; `hostMatchesConfigured` |
| Mis-set `enforce` is a product outage; breaker does not trip | High | Isolated first, rollback drill, per-call signals (section 4.2), Q3 |
| No emergency detection while rejecting; the existing-emergency path depends on Twilio continuing to after-stream | High | Conditional statements in 4.3; rollback to a secured revision; Twilio behaviour observed once (C2) |
| Constant signature is replayable | Medium | Additive only; admission checks stay (section 5); per-attempt path listed |
| First-bind `callSid` adds no independent check | Low (existing) | Documented; test pins it |
| Deploy script erases the mode or drifts the URL between two scripts | High | Explicit mode, shared definition, A1 to A3 and B2 |
| Token `:latest` lets instances differ; telephony takes one token | High | Pinned versions, coordinated cutover, Q5 before any production rotation |
| Platform request logs hold the host and any probe query | Low to Medium | Policy in 4.1; no secret in the URL by design |
| A revision tag stays reachable at zero traffic | Medium | Teardown enumerates every URL (7.3) |
| The dial refactor changes scripts that cannot be run to verify | Medium | Move only the dial invocations into entry points, tests call the four exported dial entry points with mocked `fetch` / `placeCall`, owner reads the diff; the scripts are run only by the owner with approval |
| A retryable placement failure makes Cloud Tasks redial during a drill | Medium | Queue `--max-attempts 1` **and** `--max-retry-duration 0s` on the isolated queue, both read back (B4), future `CALL_QUEUE_MAX_ATTEMPTS` / `CALL_QUEUE_MAX_RETRY_DURATION` item |
| Mocked tests share the signing function with the code | Medium | Published vector R8; the real call is the only true evidence |

## 11. Estimate

Implementation and tests: about 1.5 to 2 engineer-days (new module and hook about half a day, the package move and re-export about a quarter, session logging and the deploy script about half, tests about a day with the capturing logger and the injectWS cases). Independent review: half a day. The allowlist change: about half a day. Live steps E1 to E9 are calendar-bound by owner approvals and cost real calls and a small Cloud Run spend; not estimated here.

## 12. Acceptance criteria

- All section 6 tests exist, failed before the change, and pass; `npm run check` and `npm run build` pass; no test needs network or credentials.
- `off` changes no behaviour; `report` (local only) never changes an outcome, including on a verifier error; `enforce` rejects before any session, store read, Gemini session, cost reservation or media handling (spies at zero), and fails closed on any error.
- On Cloud Run only `enforce` starts. No deployed revision ever accepts an unsigned upgrade.
- Logs carry `reqId`, labels and, only after admission, bound ids; the capturing-logger test proves no synthetic secret appears anywhere.
- `enforce` cannot start without a token, a configured URL and a named forms list; both deploy scripts cannot run without an explicit mode, share one URL definition, pin the secret version, and pass Gates A to C.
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

- **Q1.** A real confirmation call on the exact production configuration is now **mandatory** before any scheduled traffic (Gate C2), approved separately and counted in the budget. Do you approve that as a fixed rule, with the call as a staff "Call now" to a registered test phone?
- **Q2 (changed).** Budget: is the proposed USD 5 enough for the **main path's at most four** real calls (E3, E6c if approved, E7, and the mandatory production confirmation in E9) plus a small isolated Cloud Run run? The optional token rotation drill (E7R, two more calls) is **not** in this budget; see Q14. Per-call cost is not estimated here.
- **Q3.** Do you want a telephony-side signal for "attempts reserved but never admitted" (alert, not a breaker input), given the breaker will not and should not trip on rejected upgrades? It is a larger change in ADR 0002/0008 territory.
- **Q4.** Add `<Stream statusCallback>` so Twilio reports `stream-error` text for C2 and 31920? It is a telephony TwiML change and a new signed route.
- **Q5.** Should telephony webhooks also accept a second token? This is now a **precondition** for any production Auth Token rotation (section 7.2).
- **Q6.** Is a self-attested `TEST_DESTINATION_ALLOWLIST` acceptable, with registration verified by you separately, or should the scripts read the isolated project's registered destinations (needs credentials and approval)?
- **Q7 (new).** Approve the first candidate set for E1: `wss` and `wss_slash` only, with `https` and `:443` forms added by a later approval?
- **Q8 (new).** Is a dedicated Twilio subaccount for verification available, with its own token (assumed, R18)? If not, which isolation do you accept?
- **Q9 (new).** Is the rejection drill (C2) worth one extra staff "Call now", or do you accept leaving Twilio's behaviour after a refused upgrade as an assumption protected only by rollback?
- **Q10 (new).** May `server.ts` request logging for the stream route be reduced to method and route name, and do you accept the platform-log policy in section 4.1 (host and probe queries may appear in Cloud Run request logs)?
  **Approved** (owner, as stated in the Phase 3F task brief, 2026-12-23). Implemented in Phase 3F: the stream route request log is exactly `{method, route}` (`services/voice-gateway/src/app.ts` serializer, `logging.ts`, `server.ts`).
- **Q11 (changed).** Approve setting **both** `--max-attempts 1` and `--max-retry-duration 0s` on the isolated call queue for the rejection drill (read back both, then restore), and `CALL_QUEUE_MAX_ATTEMPTS` / `CALL_QUEUE_MAX_RETRY_DURATION` knobs in `deploy-telephony.sh` as a future item?
- **Q12 (changed).** Approve the read-only A4 check run from your own shell, once per target account: A4a (account fetch with Account SID and token) and A4b (account-scoped fetch or list of the dialling key SID, authenticated with the Account SID and token, never with the key), printing only status codes and match booleans? It needs the Account SID and token on that shell, not a Standard API key.
- **Q13 (changed).** Approve moving each of the four dial invocations (`phase1-ring-test.mjs:131/139` and `:167-168`, `phase2-webhook-test.mjs:183/197`, `phase3-voice-test.mjs:696-697`) into import-safe exported entry points in `test-phases/lib/dial.mjs`, which the scripts then call with their own inputs, tested with mocked `fetch` / `placeCall`?
  **Approved** (owner, as stated in the Phase 3F task brief, 2026-12-23). Implemented in Phase 3F: `test-phases/lib/dial.mjs` entry points called through `test-phases/lib/dialArgs.mjs` builders; tests in `services/telephony/test/testPhasesWiring.test.ts`.
- **Q14 (new).** Do you want the token rotation drill (E7R: two further real calls, pre- and post-promotion, plus revision changes and the promotion) at all, and if so under a separate approval and a separate budget? If not, rotation stays an untested written procedure and no production rotation is planned.
