#!/usr/bin/env bash
# Creates (or updates) everything the outbound call pipeline needs and deploys it.
# Safe to re-run. Usage: PROJECT_ID=my-project TWILIO_VOICE_FROM=+65... ./infra/deploy-telephony.sh
# (TWILIO_VOICE_FROM can be omitted on re-deploys; the running service's value is kept)
#
# Also required: TWILIO_AUTH_TOKEN_SECRET_VERSION, a pinned Secret Manager version of `twilio-auth-token`
# (never `latest`; the same version the gateway mounts, plan 7.2). Optional call-queue limits:
# CALL_QUEUE_MAX_ATTEMPTS (default 10, the current behaviour) and CALL_QUEUE_MAX_RETRY_DURATION
# (unset: the flag is not passed). The stream URL is not an input: it comes from the same definition
# deploy-voice-gateway.sh uses (infra/streamDeploy.mjs). Gate A (plan 3.7) runs before anything is changed.
#
# Cloud Scheduler dispatch is never enabled here. An existing `kopichat-dispatch` job is paused before anything is
# built or rolled out, updated while paused and confirmed PAUSED; a missing job is NOT created (a created job is
# enabled and fires within a minute). The `outbound-calls` queue is paused too and left paused (staff "Call now" and
# retries use it) and stays paused through the Gate C confirmation call, which infra/run-gate-c-call.sh runs by task name
# without resuming the queue; the emergency queue is not touched. infra/enable-dispatch.sh, a separate step that needs
# Gate B and an owner-confirmed Gate C bound to the serving revisions, creates or resumes the scheduler job.
#
# When the voice gateway already exists, this script re-points VOICE_STREAM_URL at it. It does so only after a
# gateway-side Gate B read-back passes, which needs STREAM_SIGNATURE_FORMS (the approved forms, `+` separated) and
# the same TWILIO_AUTH_TOKEN_SECRET_VERSION (and TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION if one is mounted).
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
REGION="${REGION:-asia-southeast1}"
SERVICE=kopichat-telephony
REPO=kopichat
QUEUE=outbound-calls
RUNTIME_SA="kopichat-telephony@${PROJECT_ID}.iam.gserviceaccount.com"
INVOKER_SA="kopichat-tasks@${PROJECT_ID}.iam.gserviceaccount.com"
BUILD_SA="kopichat-build@${PROJECT_ID}.iam.gserviceaccount.com"
SECRETS=(twilio-account-sid twilio-auth-token twilio-api-key-sid twilio-api-key-secret)

cd "$(dirname "$0")/.."
source infra/lib.sh

# Gate A (plan 3.7): the environment checks first, before any gcloud call; then one read-only call for
# the project number and the shared stream URL definition (A2, A3).
node infra/stream-config.mjs gate-a-telephony
GATEWAY_REGION="${GATEWAY_REGION:-us-central1}"
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')"
STREAM_URL="$(node infra/stream-config.mjs url "$PROJECT_NUMBER" "$GATEWAY_REGION")"
gcloud secrets versions describe "$TWILIO_AUTH_TOKEN_SECRET_VERSION" --secret twilio-auth-token --project "$PROJECT_ID" >/dev/null \
  || { echo "Secret twilio-auth-token has no version ${TWILIO_AUTH_TOKEN_SECRET_VERSION}." >&2; exit 1; }

# An existing gateway is only attached after it has been read back (plan 3.7 Gate B, gateway side): read-only and
# naming the project, so it runs before anything changes.
GATEWAY_EXISTS=""
if gcloud run services describe kopichat-voice-gateway --project "$PROJECT_ID" --region "$GATEWAY_REGION" >/dev/null 2>&1; then
  GATEWAY_EXISTS=1
  [[ -n "${STREAM_SIGNATURE_FORMS:-}" ]] || {
    echo "The voice gateway exists: set STREAM_SIGNATURE_FORMS (the approved forms) so it can be read back before telephony is pointed at it." >&2
    exit 1
  }
  gateway_readback "$PROJECT_ID" "$GATEWAY_REGION" "$STREAM_URL" || {
    echo "Gate B (gateway side) did not pass: the existing gateway is not the approved signing configuration. Nothing was changed." >&2
    exit 1
  }
fi

