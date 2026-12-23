#!/usr/bin/env bash
# READ-ONLY. Gate B of plan 3.7: reads back the deployed gateway and telephony services (and, for a
# drill, the call queue) and checks B1 to B4. It runs only `describe` commands and prints check ids,
# pass or fail and fixed reason codes: never a value from either document (telephony's environment
# holds a phone number). The describe output goes to a mode-700 temporary directory that is removed on exit.
#
# Called by deploy-voice-gateway.sh (after telephony is attached) and enable-dispatch.sh, or run by hand after an
# approved deploy, before any call. Nothing in the repository runs it unprompted.
#
#   PROJECT_ID=... STREAM_SIGNATURE_FORMS=wss+wss_slash TWILIO_AUTH_TOKEN_SECRET_VERSION=3 \
#     [TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION=4] [EXPECTED_STREAM_URL=wss://...] [GATE_B_DRILL=1 [CALL_QUEUE=outbound-calls]] \
#     ./infra/gate-b-readback.sh
#
# The expected values are the ones the deploy was approved with. EXPECTED_STREAM_URL (the derived URL), when set, must equal both services' URLs exactly. GATE_B_DRILL=1 also expects the call
# queue at maxAttempts 1 and maxRetryDuration 0s (B4); an absent duration is reported unconfirmed.
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
: "${STREAM_SIGNATURE_FORMS:?Set STREAM_SIGNATURE_FORMS to the approved forms}"
: "${TWILIO_AUTH_TOKEN_SECRET_VERSION:?Set TWILIO_AUTH_TOKEN_SECRET_VERSION to the approved pinned version}"
REGION="${REGION:-asia-southeast1}"
GATEWAY_REGION="${GATEWAY_REGION:-us-central1}"

cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT

gcloud run services describe kopichat-voice-gateway --project "$PROJECT_ID" --region "$GATEWAY_REGION" --format=json >"$tmp/gateway.json"
gcloud run services describe kopichat-telephony --project "$PROJECT_ID" --region "$REGION" --format=json >"$tmp/telephony.json"
QUEUE_ARG=()
if [[ "${GATE_B_DRILL:-}" == 1 ]]; then
  gcloud tasks queues describe "${CALL_QUEUE:-outbound-calls}" --project "$PROJECT_ID" --location "$REGION" --format=json >"$tmp/queue.json"
  QUEUE_ARG=("$tmp/queue.json")
fi
node infra/stream-config.mjs gate-b "$tmp/gateway.json" "$tmp/telephony.json" "${QUEUE_ARG[@]}"
