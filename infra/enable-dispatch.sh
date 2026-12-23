#!/usr/bin/env bash
# Turns Cloud Scheduler dispatch ON: resumes the `kopichat-dispatch` job, or creates it (a created job is enabled
# and fires within a minute). This is the one place in the repository that does that. The deploy scripts
# (deploy-voice-gateway.sh, deploy-telephony.sh, deploy-code.sh) only ever PAUSE it.
#
# REQUIRES BOTH, and refuses to start without the confirmation:
#   1. Gate C passed (plan 3.7 C2): an owner-approved confirmation call, run with infra/run-gate-c-call.sh on the exact
#      configuration that will serve scheduled traffic, showed `accepted:<label>`.
#   2. The owner's explicit approval to enable scheduled calls (a separate decision from the deploy and from the call).
# The confirmation is bound to the target and the revisions it was observed on:
#   GATE_C_CONFIRMED=<PROJECT_ID>:<gateway serving revision>:<telephony serving revision>
# (run-gate-c-call.sh prints the revisions that served the call, not this value: compose it yourself only after you have
# seen accepted:<label> on those revisions). This script reads the revisions that serve now (read-only) and refuses on any mismatch, so a stale
# export cannot carry across projects or revisions. Setting the variable states that both are true; it does not check that.
#
# It then re-reads Gate B (read-only, both services) and enables dispatch only if that still passes AND the call
# queue (`outbound-calls`) reads RUNNING. The deploy scripts leave that queue paused, and it stays paused through Gate C:
# the confirmation call runs on the PAUSED queue by task name (infra/run-gate-c-call.sh). Resuming it releases whatever
# is queued, so it is a separate, deliberate, owner-approved step AFTER Gate C: review the backlog, then
#   gcloud tasks queues resume outbound-calls --project <project> --location <telephony region>
# The emergency queue is never paused or resumed by any script here.
#
# After the resume or create it reads both services again. If the serving revisions changed in between (a rollout
# landed while this script ran) or Gate B no longer passes, it pauses the job again and fails. That narrows the window;
# it does not close it. Run this with ONE operator and no deploy or traffic change in flight on either service.
#
#   PROJECT_ID=... STREAM_SIGNATURE_FORMS=wss+wss_slash TWILIO_AUTH_TOKEN_SECRET_VERSION=3 \
#     [TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION=4] [REGION=asia-southeast1] [GATEWAY_REGION=us-central1] \
#     GATE_C_CONFIRMED=<PROJECT_ID>:<gateway revision>:<telephony revision> ./infra/enable-dispatch.sh
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
refuse_unconfirmed() {
  echo "Refusing to enable Cloud Scheduler dispatch: Gate C (an owner-approved confirmation call on this exact configuration) and the owner approval to enable scheduled calls are required." >&2
  echo "Once both are true, set GATE_C_CONFIRMED=${PROJECT_ID}:<gateway serving revision>:<telephony serving revision> (infra/run-gate-c-call.sh prints the revisions; compose it only after you have seen accepted:<label>). $1 Nothing was changed." >&2
  exit 1
}
# Shape and target first, with no gcloud call: three non-empty parts, the first being this project.
if [[ ! "${GATE_C_CONFIRMED:-}" =~ ^[^:[:space:]]+:[^:[:space:]]+:[^:[:space:]]+$ || "${GATE_C_CONFIRMED%%:*}" != "$PROJECT_ID" ]]; then
  refuse_unconfirmed "The value is not <PROJECT_ID>:<revision>:<revision> for this project."
fi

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
EXPECTED_STREAM_URL="$(node infra/stream-config.mjs url "$PROJECT_NUMBER" "$GATEWAY_REGION")"
export EXPECTED_STREAM_URL

