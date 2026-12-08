# AI spend ceiling and cost control

Every active senior receives one daily check-in call. Both the real-time Gemini Live voice session and post-call Gemini review are billed on token usage, so monthly spend scales linearly with enrolled seniors. Without automated safeguards, a misconfiguration, runaway evaluation script, or retry loop could accumulate charges until someone manually notices.

KopiChat uses **two layers of protection**:

1. **Primary (application-side ledger)** — enforced in code (`packages/core/src/budgetGuard.ts`) before any routine daily call is dialled.
2. **Secondary (Google Cloud Billing / Spend Cap)** — enforced at the cloud billing layer (§6).

Both layers are required: the cloud billing cap still protects the account if the application fails, while only the application ledger can pause new dials gracefully without cutting off a senior mid-sentence. **The order between the two layers is critical**: the application ceiling must always trip *before* Google Cloud's Spend Cap.

## 1. What is counted

All ledger arithmetic uses **integer micro-USD** (`1 USD = 1,000,000 micros`, `USD` in `packages/core/src/budgetGuard.ts`). Floating-point currency arithmetic is avoided so budget boundary checks are exact and deterministic.

| Usage source | Calculation | Default list rate |
| --- | --- | --- |
| Gemini Live (voice call) | Call seconds × per-minute bound | `GEMINI_LIVE_PRICE_PER_MIN` = `$0.15` |
| Post-call review & speech listener (input) | Input tokens × per-million rate | `GEMINI_PRICE_IN_PER_M` = `$1.50` |
| Post-call review & speech listener (output) | Output tokens × per-million rate | `GEMINI_PRICE_OUT_PER_M` = `$7.50` |

Because three services (`kopichat-telephony`, `kopichat-analyzer`, and `kopichat-api`) read and update the same monthly ledger, environment parsing lives in one shared function: `loadBudgetSettings()` in `packages/core/src/budgetGuard.ts`. Keeping identical rate settings across all three services ensures the monthly total remains consistent.

### Why rates are Vertex AI list prices, not promotional invoice prices

The configured numbers represent **Vertex AI gross list prices**, not net discounted invoice charges (see §2 and `docs/adr/0003-price-the-ledger-at-list-not-at-the-invoice.md`):

| Model | Component | List price / 1M tokens |
| --- | --- | --- |
| `gemini-3.8-flash` (`global`) | Input (text / image / video / audio) | **$1.50** |
| | Text output (response + reasoning) | **$7.50** |
| `gemini-3.8-live` (`us-central1`, non-global) | Audio input | **$3.00** |
| | Audio output | **$12.00** |
| | Text input | `$0.75` |
| | Text output (response + reasoning) | `$4.50` |

- **Promotional Flash rates (`$0.75 / $3.75`) are credits, not list prices.** Promotional discounts are issued as 50% credits back on net spend against the `$1.50 / $7.50` list rate. Once promotional windows end, standard list prices apply directly. Using `$1.50 / $7.50` keeps one accurate baseline with no expiry date to forget.
- **Gemini Live has no promotional discount.** `kopichat-voice-gateway` runs in `us-central1` (`GEMINI_LOCATION` in `services/voice-gateway/src/config.ts`), matching the non-global row. Post-call review runs on `global`.
- **Vertex AI pricing differs from AI Studio.** KopiChat calls Vertex AI through `@google/genai` on Google Cloud (`vertexai: true`), where Google Cloud credits and Vertex AI Spend Caps apply.

### How the `$0.15/min` Live bound is derived

Vertex AI bills Gemini Live by the token, not by the minute. At **25 audio tokens per second**, one minute of audio is 1,500 tokens per direction—only `$0.0225/min` if counted once. However, `computeCallHoldMicros()` must reserve worst-case budget **before Twilio dials**, when the only known upper bound is `MAX_CONVERSATION_SEC`.

Crucially, Gemini Live **re-bills the full accumulated session context on every turn** as input audio tokens, so total call cost grows **quadratically with call duration**. At the default `MAX_CONVERSATION_SEC` of 480 seconds (8 minutes) and ~15-second turns (~16 re-billings), effective cost reaches roughly **`$0.09/min`**. Setting the default bound to **`$0.15/min`** adds headroom for shorter turns and for deployments that raise `MAX_CONVERSATION_SEC` toward its 900-second maximum. Because cost scales quadratically with duration, a per-minute rate calibrated at the cap conservatively over-counts shorter calls—the safe direction for a spend ceiling. Fractional micro-dollars always round up (`Math.ceil`), and context caching discounts are not assumed.

## 2. Reconciling ledger estimates, invoice net spend, and Spend Cap gross spend

