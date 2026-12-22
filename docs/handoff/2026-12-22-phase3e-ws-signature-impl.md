# Handoff: Phase 3E, local implementation of the Twilio stream signature check and the test destination guard

- Date: 2026-12-22
- Branch: `t3/phase3e-ws-signature-impl`
- Base: `a6764a6` (plan: [twilio-ws-signature-plan.md](../verification/twilio-ws-signature-plan.md), [ADR 0009](../adr/0009-twilio-media-stream-signature-verification.md), still **Proposed**)
- Status: implemented and tested against mocks only. **Nothing is deployed, nothing was run against Twilio or any live service, no deploy script was touched.** Not pushed, not merged.

## What changed

| Area | Files |
| --- | --- |
| Signature primitive moved (plan 3.5) | `packages/cloud/src/twilioSignature.ts` (new), `packages/cloud/src/index.ts`; `services/telephony/src/twilio.ts` re-exports `signTwilioWebhook` and `verifyTwilioWebhook` (same function objects) |
| Verifier (3.1 to 3.6) | `services/voice-gateway/src/streamSignature.ts` (new): `readStreamSignatureConfig`, `streamSignatureForms`, pure `verifyStreamHandshake`, labels-only verdicts |
| Config | `services/voice-gateway/src/config.ts` adds `streamSignature`; `server.ts` passes it through only (`logger: true` at the original line is untouched) |
| Hook (4.1) | `services/voice-gateway/src/app.ts`: `onRequest` hook scoped to the `/twilio/stream` scope; enforce replies 403 before the upgrade; any verifier error is a refusal; report never changes an outcome; `off` logs one startup warning |
| Logging (4.1) | `session.ts`: server-generated `reqId` (Fastify `req.id`, `randomUUID()` fallback); the two `rejected media stream` lines now log `{ reqId, reason }` only |
| Docs | `.env.example` (names only), `README.md` status line |
| Destination guard (8.2, 8.3) | `test-phases/lib/destinationGuard.mjs` (+`.d.mts`), `test-phases/lib/dial.mjs` (+`.d.mts`): `dialPhase1Minimal`, `dialPhase1Client`, `dialPhase2`, `dialPhase3` |
| Tests | `packages/cloud/test/twilioSignature.test.ts` (4), `services/voice-gateway/test/streamSignature.test.ts` (32), `streamSignatureApp.test.ts` (38), `services/telephony/test/testPhasesDestination.test.ts` (81); `config.test.ts` gains one expected field |

Commits: `d7881d6` (cloud), `769008b` (gateway), `93ab204` (test-phases library). The handoff itself is a fourth commit.

## Failing-first evidence (AGENTS.md section 5)

Each new test file was run before its implementation existed and failed:
- `twilioSignature.test.ts`: 4 of 4 failed (the functions were not exported from `@kopichat/cloud`).
- `streamSignature.test.ts` and `streamSignatureApp.test.ts`: whole files failed, `Cannot find module '../src/streamSignature.js'`.
- `testPhasesDestination.test.ts`: whole file failed, `Cannot find module '.../test-phases/lib/destinationGuard.mjs'`.

These are module-missing failures, the weakest kind of red. To show the assertions bite, two temporary mutations were run and reverted: logging `residentId`/`callId` again in the refusal line fails T-L2 (i); making report mode refuse like enforce fails 5 of the report tests.

## Results

- `npm run check`: typecheck clean; 116 test files passed, 1 skipped; **1946 tests passed, 36 skipped** (155 of them new). `npm run build` passes. `git diff --check` is clean.
- Voice-gateway admission tests are unchanged and pass.

## Review round 1 (independent security review requested changes)

