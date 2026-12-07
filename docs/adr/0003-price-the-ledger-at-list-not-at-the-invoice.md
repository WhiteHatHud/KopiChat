# 0003. Price the ledger at Vertex AI list price, not at the invoice

- Status: accepted
- Date: 2026-10-08
- Related: ADR 0002, `docs/COST_CONTROL.md`, `packages/core/src/budgetGuard.ts`, `services/analyzer/eval/spend.ts`

## Context

ADR 0002 stopped `kopichat-telephony` from repeatedly ringing seniors into a Vertex AI outage. Investigating why the outage happened revealed a deeper flaw: the two spend ceilings meant to protect each other (our application ledger and Google Cloud's Spend Cap) were configured in the **wrong order**, and nothing in the repository could detect the mismatch.

Auditing a heavy usage window (~4.58M `gemini-3.8-flash` input tokens, ~2.44M output tokens, ~172K `gemini-3.8-live` input tokens, ~17.5K output tokens) showed three figures diverging by a factor of **2.7×** (shown in USD and approximate SGD at `S$1.34/USD`):

| Source | USD | Approx. SGD (`@1.34`) |
|---|---|---|
| Cloud Monitoring token counts priced at legacy repo defaults (`$0.50 / $3.00`) | `$9.74` | `S$13.05` |
| Vertex AI promotional net invoice (`$0.75 / $3.75`) | `$13.29` | `S$17.81` |
| Vertex AI gross list price (`$1.50 / $7.50` Flash; `$3 / $12` Live) | `$25.86` | `S$34.65` |
| Google Cloud Spend Cap gross counter (Vertex AI only, pre-credit) | `~$26.88` | `~S$36.02` |

The configured rates had been `$0.03`/Live-minute, `$0.50`/M input, and `$3.00`/M output. Vertex AI's actual list prices for the models KopiChat invokes are:

| Model | Component | List / 1M tokens |
|---|---|---|
| `gemini-3.8-flash` (`global`) | Input (text, image, video, audio) | **$1.50** |
| | Text output (response and reasoning) | **$7.50** |
| `gemini-3.8-live` (`us-central1`, non-global) | Audio input | **$3.00** |
| | Audio output | **$12.00** |

The **2.66×** (`$25.86 / $9.74`) discrepancy came from two stacked errors:

1. **Outdated token prices.** The old defaults reflected Gemini 2.5-era pricing—one-third of `gemini-3.8-flash`'s list input price and two-fifths of its list output price.
2. **Promotional credits excluded by Spend Cap.** Flash's promotional `$0.75 / $3.75` rate is granted as a 50% credit back on net spend against the `$1.50 / $7.50` list price. Google Cloud Spend Cap budgets enforce `creditTypesTreatment: EXCLUDE_ALL_CREDITS` on gross estimated list spend. Even pricing the ledger at our discounted net invoice would count at half the speed of the mechanism that actually shuts down `aiplatform.googleapis.com`.

The Gemini Live per-minute figure exposed a second modelling mistake. Audio is 25 tokens/second, so one minute in both directions counted once is `$0.0225`, which `$0.03/min` appeared to bound. However, Vertex AI bills Live by the token and **re-bills the entire accumulated session context on every turn** as audio input—meaning call cost grows **with the square of duration**. Observed Live traffic showed an input-to-output token ratio of ~9.8:1 (171,765 / 17,475), implying roughly nine re-billings per call even on short calls averaging 35 seconds of model speech.

## Decision

### Price the ledger at Vertex AI gross list price

The application ledger's irreplaceable job is to pause routine dials **before** Google Cloud's Spend Cap fires. Because Google's Spend Cap counts gross list spend without credits, our ledger must count in the exact same units. Pricing at the discounted invoice would place our ceiling below Google's in our own arithmetic while actually sitting *above* it in Google's—failing in the worst possible way, by cutting off a senior's live call mid-conversation.

Using `$1.50 / $7.50` also avoids any cliff when promotional credits expire: one rate matches both the Spend Cap today and the uncredited list invoice permanently.

### Keep a per-minute Live model, calibrated as a conservative upper bound

Per-token settlement from Live `usageMetadata` is more exact, but `computeCallHoldMicros()` (`packages/core/src/budgetGuard.ts`) must reserve worst-case budget **before Twilio dials**, when the only known duration limit is `MAX_CONVERSATION_SEC`. Keeping a per-minute rate enables atomic pre-dial reservation so concurrent long calls cannot push the month past the ceiling.

Calibrated as an upper bound at the default 480-second (8-minute) cap with ~15-second turns (~16 re-billings):

```text
1,500 tokens/min × ($12 audio out + $3 audio in × ~16 re-billings) / 1M ≈ $0.09/min
```

The default `GEMINI_LIVE_PRICE_PER_MIN` is set to **`$0.15/min`**, providing margin for shorter conversational turns and for deployments that raise `MAX_CONVERSATION_SEC` up to its 900-second maximum. Because cost scales quadratically with duration, a per-minute bound calibrated at the cap conservatively over-estimates shorter calls—erroneous only in the safe direction for a spend ceiling. Settlement still replaces the hold with actual call duration, so over-reserving limits only simultaneous concurrency rather than wasting the monthly cap.

### Set the default app cap at `$70` (~S$94), pausing routine calls at `$63` (~S$85)

Against a `$100` (~`S$134`–`S$135` at `S$1.34/USD`) Google Cloud Spend Cap, stopping routine check-in calls at `0.9 × $70 = $63` (~`S$85`) leaves **`$37` (~`S$50`, 37% of the Spend Cap)** of headroom, putting Google's ceiling at **1.59×** ours. Even if USD/SGD moves substantially (for example to `S$1.55/USD` on a `S$135` SGD billing budget, or `$87.10`), `$63` remains ~28% below the Spend Cap.

That headroom is deliberate safety margin—not idle slack. Guarding an SGD-denominated cloud billing cap with a USD ledger introduces exchange-rate variance we do not control, alongside unrecorded spend from crashed sessions or ad-hoc operator scripts. The separate 10% `AI_SPEND_STOP_FRACTION` buffer covers calls already in flight.

### Record evaluation spend to Firestore; block only once routine calls have paused

Offline evaluation scripts (`services/analyzer/eval/run.ts`, `r12-run.ts`, `seed-demo.ts`) previously accounted for over 90% of Gemini token burn without writing to the shared Firestore ledger (`run.ts` omitted `onUsage`, and `r12-run.ts` wrote into a discarded `MemoryStore`). All evaluation runners now use `services/analyzer/eval/spend.ts` (`openEvalSpend`, `EvalSpend`) to record directly into Firestore `spend/{YYYY-MM}`.

Refusal for evaluation runs is intentionally softer than for the automated dial scheduler: a scheduler dialling hundreds of seniors cannot exercise judgement and must fail closed, whereas an engineer at a terminal can. Each eval run:

- Unconditionally prints the current monthly spend banner (`spendBanner`).
- Refuses to start if the month is **already past the 90% stop threshold** (where routine calls have paused) or if the Firestore ledger cannot be read—preventing a single `S$5–S$10` (`$4–$7`) eval from silently consuming the final margin into Google's Spend Cap.
- Supports `--ignore-budget` when an urgent run is required, while still recording spend to Firestore.

### Account for `GeminiSpeechListener` audio review usage

`GeminiSpeechListener` (`services/analyzer/src/voice.ts`), which sends call audio to Gemini to measure I3 speech features, previously did not report token usage to the ledger. It now reports input and output tokens through the same `recordDirectSpend()` path as `GeminiCallReviewer`.

## What was verified, and what was not

| Item | Status |
|---|---|
| Vertex AI list prices for `gemini-3.8-flash` and `gemini-3.8-live` | Verified against Vertex AI generative AI pricing tables |
| Flash promotional discount granted as 50% credit excluded by Spend Cap | Verified against pricing footnotes and Cloud Billing Spend Cap behaviour |
| Live API re-bills accumulated session context per turn at 25 audio tokens/sec | Verified against Live API billing documentation |
| Live runs in `us-central1`, Flash runs in `global` | Verified — `services/voice-gateway/src/config.ts`, `services/analyzer/` |
| Updated list rates, `$70` cap, `$63` stop point, and micro-USD arithmetic | Verified — `packages/core/test/budgetGuard.test.ts` |
| Eval refusal, Firestore ledger recording, and write-failure reporting | Verified — `services/analyzer/test/eval-spend.test.ts` |
| I1 emergency path and I4 silence signal unaffected by budget cap | Verified — telephony and analyzer unit tests |
| Exact ~16× re-billing multiplier behind `$0.15/min` | **Inferred** from observed 9.8:1 Live input:output ratio rather than per-turn decomposition |
| `$63` firing ahead of a `$100` / `S$135` Spend Cap under live traffic | **Not yet observed in production** — verified arithmetically and in unit tests |
| USD/SGD billing conversion rate | Assumed at `~S$1.34/USD`; actual Google Cloud billing FX rate varies |

If real calls have shorter turns than 15 seconds, the `$37` (~`S$50`) headroom below the cloud Spend Cap absorbs the difference, and the circuit breaker from ADR 0002 ensures any unexpected Spend Cap hit still does not cause repeated broken rings.

## Alternatives considered

**Price at promotional invoice rates (`$0.75 / $3.75`) and adjust `AI_MONTHLY_CAP_USD`.** Misleading to operators because the ledger would display invoice-like figures against a non-invoice ceiling and break automatically when promotional credits expire.

**Settle Live calls directly from `usageMetadata` tokens.** More exact for settlement, but cannot replace pre-dial reservation because `computeCallHoldMicros()` must run before Twilio dials. Combining a per-minute pre-dial hold with cross-service token settlement from `kopichat-voice-gateway` to `kopichat-telephony` remains a future enhancement.

**Block evaluation scripts with no override.** Overly rigid for an operator running a targeted verification before a release or demonstration.

**Lower `AI_SPEND_STOP_FRACTION` instead of lowering `AI_MONTHLY_CAP_USD`.** Confuses operators by reporting "70% of $200" on a paused deployment; lowering the cap keeps the 90% stop threshold intuitive.

**Query Cloud Billing Budgets API from runtime services.** Rejected for the same reasons as ADR 0002: avoids granting billing permissions to runtime service accounts and only covers one failure mode.

## Consequences

- Monthly ledger totals read roughly 2.7× higher than under legacy Gemini 2.5 rates for identical traffic, intentionally matching Vertex AI gross list spend rather than net promotional invoices.
- Worst-case pre-dial reservations per call increase (to roughly `$1.31` at 480s), limiting maximum simultaneous in-flight calls tightly near the ceiling while settling back down to actual duration once each call completes.
- Evaluation runs share and display the same monthly budget as daily check-in calls, preventing surprise mid-call Spend Cap shutdowns.
- Because `GEMINI_LIVE_PRICE_PER_MIN` is configurable via environment variable, tuning the Live upper bound requires no code release.