# Nothing above or below this point until the rendered strings are validated changes the local gcloud configuration:
# every read names the project, so a caller ID that fails validation leaves the owner's active project alone.
VOICE_FROM="$(twilio_number TWILIO_VOICE_FROM "$SERVICE" "$REGION" "$PROJECT_ID")"
URL="https://${SERVICE}-${PROJECT_NUMBER}.${REGION}.run.app"

# The complete --set-env-vars / --set-secrets strings are built and validated in Node (no delimiter collision, no
# duplicate or unexpected key, no FORCE_LIVE_DROP) before anything is changed. --set-env-vars replaces every
# variable, so VOICE_STREAM_URL is kept (conversation stays enabled) once the gateway exists. The breaker values
# are read from the environment inside the renderer: the gateway reads the same two, and a cooldown set on one
# service only means one of them is testing the fault against a window the other is not honouring. Set both or neither.
DERIVED=(
  "PUBLIC_BASE_URL=${URL}"
  "TWILIO_VOICE_FROM=${VOICE_FROM}"
  "GOOGLE_CLOUD_PROJECT=${PROJECT_ID}"
  "TASKS_LOCATION=${REGION}"
  "CALL_QUEUE=${QUEUE}"
  "TASKS_INVOKER_SA=${INVOKER_SA}"
  "TASK_CALLER_EMAILS=${INVOKER_SA}"
)
[[ -z "$GATEWAY_EXISTS" ]] || DERIVED+=("VOICE_STREAM_URL=${STREAM_URL}")
TELEPHONY_ENV="$(node infra/stream-config.mjs render telephony-env "${DERIVED[@]}")"
TELEPHONY_SECRETS="$(node infra/stream-config.mjs render telephony-secrets)"

gcloud config set project "$PROJECT_ID" >/dev/null

echo "==> Enabling APIs"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  cloudtasks.googleapis.com cloudscheduler.googleapis.com secretmanager.googleapis.com \
  firestore.googleapis.com iamcredentials.googleapis.com

# Before anything is built or rolled out, dispatch is paused and confirmed (the scheduler API is enabled just above,
# or the job could not be read). Nothing below enables it. The call queue is paused after it is created, below.
echo "==> Pausing dispatch"
pause_dispatch "$PROJECT_ID" "$REGION" || exit 1

echo "==> Checking prerequisites"
for s in "${SECRETS[@]}"; do
  gcloud secrets describe "$s" >/dev/null 2>&1 || { echo "Missing Secret Manager secret: $s" >&2; exit 1; }
done
gcloud firestore databases describe --database='(default)' >/dev/null 2>&1 \
  || { echo "Create a Firestore database (Native mode, ${REGION}) first." >&2; exit 1; }

echo "==> Service accounts"
ensure_sa() {
  gcloud iam service-accounts describe "$1@${PROJECT_ID}.iam.gserviceaccount.com" >/dev/null 2>&1 \
    || gcloud iam service-accounts create "$1" --display-name "$2"
}
ensure_sa kopichat-telephony "KopiChat telephony (Cloud Run runtime)"
ensure_sa kopichat-tasks "KopiChat Cloud Tasks / Scheduler invoker"
ensure_sa kopichat-build "KopiChat Cloud Build"

grant_project() {
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$1" --role "$2" --condition=None >/dev/null
}
grant_project "$RUNTIME_SA" roles/datastore.user
grant_project "$RUNTIME_SA" roles/cloudtasks.enqueuer
grant_project "$BUILD_SA" roles/artifactregistry.writer
grant_project "$BUILD_SA" roles/logging.logWriter
grant_project "$BUILD_SA" roles/storage.objectViewer
# Lets the service create tasks that carry an OIDC token for the invoker account.
gcloud iam service-accounts add-iam-policy-binding "$INVOKER_SA" \
  --member "serviceAccount:$RUNTIME_SA" --role roles/iam.serviceAccountUser >/dev/null
for s in "${SECRETS[@]}"; do
  gcloud secrets add-iam-policy-binding "$s" \
    --member "serviceAccount:$RUNTIME_SA" --role roles/secretmanager.secretAccessor >/dev/null
done

echo "==> Artifact Registry"
gcloud artifacts repositories describe "$REPO" --location "$REGION" >/dev/null 2>&1 \
  || gcloud artifacts repositories create "$REPO" --location "$REGION" --repository-format docker