- **Blocker, query strings in logs.** Fastify's default 404 handler logs `Route METHOD:<raw url> not found`. `app.ts` now has `setNotFoundHandler` (logs `reqId`, `method`, fixed message `route not found`) and `setErrorHandler` (logs `reqId`, `method`, `statusCode`, `code`, never `err.message`). The `req` serializer now names only `/twilio/stream`, `/health`, `/healthz`; any other target is `<unmatched>`, and the Host header and URL are no longer logged for any route. Tests: `services/voice-gateway/test/logLeaks.test.ts` (49): the five requested variants plus `/twilio/stream/extra`, `/%ZZ` and a malformed query, each over HTTP GET/POST, `injectWS`, and a real loopback upgrade (signature off and enforce), asserting a synthetic secret is in no log line. Failing first: against the previous `src/`, 41 of 49 failed. Verified paths: 404, error handler, `onRequest` refusal (enforce), upgrade to an unmatched path. A real-socket upgrade to a malformed path (`/%ZZ`) leaves the connection open until the client gives up; that was seen, is not a log leak, and is not covered by the real-socket test.
- **Important, pre-admission store errors.** `session.ts` `onMessage` catches an `onStart` failure while `slotTaken` is false: logs `{ reqId, reason: 'start_error' }` with `rejected media stream`, sets state `done` and closes the socket (fail closed). After admission the old `stream message failed` log (with `err.message`) remains, now with `reqId`. Test: a store that throws an `Error` containing synthetic ids and secret; no log line contains them, the socket closes, no Gemini session opens. Failing first (before the change the error text was logged and the socket stayed open until the start timeout).
- **Optional, sparse allowlist.** `destinationGuard.mjs` `normalize` now uses an index loop and rejects holes and non-string entries. Test in `testPhasesDestination.test.ts`; failed first (`promise resolved ... instead of rejecting`).
- **Deploy hazard.** **Do not run `infra/deploy-voice-gateway.sh` from a branch containing this change until the approved infra changes land and the gates pass.** **Gate order (plan §3.7):** Gate A (pre-deploy preflight) precedes the approved isolated deploy; Gate B (post-deploy read-back) follows that deploy, before any call; Gate C requires an approved real-call observation. The script passes none of the new required settings, so the gateway refuses to start on Cloud Run (`K_SERVICE` set). A revision that fails startup should not receive traffic, but this has not been verified on Cloud Run. `infra/` is untouched.

## Review round 2 (second independent security review of 6556696..9c6f8d9)

Round 1's 404 leak, pre-admission start errors and sparse allowlist were confirmed resolved. Remaining items, all in `services/voice-gateway/src/app.ts`, tests in `test/logLeaks.test.ts`:

1. **Upgrades to HTTP-only routes.** An `onRequest` guard refuses any upgrade whose path is not exactly `/twilio/stream` with a bare `404` and an explicit socket destroy, logging only `{ reqId, reason: 'not_stream_route' }` (`rejected upgrade`). **Not reproduced as a leak:** in this build `/health` and `/healthz` are registered so the websocket plugin does not wrap them, so its `noHandle` log never fired; the old behaviour was that the route served `200` to an upgrade request (red: `http-200`). The guard also covers any future route that would be wrapped. `/health?x=SECRET` and `/healthz?x=SECRET` are in the log-leak matrix (HTTP, `injectWS`, real loopback, both signature modes).
2. **Parser errors.** `clientErrorHandler` replaces Fastify's default, which logged the error object (including `rawPacket`, the request bytes) at trace. It now logs `{ code }` with `client error`, writes a fixed 400 and destroys the socket. Test with the logger at `trace` and a malformed header carrying a synthetic secret (red before: `rawPacket` and the byte-array form of the secret were logged; the secret is not contiguous text there, so the assertion checks the byte form too).
3. **Post-admission handler.** `stream message failed` / `stream close failed` log `reqId` only, never `err.message`. Test: a Gemini session whose `sendAudio` throws a message carrying a synthetic secret (red before: the message was logged). **Not changed:** `session.ts` still logs `err.message` for store, recording and emergency failures after admission (lines ~434, 441, 927, 1103, 1121) with admitted ids; those are server-side errors, outside this item.
4. **Malformed-URL upgrade.** `frameworkErrors` answers a bad URL (`/%ZZ`) before routing. For an upgrade it writes a bare `400`, then destroys the socket (forced after 1 s); for plain HTTP it replies a fixed `400` body. Real-loopback tests: the socket closes within 1.5 s with the start timeout at 60 s (red before: open until the client gave up, 10 s test timeout). `/%ZZ` is back in the real-socket matrix.

Failing first (against 9c6f8d9 `src/`): 8 of the new or extended tests failed (3 `/health`-`/healthz`-`/nope` upgrade refusals, trace parser error, post-admission message, malformed-URL close, 2 `/%ZZ` real-socket cases). After the change: `npm run check` 119 files passed, 4 skipped; **2037 tests passed, 64 skipped**; `npm run build` passes; `git diff --check` clean.

## Deviations from the plan, and why