When auditing a heavy month of Vertex AI usage (for example, ~4.58M Flash input tokens, ~2.44M Flash output tokens, ~172K Live input tokens, and ~17.5K Live output tokens), three different figures appear across tools—and can diverge by **2.7×** if the ledger uses outdated or discounted prices (shown below in USD and approximate SGD at `S$1.34/USD`):

| Pricing basis | Flash | Live | Total (USD) | Approx. SGD (`@1.34`) |
| --- | --- | --- | --- | --- |
| Legacy Gemini 2.5 rates (`$0.50 / $3.00`) | `$9.60` | `$0.14` | **`$9.74`** | `S$13.05` |
| Promotional net invoice (`$0.75 / $3.75`) | `$12.57` | `$0.73` | **`$13.29`** | `S$17.81` |
| Vertex AI gross list (`$1.50 / $7.50`) | `$25.14` | `$0.73` | **`$25.86`** | `S$34.65` |

- Outdated per-token rates under-count actual Vertex gross list spend by **2.66×** (`$25.86 / $9.74`).
- Total Google Cloud credit burn across a project also includes non-Vertex services (Cloud Run, Firestore, Cloud Storage, Cloud Monitoring, and evaluation TTS), so it measures a broader scope than Vertex AI alone.
- **Only the gross list-price figure triggers Google Cloud's Spend Cap.** Cloud Billing Spend Cap budgets enforce `creditTypesTreatment: EXCLUDE_ALL_CREDITS` against gross list cost:
  1. **Zero out-of-pocket spend still trips the cap.** Even when promotional or free-trial credits fully cover the bill, the Spend Cap counts gross list spend and cuts off `aiplatform.googleapis.com` once reached.
  2. **Promotional discounts do not slow down the Spend Cap.** Because a 50% credit is excluded, budgeting at discounted net rates fills Google's Spend Cap twice as fast as the app expects.

Pricing the application ledger at Vertex AI list rates keeps our arithmetic aligned with the only mechanism that can forcibly terminate live calls.

## 3. Ordering the two ceilings

**Design rule: KopiChat's application ceiling must always fire first.** When the application cap trips, routine daily calls simply stop being dialled—no senior's phone rings into a broken line. Google's Spend Cap exists only as a last-resort safety net in case of a bug or runaway script.

| Ceiling | USD | Approx. SGD (`@1.34`) |
| --- | --- | --- |
| Google Cloud Spend Cap (`aiplatform.googleapis.com`) | `$100` | `S$134` (e.g. `135SGD` budget) |
| App `AI_MONTHLY_CAP_USD` | `$70` | `S$94` |
| **App stop threshold** (`× AI_SPEND_STOP_FRACTION` 0.9) | **`$63`** | **`S$85`** |
| Headroom below Google Spend Cap | **`$37`** | **`S$50` (37% of Spend Cap)** |

- Google's Spend Cap sits at roughly **1.59×** the app's `$63` (~`S$85`) routine-call stop point.
- Even if the USD/SGD exchange rate shifts substantially (for instance to `S$1.55/USD` on a `S$135` SGD-denominated billing budget, equivalent to `$87.10`), the `$63` stop point still leaves ~28% headroom below the Spend Cap.
- Setting `AI_MONTHLY_CAP_USD` to `$70` rather than `$100` leaves deliberate room for exchange-rate drift, unrecorded usage from crashed processes, and ad-hoc developer scripts—distinct from the 10% `AI_SPEND_STOP_FRACTION` buffer reserved for in-flight call reservations.

## 4. Atomic reservation and settlement

The ledger is stored in Firestore at `spend/{YYYY-MM}` (one document per UTC month), holding `spentMicros` (settled spend) and `leases` (in-flight holds):

```text
Before dialling    holdBudgetMicros() reserves worst-case call cost (aborts dial if insufficient)
       ↓
Call completed     finalizeCallBudget() / finalizeBudgetHold() settles using Twilio call duration
       ↓
Analysis finished  recordDirectSpend() adds actual input + output tokens directly (no reservation)
```

- **Atomic reservations.** Checking available headroom and appending a lease happen inside a single Firestore transaction (just like `acquireLineLock` prevents duplicate dials), so concurrent scheduled calls cannot oversubscribe the last dollar of budget.
- **Worst-case hold.** Because `kopichat-voice-gateway` enforces `MAX_CONVERSATION_SEC`, `computeCallHoldMicros()` computes the maximum possible voice cost plus an estimated post-call review (`20,000` input tokens and `10,000` output tokens, reflecting Gemini reasoning tokens in output).
- **Idempotent settlement.** Twilio status callbacks can be delivered more than once; settling an already-released lease is a no-op. If Twilio omits duration, the full reserved hold is settled rather than treating unknown spend as free.
- **Abandoned holds are forfeited, not refunded.** `expireAbandonedHolds()` converts any lease older than 6 hours (`leaseMaxAgeMs`) into settled spend so repeated crashes can never artificially refill the budget.
- **Post-call analysis records directly without blocking.** Once a call has already occurred, reviewing it for clinical signals (I1–I5) should never be rejected by the budget. Both `GeminiCallReviewer` (`services/analyzer/src/model.ts`) and `GeminiSpeechListener` (`services/analyzer/src/voice.ts`, which sends audio to measure speech features) report token usage into `spend/{YYYY-MM}`.