echo "==> Gate B (read-only, both services) and the serving revisions"
tmp="$(mktemp -d)"
chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT
read_services "$PROJECT_ID" "$GATEWAY_REGION" "$REGION" "$tmp" || { echo "Cannot read the services: dispatch was NOT enabled." >&2; exit 1; }
gate_b_check "$PROJECT_ID" "$REGION" "$tmp" || {
  echo "Gate B did not pass: dispatch was NOT enabled." >&2
  exit 1
}
REVISIONS="$(node infra/stream-config.mjs serving-revisions "$tmp/gateway.json" "$tmp/telephony.json")" || { echo "Dispatch was NOT enabled." >&2; exit 1; }
if [[ "$GATE_C_CONFIRMED" != "${PROJECT_ID}:${REVISIONS}" ]]; then
  echo "GATE_C_CONFIRMED does not match the revisions serving now (gateway:telephony ${REVISIONS}). Gate C was observed on a different target or revision, so it says nothing about this one. Dispatch was NOT enabled; nothing was changed." >&2
  exit 1
fi

echo "==> Call queue"
queue="$(queue_state "$PROJECT_ID" "$REGION")" || { echo "Cannot read the state of the call queue ${CALL_QUEUE_NAME}: dispatch was NOT enabled." >&2; exit 1; }
if [[ "$queue" != RUNNING ]]; then
  echo "The call queue ${CALL_QUEUE_NAME} is not RUNNING, so dispatch was NOT enabled. It stays paused through Gate C. After Gate C passed and the owner approved, review its backlog, then resume it deliberately (gcloud tasks queues resume ${CALL_QUEUE_NAME} --project ${PROJECT_ID} --location ${REGION}) and run this script again." >&2
  exit 1
fi

echo "==> Enabling dispatch"
state="$(dispatch_state "$PROJECT_ID" "$REGION")" || { echo "Cannot tell whether ${DISPATCH_JOB} exists: dispatch was NOT enabled." >&2; exit 1; }
if [[ -n "$state" ]]; then
  gcloud scheduler jobs resume "$DISPATCH_JOB" --project "$PROJECT_ID" --location "$REGION" >/dev/null
else
  gcloud scheduler jobs create http "$DISPATCH_JOB" --project "$PROJECT_ID" --location "$REGION" --schedule "* * * * *" --time-zone Etc/UTC \
    --uri "${URL}/tasks/dispatch" --http-method POST --oidc-service-account-email "$INVOKER_SA" --oidc-token-audience "$URL" --attempt-deadline 60s >/dev/null
fi

echo "==> Re-reading both services after enabling dispatch"
# The job exists now (it was just resumed or created), so pause it directly and read the state back.
undo() {
  local after=""
  if gcloud scheduler jobs pause "$DISPATCH_JOB" --project "$PROJECT_ID" --location "$REGION" >/dev/null \
    && after="$(dispatch_state "$PROJECT_ID" "$REGION")" && [[ "$after" == PAUSED ]]; then
    echo "$1 Dispatch was paused again; ${DISPATCH_JOB} reads PAUSED." >&2
  else
    echo "$1 Pausing ${DISPATCH_JOB} again FAILED: pause it now: gcloud scheduler jobs pause ${DISPATCH_JOB} --project ${PROJECT_ID} --location ${REGION}" >&2
  fi
  exit 1
}
read_services "$PROJECT_ID" "$GATEWAY_REGION" "$REGION" "$tmp" || undo "Cannot re-read the services after enabling dispatch."
gate_b_check "$PROJECT_ID" "$REGION" "$tmp" || undo "Gate B no longer passes after enabling dispatch."
NOW="$(node infra/stream-config.mjs serving-revisions "$tmp/gateway.json" "$tmp/telephony.json")" || undo "Cannot read the serving revisions after enabling dispatch."
if [[ "$NOW" != "$REVISIONS" ]]; then
  undo "The serving revisions changed while dispatch was being enabled (gateway:telephony ${REVISIONS} -> ${NOW}); Gate C says nothing about the new ones."
fi
echo "Cloud Scheduler job ${DISPATCH_JOB} is enabled."