1. **`injectWS` has no `req.raw.rawHeaders`** (it builds the request in memory). `rawHeadersOf` in `app.ts` falls back to the parsed headers there; a real request always has `rawHeaders`. The wire-level duplicate-line case (two `X-Twilio-Signature` lines) is therefore tested over real loopback (`127.0.0.1`, ephemeral port, `ws` client), plus a verifier-level test on raw header arrays. No external network.
2. **Request log serializer is in `app.ts`, not `server.ts`** (round 1 narrowed it: no URL or Host for any route). T-L1 requires that a probe's query string appear in no log line, and Fastify's default request log carries the URL and Host, so `createGatewayServer` now sets a `req` serializer that logs `{method, route}` for `/twilio/stream` and the default fields elsewhere. `server.ts:82` (`logger: true`) is unchanged. The plan lists this serializer under `app.ts` (section 9), but Q10 asks the owner about request-log changes for the route, so treat this as **needing confirmation under Q10**.
3. **`VoiceGatewayDeps.logger` widened** to `boolean | { stream?, level? }` so tests can capture every line. `true` and `false` behave as before apart from the serializer above.
4. **Signature header shape check.** The header must be exactly 28 base64 characters (`^[A-Za-z0-9+/]{27}=$`, a SHA-1 digest); anything else is `malformed`. This is stricter than the plan's "empty or over 64 characters" and also catches the joined `"<sig>, <sig>"` value, a SHA-256 value, and junk. Same outcome as the plan, one rule.
5. **`PUBLIC_STREAM_URL` is validated by one strict pattern** (`^wss://[A-Za-z0-9.-]+/twilio/stream$` after stripping trailing slashes), so an explicit port (including `:443`), userinfo, query, fragment, any other path, or a host with unusual characters is refused at startup.
6. **No budget-reservation spy.** The gateway session has no budget or cost-reservation call (`grep` of `session.ts`: none). The rejection tests instead spy on every store method (a counting Proxy), `live.connect`, session construction (module mock), the emergency escalator, and the 10 s start timer; all must be zero.
7. **Verdict log shape** (plan left it open): `{ reqId, mode, verdict: 'accepted:<label>' | 'rejected:<reason>', tokenSlot?, diagnostic?, hostMatchesConfigured }`. A refused session start logs `reason: 'admission_refused'` or `'slot_refused'`.
8. **`dial.mjs` entry-point arguments.** Added optional `apiBaseUrl` (default `https://api.twilio.com`), `twiml` (phase 1 minimal takes exactly one of `url` or `twiml`), `statusCallbackEvents`, `timeoutMs`. They return `{ ok, status, json }` (fetch paths) or the `placeCall` result. The scripts will need small adaptations when wired (Q13).
9. `npm ci` was run in the new worktree to install dependencies from the lockfile (no dependency changed).

## Not done, on purpose

- The three phase scripts are **not modified or wired**, and the source-scan tripwire is not added (Q13).
- `test-phases/README.md` and `phase1.env.example` do not yet document `TEST_DESTINATION_ALLOWLIST` (outside the declared file ownership; do it with the wiring).
- Nothing in `infra/`: the deploy scripts do not yet pass `STREAM_SIGNATURE_MODE`, `PUBLIC_STREAM_URL`, `TWILIO_AUTH_TOKEN`, `STREAM_SIGNATURE_FORMS` to the gateway. **A deployed gateway built from this branch will refuse to start on Cloud Run** (`K_SERVICE` set and mode unset) until the scripts are changed. That is the intended fail-safe, but it means the scripts must land before any deploy.
- ADR 0009 stays Proposed; AGENTS.md untouched.

## Could not verify

- Behaviour against real Twilio: the signed URL form, what Twilio does after a refused upgrade, whether it sends the settings header. Mocked signing shares the function with the code; the published vector (R8) is the independent check.
- `injectWS`/real-socket behaviour was run only with the installed `@fastify/websocket` 11.3.1 and `ws` 8.22.0.
- Independent review (AGENTS.md section 6) has not happened.

## Open owner questions

- **Q10:** may the stream route's request log be reduced to method and route name (done in `app.ts`, see deviation 2), and is the platform-log policy in plan 4.1 accepted?
- **Q13:** approve moving the four dial invocations in the phase scripts into `test-phases/lib/dial.mjs` (library and tests are ready; the scripts are untouched).

## Resume

1. Read `AGENTS.md`, this file, then `git log` and `git status` on `t3/phase3e-ws-signature-impl`.
2. `npm ci && npm run check && npm run build`.
3. Next steps, each needing approval: independent review of the diff (`git diff a6764a6`); Q10 and Q13 answers; then the deploy-script changes (plan 3.7 gates, section 9 `infra/` rows) and wiring of the phase scripts. No deploy, probe or call without the plan's section 7 approvals.