## 5. Behaviour when the ceiling is reached

- **Only routine daily check-in calls pause.** `executeOutboundCall` in `services/telephony/src/calls.ts` returns `skipped / budget_exhausted` and records `failure.code = 'budget_exhausted'` on the attempt so the omission is visible and auditable.
- **The I1 acute emergency path is never blocked.** Emergency detection, SMS/voice/email/push alerts to next-of-kin and AAC staff, and emergency conference bridging run unconditionally without consulting the budget.
- **Visible to AAC staff once paused.** When `evaluateMonthlyBudget().paused` is true, the triage queue header displays: *"New check-in calls have stopped for this month. Emergency contact is unaffected."*
- **Amounts stay hidden from routine staff views.** `GET /api/spend` (`presentBudgetNotice` in `services/api/src/views.ts`) does not expose dollar amounts, caps, or percentages to standard organisation staff because the spend ledger is deployment-wide rather than per-AAC. Operators inspect `spend/{YYYY-MM}` in Firestore and Google Cloud Billing directly.
- **90% stop threshold (`AI_SPEND_STOP_FRACTION = 0.9`).** Routine calls pause at `$63` (~`S$85`) of the `$70` (~`S$94`) cap, leaving 10% for calls already in progress and minor variance against Google's metered billing.

## 6. Google Cloud Billing (secondary protection)

The application ledger requires the services to be running correctly; Google Cloud Billing provides an independent backstop:

```bash
# Find your billing account ID with `gcloud billing accounts list`.
# Use your billing account currency (for example 135SGD or 100USD).
gcloud billing budgets create \
  --billing-account="$BILLING_ACCOUNT_ID" \
  --display-name="kopichat-monthly" \
  --budget-amount=135SGD \
  --threshold-rule=percent=0.5 \
  --threshold-rule=percent=0.9 \
  --threshold-rule=percent=1.0 \
  --filter-projects="projects/$GOOGLE_CLOUD_PROJECT"
```

Standard budget threshold alerts notify operators but **do not block API traffic**.

### Cloud Billing Spend Cap

Google Cloud's **Spend Cap** feature (when enabled on `aiplatform.googleapis.com`) actively blocks API calls once gross list spend exceeds the configured limit. When triggered mid-call, Gemini Live drops the active websocket with:

```text
closed: 1008 Spend cap breached for project: projects/<PROJECT_NUMBER> for service: aiplatform.googleapis.com
```

Always keep any Google Cloud Spend Cap **strictly higher** than KopiChat's `$63` (~`S$85`) application stop point (§3). Because the application cannot query the Billing Budgets API directly, KopiChat pairs the ledger with a runtime circuit breaker (§6.1) to prevent repeated failed dials if an external cap or quota is ever hit.

### 6.1 Voice Gateway circuit breaker

Whether a failure comes from a billing cap, quota exhaustion, IAM permission error, or misconfigured model ID, the telephony service cannot know that Vertex AI is rejecting sessions until the first live call fails. KopiChat records that first failure and stops dialling subsequent seniors:

- `kopichat-voice-gateway` classifies unexpected Live API close reasons using `categorizeVoiceError()` (`packages/core/src/voiceBreaker.ts`) and writes the state to Firestore at `service/gateway`.
- **Systemic** failures (`closed: 1008`, `spend cap`, `billing`, `quota`, `resource_exhausted`, `permission_denied`, `unauthenticated`, `not_found`) trip the breaker on the **first** failure. **Transient** network drops require `GATEWAY_TRANSIENT_FAILURES` (default 3) consecutive failures before tripping.
- While tripped, `executeOutboundCall` returns `skipped / gateway_unavailable` and **does not ring the senior's phone**.
- Every `GATEWAY_COOLDOWN_SEC` (default 900 seconds / 15 minutes), a single probe is permitted; a healthy conversation clears the breaker immediately via `resetVoiceBreaker()`.
- **The I1 emergency path is never gated by the breaker.**
- Seniors who could not be reached appear at the top of the AAC staff triage queue (`packages/core/src/missedCheckIn.ts`) so silent misses never go unnoticed.

See `docs/adr/0002-do-not-dial-a-call-we-know-cannot-work.md` for full details.

## 7. Evaluation script spend