echo "==> Cloud Tasks queue"
# Twilio's default outbound rate is 1 call per second.
# Both limits are knobs so the isolated verification queue can be set to one attempt and a zero retry
# duration by this script and read back (plan 4.2, Gate B4). Unset, nothing changes: 10 attempts, and
# no retry-duration flag, so an existing queue keeps the duration it has.
QUEUE_FLAGS=(--location "$REGION" --max-dispatches-per-second 1 --max-concurrent-dispatches 10
  --max-attempts "${CALL_QUEUE_MAX_ATTEMPTS:-10}" --min-backoff 10s --max-backoff 60s --max-doublings 3)
if [[ -n "${CALL_QUEUE_MAX_RETRY_DURATION:-}" ]]; then
  QUEUE_FLAGS+=(--max-retry-duration "$CALL_QUEUE_MAX_RETRY_DURATION")
fi
if gcloud tasks queues describe "$QUEUE" --location "$REGION" >/dev/null 2>&1; then
  gcloud tasks queues update "$QUEUE" "${QUEUE_FLAGS[@]}" >/dev/null
else
  gcloud tasks queues create "$QUEUE" "${QUEUE_FLAGS[@]}"
fi
# Paused, confirmed, and left paused: staff "Call now" and retries use this queue as well as the scheduled dispatch.
# Resuming it releases what is queued, so it is an explicit, reviewed operator step after Gate C (infra/enable-dispatch.sh);
# the Gate C call itself does not resume it (infra/run-gate-c-call.sh).
pause_call_queue "$PROJECT_ID" "$REGION" || exit 1

echo "==> Building image"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/telephony:$(date +%Y%m%d-%H%M%S)"
gcloud builds submit --config cloudbuild.yaml --service-account "projects/${PROJECT_ID}/serviceAccounts/${BUILD_SA}" \
  --substitutions "_SERVICE=telephony,_IMAGE=${IMAGE}" .

echo "==> Deploying Cloud Run"
# Public ingress is required for Twilio webhooks; /tasks/* checks Google OIDC tokens and
# /twilio/* checks Twilio signatures inside the app.
gcloud run deploy "$SERVICE" --image "$IMAGE" --region "$REGION" --service-account "$RUNTIME_SA" \
  --allow-unauthenticated --min-instances 1 --max-instances 10 --cpu 1 --memory 512Mi \
  --concurrency 80 --timeout 60 --cpu-boost \
  --set-env-vars "$TELEPHONY_ENV" \
  --set-secrets "$TELEPHONY_SECRETS"

echo "==> Cloud Scheduler (stays paused)"
# An existing job gets the current settings while it is paused; a missing one is not created here (see the header).
JOB_FLAGS=(--location "$REGION" --schedule "* * * * *" --time-zone Etc/UTC --uri "${URL}/tasks/dispatch"
  --http-method POST --oidc-service-account-email "$INVOKER_SA" --oidc-token-audience "$URL" --attempt-deadline 60s)
if [[ -n "$(dispatch_state "$PROJECT_ID" "$REGION")" ]]; then
  gcloud scheduler jobs update http "$DISPATCH_JOB" "${JOB_FLAGS[@]}" >/dev/null
  pause_dispatch "$PROJECT_ID" "$REGION" || exit 1
  echo "Cloud Scheduler job ${DISPATCH_JOB} is PAUSED."
else
  echo "Cloud Scheduler job ${DISPATCH_JOB} does not exist and was not created."
fi

echo "==> Health check"
curl -fsS "${URL}/health" || {
  echo "The telephony health check failed." >&2
  exit 1
}
echo

# With a gateway attached, both services are read back once more with the exact URL derived above: the gateway's
# PUBLIC_STREAM_URL and telephony's VOICE_STREAM_URL must each equal it (not merely each other).
if [[ -n "$GATEWAY_EXISTS" ]]; then
  echo "==> Gate B, gateway and telephony (exact stream URL)"
  EXPECTED_STREAM_URL="$STREAM_URL" GATEWAY_REGION="$GATEWAY_REGION" REGION="$REGION" infra/gate-b-readback.sh || {
    echo "Gate B did not pass after this deploy (the stream URL read back is not the derived one, or another check failed). Dispatch and the call queue remain paused: do not enable them." >&2
    exit 1
  }
fi
echo "Deployed: ${URL}"
echo "Dispatch and the call queue (${QUEUE}) stay paused. The Gate C confirmation call runs on the PAUSED queue (infra/run-gate-c-call.sh); scheduled calls are enabled only by infra/enable-dispatch.sh, after Gate B, an owner-confirmed Gate C and a deliberate, reviewed resume of the queue."
