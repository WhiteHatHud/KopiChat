# 0001. Resume Gemini Live sessions from a server handle, and compress the context window

- Status: accepted
- Date: 2026-10-08
- Related: `services/voice-gateway/src/live.ts`, `services/voice-gateway/src/session.ts`, `services/voice-gateway/src/prompt.ts`

## Context

Each KopiChat check-in call is bridged from Twilio into a single Gemini Live session in `kopichat-voice-gateway`. WebSockets to the Live API can drop mid-call: on longer calls the server emits `GoAway` ahead of a connection recycle, and transient network faults can close the socket outright.

Previously, the gateway recovered by opening a brand-new session and pasting the text transcript so far into the system instruction along with a cue telling KopiChat to apologise for the interruption. That worked, but had three drawbacks:

- **Audio context was lost.** Speaking pace, pauses, hesitation, and conversational tone do not survive a round trip through plain text. Because **I3** (speech & cognitive baseline) evaluates how the senior speaks rather than only what they say, discarding live audio context mid-call degraded continuity.
- **The entire prompt was resent.** The persona, Singapore safety rules, functional check-in questions, and transcript all had to be re-transmitted on every reconnect.
- **The senior was interrupted unnecessarily.** KopiChat apologised for a backend reconnect that the senior had no reason to notice.

There was also no explicit bound on session context growth. Typical check-in calls run three to five minutes and cap at eight minutes (`MAX_CONVERSATION_SEC = 480`), so ordinary calls did not exhaust context—but nothing guarded against it if a longer call ever approached the limit.

## Decision

Adopt the two native Gemini Live API controls directly rather than maintaining only a custom text-replay workaround:

**Transparent session resumption.** The Live connect configuration requests `sessionResumption: { transparent: true }`. The server issues resumption handles during the call, and `kopichat-voice-gateway` retains the most recent handle marked resumable (`resumable(handle)` in `services/voice-gateway/src/live.ts`). On reconnect, that handle is passed back so the server restores full conversational and audio context. Handles delivered mid-generation are flagged as non-resumable (`notResumable()`) and ignored so we never resume from an incomplete turn.

**Sliding-window context compression.** `contextWindowCompression` is configured to trigger at 16,000 tokens and compress down to 8,000 tokens. Live audio uses roughly 25 tokens per second per direction (~50 tokens/second combined), so an 8-minute call can approach ~24,000–30,000 tokens; setting the trigger below that keeps long calls alive by trimming at a user-turn boundary rather than failing. The system instruction lives outside the sliding window, so KopiChat's persona and I1 emergency rules always survive compression.

**Keep transcript replay as fallback.** If the Live server rejects a resumption handle, the gateway discards it and reconnects via the previous path, passing `previousTurns` into `composeKopiChatPrompt()`. The reconnect ceiling of three Live sessions per media stream (`maxLiveSessions: 3`) remains unchanged.

**No apology on a transparently resumed session.** `buildReconnectedCue()` (`services/voice-gateway/src/prompt.ts`) is sent only on the transcript-replay fallback path. A resumed session continues seamlessly without apologising. Because no new prompt cue is spoken on that path, the silence monitor (**I4**) is restarted explicitly upon reconnection rather than waiting for a model turn to finish.

## What was verified, and what was not

Distinguishing verified behaviour from configured behaviour matters:

| Item | Status |
|---|---|
| `sessionResumption` and `contextWindowCompression` accepted by `@google/genai` 2.26.0 | Verified — present in the SDK's `LiveConnectConfig` and typechecks cleanly |
| Resumable handle stored, replayed on reconnect, stale/unusable handles ignored, fallback on rejection | Verified — unit tests in `services/voice-gateway/test/` |
| Server restores live audio conversation from a handle on a real drop | **Requires live call test** — exercise with `FORCE_LIVE_DROP=<residentId>:<seconds>` and inspect Cloud Logging |
| Context compression fires at 16,000 tokens during a check-in call | **Not observed in routine calls** — see arithmetic below |

Accepting a parameter and observing it trigger in production are distinct. Both settings are still worthwhile: the fallback ensures a rejected handle is harmless, and compression safely bounds edge-case long calls that previously had no limit handling.

### Observability per call

Structured logging in `services/voice-gateway/src/session.ts` emits per-call counters and per-reconnect path events so real calls can answer every operational question:

| Question | Answerable from logs |
|---|---|
| Did the server issue a resumable handle, and how often? | Yes — `handles`, plus a log line on the first handle |
| Were non-resumable handles offered mid-generation? | Yes — `unusableHandles` |
| Did a reconnect resume from a handle or fall back to transcript replay? | Yes — `resumedFromHandle` / `replayedTranscript` |
| Did the server warn before closing? | Yes — `goAways`, captured from `GoAway` messages |
| How close did context grow toward the compression trigger? | Yes — `peakPromptTokens` |
| Did compression actually fire? | **No** — inferred only if `promptTokenCount` drops between turns |

### Why compression cannot be directly reported and rarely triggers

None of the fields on `LiveServerMessage` in `@google/genai` 2.26.0 explicitly report a compression event; `contextWindowCompression` is a connect-time setting only. What is reported is `usageMetadata.promptTokenCount` on each completed turn (the current context size). Therefore logs report the factual `peakPromptTokens`, while any drop is only an inference.

At 25 audio tokens/second per direction, 16,000 tokens corresponds to 640 seconds of one-way speech (or 320 seconds of continuous simultaneous speech). `MAX_CONVERSATION_SEC` defaults to 480 seconds and `readGatewayConfig()` (`services/voice-gateway/src/config.ts`) caps it at 900 seconds. Routine senior check-in calls rarely sustain 640 seconds of unbroken speech, and raising `MAX_CONVERSATION_SEC` also increases the worst-case budget hold in `kopichat-telephony` since both services read the same variable. Documentation should therefore describe compression as a configured safety guard set above ordinary call length rather than something triggered on every call.

## Alternatives considered

**Keep transcript replay only.** Simplest and already proven. Rejected because discarding audio context undermines natural conversational continuity and I3 speech characteristics on reconnected calls.

**Non-transparent session resumption.** Fewer server messages, but without `lastConsumedClientMessageIndex` the gateway cannot tell how much buffered audio was consumed, forcing either unbounded audio buffering or silent audio gaps.

**Setting an artificially huge compression threshold.** Equivalent to leaving compression unconfigured while pretending otherwise.

## Consequences

- A mid-call Live websocket drop becomes a brief 1–2 second pause rather than a restarted call with a technical apology.
- `kopichat-voice-gateway` maintains both the handle-resumption path and the transcript-replay fallback (both covered by unit tests).
- Testing handle resumption end-to-end against a healthy Live API requires intentionally closing a socket; `FORCE_LIVE_DROP` (`residentId:seconds`) scopes any deliberate drop to a single specified test senior ID so an accidental leftover variable cannot disturb other seniors, and a normal deploy removes it.