Offline evaluation scripts (`services/analyzer/eval/run.ts`, `r12-run.ts`, `seed-demo.ts`) can consume far more Gemini tokens in a single afternoon than days of routine check-in calls. All evaluation runners share `services/analyzer/eval/spend.ts` (`openEvalSpend`, `EvalSpend`), which writes every review's token usage to the real Firestore `spend/{YYYY-MM}` ledger rather than a throwaway in-memory store:

- Every run prints a one-line monthly budget banner (`spendBanner`) before sending any requests.
- A run is refused automatically if the month is **already past the 90% stop threshold** (where routine calls have already paused) or if the Firestore ledger cannot be read—preventing uncounted runs (typically `S$5–S$10` / `$4–$7` each) from silently pushing the project into Google's Spend Cap.
- An operator at the terminal can pass `--ignore-budget` to override the refusal when an evaluation is urgently needed; usage is still recorded to the ledger whenever Firestore is reachable.

## 8. Configuration reference

| Environment variable | Default | Services |
| --- | --- | --- |
| `AI_MONTHLY_CAP_USD` | `70` (~S$94) | `kopichat-telephony`, `kopichat-analyzer`, `kopichat-api` |
| `AI_SPEND_STOP_FRACTION` | `0.9` ($63 / ~S$85 stop) | `kopichat-telephony`, `kopichat-analyzer`, `kopichat-api` |
| `GEMINI_LIVE_PRICE_PER_MIN` | `0.15` | `kopichat-telephony`, `kopichat-analyzer`, `kopichat-api` |
| `GEMINI_PRICE_IN_PER_M` | `1.5` | `kopichat-telephony`, `kopichat-analyzer`, `kopichat-api` |
| `GEMINI_PRICE_OUT_PER_M` | `7.5` | `kopichat-telephony`, `kopichat-analyzer`, `kopichat-api` |
| `GATEWAY_COOLDOWN_SEC` | `900` | `kopichat-telephony`, `kopichat-voice-gateway` |
| `GATEWAY_TRANSIENT_FAILURES` | `3` | `kopichat-telephony`, `kopichat-voice-gateway` |

Keep all five spend variables identical across `kopichat-telephony`, `kopichat-analyzer`, and `kopichat-api`. `kopichat-voice-gateway` (in `us-central1`) and `kopichat-notifier` do not write to the spend ledger.

### Updating environment variables on Cloud Run

Defaults in `loadBudgetSettings()` already match the values above on a fresh deploy. To override existing Cloud Run environment variables in place without wiping other settings, use `--update-env-vars` (note that `infra/deploy-*.sh` uses `--set-env-vars`, which replaces the full set):

```bash
REGION=asia-southeast1
SPEND='AI_MONTHLY_CAP_USD=70,AI_SPEND_STOP_FRACTION=0.9,GEMINI_LIVE_PRICE_PER_MIN=0.15,GEMINI_PRICE_IN_PER_M=1.5,GEMINI_PRICE_OUT_PER_M=7.5'

gcloud run services update kopichat-telephony --region "$REGION" --update-env-vars "$SPEND"
gcloud run services update kopichat-analyzer  --region "$REGION" --update-env-vars "$SPEND"
gcloud run services update kopichat-api       --region "$REGION" --update-env-vars "$SPEND"
```

Verify the active values:

```bash
for s in kopichat-telephony kopichat-analyzer kopichat-api; do
  echo "== $s"
  gcloud run services describe "$s" --region "$REGION" \
    --format='value(spec.template.spec.containers[0].env)' | tr ';' '\n' | grep -E 'AI_|GEMINI_PRICE|GEMINI_LIVE'
done
```

## 9. Known limitations and unverified assumptions

- **Ledger vs Google Cloud invoice.** The ledger deliberately tracks Vertex AI gross list prices rather than net discounted invoice line items; reconcile monthly invoices separately in Cloud Billing.
- **Estimated Live re-billing multiplier.** The `$0.15/min` bound is derived from observed Live input-to-output token ratios (~9.8:1) rather than per-turn token telemetry reported back from `kopichat-voice-gateway` to `kopichat-telephony` (see `docs/adr/0003-price-the-ledger-at-list-not-at-the-invoice.md`).
- **Foreign exchange rates.** Comparing a USD-denominated application ledger against an SGD-denominated Cloud Billing Spend Cap assumes an approximate `S$1.34/USD` rate; Google Cloud's actual billing FX rate can vary.
- **Deployment-wide ledger.** Monthly AI spend is tracked across the whole deployment rather than partitioned per AAC organisation (`ADR 0004`).
- **End-to-end production cap testing.** Budget exhaustion and circuit-breaker transitions are covered by unit tests (`packages/core/test/budgetGuard.test.ts`, `packages/core/test/voiceBreaker.test.ts`, `services/telephony/test/calls.test.ts`), while live observation of `$63` firing ahead of a cloud Spend Cap depends on production traffic volume.
