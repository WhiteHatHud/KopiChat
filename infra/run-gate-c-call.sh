#!/usr/bin/env bash
# Gate C (plan 3.7 C2), the confirmation call, WITHOUT releasing the call queue.
#
# Resuming `outbound-calls` for one confirmation call would also dispatch every queued scheduled dial, retry and staff
# request. So the queue stays PAUSED for the whole of Gate C. Cloud Tasks `tasks.run` dispatches one named task even
# when its queue is PAUSED (https://docs.cloud.google.com/tasks/docs/reference/rest/v2/projects.locations.queues.tasks/run),
# and a paused queue accepts new tasks. The procedure:
#   1. Staff makes ONE "Call now" to a registered test phone. The task is enqueued on the paused queue.
#   2. The operator lists the queue (read-only), takes the task id of that one task, and runs this script with it:
#        PROJECT_ID=... STREAM_SIGNATURE_FORMS=... TWILIO_AUTH_TOKEN_SECRET_VERSION=... GATE_C_TASK=<task id> \
#          [REGION=asia-southeast1] [GATEWAY_REGION=us-central1] ./infra/run-gate-c-call.sh
# This script (a) refuses unless the queue reads PAUSED, (b) reads Gate B on both services, (c) lists the queue's tasks
# (read-only) and requires GATE_C_TASK to be exactly one of them, (d) runs that one task with `gcloud tasks run`,
# (e) re-reads the queue and fails loudly unless it is still PAUSED, and (f) never resumes the queue or touches the scheduler.
#
# `tasks.run` is documented "for manual debugging"; using it here is an owner-approved operational step, and this script
# is run only with that approval. On a non-2xx answer the task's schedule time is reset and a PAUSED queue will not
# dispatch it again: the confirmation call is NOT retried automatically while paused. Re-run only with the owner's approval.
#
# This script does NOT confirm Gate C and prints no GATE_C_CONFIRMED value. It prints the serving revisions it read
# BEFORE `tasks run`: a rollout could land in between, so that is a snapshot, not proof of what served the call.
# Gate C is confirmed by the operator only after SEEING `accepted:<label>` for this call in the gateway logs and
# checking, in the logs of that same call, that the revisions match the snapshot, and only with the owner's approval
# to enable scheduled calls. The operator then composes
# GATE_C_CONFIRMED=<PROJECT_ID>:<gateway revision>:<telephony revision> for infra/enable-dispatch.sh from that observation.
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
: "${STREAM_SIGNATURE_FORMS:?Set STREAM_SIGNATURE_FORMS to the approved forms, for the Gate B read-back}"
: "${TWILIO_AUTH_TOKEN_SECRET_VERSION:?Set TWILIO_AUTH_TOKEN_SECRET_VERSION to the approved pinned version, for the Gate B read-back}"
: "${GATE_C_TASK:?Set GATE_C_TASK to the id of the one Call now task in the outbound-calls queue}"
# One bare task id: no separators, no path, nothing a flag could be mistaken for.
if [[ ! "$GATE_C_TASK" =~ ^[A-Za-z0-9_][A-Za-z0-9_-]{0,499}$ ]]; then
  echo "GATE_C_TASK must be exactly one task id (letters, digits, _ and -). Nothing was changed." >&2
  exit 1
fi
REGION="${REGION:-asia-southeast1}"
GATEWAY_REGION="${GATEWAY_REGION:-us-central1}"

cd "$(dirname "$0")/.."
source infra/lib.sh

node infra/stream-config.mjs gate-a-telephony
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')"
EXPECTED_STREAM_URL="$(node infra/stream-config.mjs url "$PROJECT_NUMBER" "$GATEWAY_REGION")"
export EXPECTED_STREAM_URL

echo "==> Call queue (must be PAUSED)"
queue="$(queue_state "$PROJECT_ID" "$REGION")" || { echo "Cannot read the state of ${CALL_QUEUE_NAME}. Nothing was run." >&2; exit 1; }
if [[ "$queue" != PAUSED ]]; then
  echo "The call queue ${CALL_QUEUE_NAME} reads '${queue}', not PAUSED. Gate C runs on the paused queue so that nothing else is dispatched. Nothing was run." >&2
  exit 1
fi

echo "==> Gate B (read-only, both services)"
tmp="$(mktemp -d)"
chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT
read_services "$PROJECT_ID" "$GATEWAY_REGION" "$REGION" "$tmp" || { echo "Cannot read the services. Nothing was run." >&2; exit 1; }
gate_b_check "$PROJECT_ID" "$REGION" "$tmp" || { echo "Gate B did not pass. Nothing was run." >&2; exit 1; }
REVISIONS="$(node infra/stream-config.mjs serving-revisions "$tmp/gateway.json" "$tmp/telephony.json")" || { echo "Nothing was run." >&2; exit 1; }

echo "==> Task (read-only list)"
names="$(gcloud tasks list --queue "$CALL_QUEUE_NAME" --location "$REGION" --project "$PROJECT_ID" --format 'value(name)')" || { echo "Cannot list the tasks in ${CALL_QUEUE_NAME}. Nothing was run." >&2; exit 1; }
found=""
while IFS= read -r name; do
  [[ "$name" == */queues/${CALL_QUEUE_NAME}/tasks/${GATE_C_TASK} ]] && found=1
done <<<"$names"
[[ -n "$found" ]] || { echo "No task ${GATE_C_TASK} in ${CALL_QUEUE_NAME}: make one Call now first and pass its task id. Nothing was run." >&2; exit 1; }

echo "==> Running that one task (the queue stays PAUSED)"
gcloud tasks run "$GATE_C_TASK" --queue "$CALL_QUEUE_NAME" --location "$REGION" --project "$PROJECT_ID" >/dev/null || {
  echo "gcloud tasks run failed. The queue was not resumed and the task is not retried automatically while paused; re-run only with the owner's approval." >&2
  exit 1
}

queue="$(queue_state "$PROJECT_ID" "$REGION")" || { echo "Cannot re-read the state of ${CALL_QUEUE_NAME} after the run: treat it as NOT paused and check it now." >&2; exit 1; }
if [[ "$queue" != PAUSED ]]; then
  echo "The call queue ${CALL_QUEUE_NAME} reads '${queue}' after the run, not PAUSED. Pause it now: gcloud tasks queues pause ${CALL_QUEUE_NAME} --project ${PROJECT_ID} --location ${REGION}" >&2
  exit 1
fi

echo "Ran task ${GATE_C_TASK}. ${CALL_QUEUE_NAME} is still PAUSED and was not resumed; the call is not retried automatically while paused."
echo "Serving revisions read BEFORE the run (gateway:telephony): ${REVISIONS}. This is a snapshot, not proof of what served the call."
echo "Gate C is NOT confirmed by this script. Confirm it only after you have seen accepted:<label> for THIS call in the"
echo "gateway logs, and checked in the logs of that same call that the gateway and telephony revisions match the snapshot."
echo "Only then, and only with the owner's approval to enable scheduled calls, compose"
echo "GATE_C_CONFIRMED as <PROJECT_ID>:<gateway revision>:<telephony revision> for infra/enable-dispatch.sh."
