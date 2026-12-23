#!/usr/bin/env bash
# Turns Cloud Scheduler dispatch ON: resumes the `kopichat-dispatch` job, or creates it (a created job is enabled
# and fires within a minute). This is the one place in the repository that does that. The deploy scripts
# (deploy-voice-gateway.sh, deploy-telephony.sh, deploy-code.sh) only ever PAUSE it.
#
# REQUIRES BOTH, and refuses to start without the confirmation:
#   1. Gate C passed (plan 3.7 C2): an owner-approved confirmation call, on the exact configuration that will serve
#      scheduled traffic, showed `accepted:<label>`.
#   2. The owner's explicit approval to enable scheduled calls (a separate decision from the deploy and from the call).
# Setting the variable below is how you state that both are true; it is not a check that they are.
#
# It then re-reads Gate B (read-only, both services) and enables dispatch only if that still passes.
#
#   PROJECT_ID=... STREAM_SIGNATURE_FORMS=wss+wss_slash TWILIO_AUTH_TOKEN_SECRET_VERSION=3 \
#     [TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION=4] [REGION=asia-southeast1] [GATEWAY_REGION=us-central1] \
#     GATE_C_CONFIRMED=gate-c-passed-owner-approved ./infra/enable-dispatch.sh
set -euo pipefail

CONFIRMATION=gate-c-passed-owner-approved
if [[ "${GATE_C_CONFIRMED:-}" != "$CONFIRMATION" ]]; then
  echo "Refusing to enable Cloud Scheduler dispatch: Gate C (an owner-approved confirmation call on this exact configuration) and the owner approval to enable scheduled calls are required." >&2
  echo "Once both are true, set GATE_C_CONFIRMED=${CONFIRMATION}. Nothing was changed." >&2
  exit 1
fi

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
: "${STREAM_SIGNATURE_FORMS:?Set STREAM_SIGNATURE_FORMS to the approved forms, for the Gate B read-back}"
: "${TWILIO_AUTH_TOKEN_SECRET_VERSION:?Set TWILIO_AUTH_TOKEN_SECRET_VERSION to the approved pinned version, for the Gate B read-back}"
REGION="${REGION:-asia-southeast1}"
GATEWAY_REGION="${GATEWAY_REGION:-us-central1}"
SERVICE=kopichat-telephony
INVOKER_SA="kopichat-tasks@${PROJECT_ID}.iam.gserviceaccount.com"

cd "$(dirname "$0")/.."
source infra/lib.sh

node infra/stream-config.mjs gate-a-telephony
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')"
URL="https://${SERVICE}-${PROJECT_NUMBER}.${REGION}.run.app"

echo "==> Gate B (read-only, both services)"
REGION="$REGION" GATEWAY_REGION="$GATEWAY_REGION" infra/gate-b-readback.sh || {
  echo "Gate B did not pass: dispatch was NOT enabled." >&2
  exit 1
}

echo "==> Enabling dispatch"
state="$(dispatch_state "$PROJECT_ID" "$REGION")" || { echo "Cannot tell whether ${DISPATCH_JOB} exists: dispatch was NOT enabled." >&2; exit 1; }
if [[ -n "$state" ]]; then
  gcloud scheduler jobs resume "$DISPATCH_JOB" --project "$PROJECT_ID" --location "$REGION" >/dev/null
else
  gcloud scheduler jobs create http "$DISPATCH_JOB" --project "$PROJECT_ID" --location "$REGION" --schedule "* * * * *" --time-zone Etc/UTC \
    --uri "${URL}/tasks/dispatch" --http-method POST --oidc-service-account-email "$INVOKER_SA" --oidc-token-audience "$URL" --attempt-deadline 60s >/dev/null
fi
echo "Cloud Scheduler job ${DISPATCH_JOB} is enabled."
