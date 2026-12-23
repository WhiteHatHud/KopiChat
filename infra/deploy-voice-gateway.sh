#!/usr/bin/env bash
# Deploys the Voice Gateway (Twilio Media Streams <-> Gemini Live) and, once it has been read back and found
# ready, points telephony at it. Run deploy-telephony.sh first. Safe to re-run.
#
# Order (plan 3.7): Gate A before anything changes; dispatch (Cloud Scheduler) and the call queue confirmed PAUSED,
# because on a redeploy telephony already points at this URL; deploy; a FATAL health check; Gate B read-back of the
# gateway; only then telephony's VOICE_STREAM_URL; then Gate B over both services. Cloud Scheduler is never enabled
# here and the call queue is left paused: both wait for Gate C (an owner-approved confirmation call) and the
# operator steps in infra/enable-dispatch.sh. The emergency queue is never touched.
#
# Usage:
#   PROJECT_ID=my-project RECORDINGS_BUCKET=my-bucket \
#   STREAM_SIGNATURE_MODE=enforce STREAM_SIGNATURE_FORMS=wss+wss_slash \
#   TWILIO_AUTH_TOKEN_SECRET_VERSION=3 ./infra/deploy-voice-gateway.sh
#
# The Twilio stream signature settings are required and never defaulted (ADR 0009, plan 3.1/3.2):
#   STREAM_SIGNATURE_MODE             only `enforce` is accepted: no deployed revision accepts an unsigned upgrade
#   STREAM_SIGNATURE_FORMS            owner-approved labels joined by `+` (not a comma: gcloud splits on it)
#   TWILIO_AUTH_TOKEN_SECRET_VERSION  pinned Secret Manager version of `twilio-auth-token`, never `latest`
#   TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION (optional) pinned second version, for a rotation
# PUBLIC_STREAM_URL is not an input: it comes from the same definition deploy-telephony.sh uses
# (infra/streamDeploy.mjs). Gate A (plan 3.7) runs before the first gcloud call that changes anything, and every
# --set-env-vars / --set-secrets string is rendered and validated as a whole (infra/stream-config.mjs render) before that.
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
: "${RECORDINGS_BUCKET:?Set RECORDINGS_BUCKET to the Cloud Storage bucket for call recordings}"
# The Gemini Live model is served from us-central1; the gateway runs next to it.
REGION="${GATEWAY_REGION:-us-central1}"
TASKS_REGION="${REGION_TELEPHONY:-asia-southeast1}"
SERVICE=kopichat-voice-gateway
TELEPHONY=kopichat-telephony
REPO=kopichat
QUEUE=emergency-calls
RUNTIME_SA="kopichat-voice@${PROJECT_ID}.iam.gserviceaccount.com"
INVOKER_SA="kopichat-tasks@${PROJECT_ID}.iam.gserviceaccount.com"
BUILD_SA="kopichat-build@${PROJECT_ID}.iam.gserviceaccount.com"

cd "$(dirname "$0")/.."
source infra/lib.sh

# Gate A (plan 3.7), before anything is changed. Part 1 needs only the environment (A1, A5), so it
# runs before the first gcloud call of any kind.
node infra/stream-config.mjs gate-a-static
# Part 2 (A2, A3) needs the project number: one read-only call, then the one shared URL definition.
PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')"
STREAM_URL="$(node infra/stream-config.mjs url "$PROJECT_NUMBER" "$REGION")"
# The health check goes to the same host; it is not derived a second time.
GATEWAY_URL="https://${STREAM_URL#wss://}"
GATEWAY_URL="${GATEWAY_URL%/twilio/stream}"
TOKEN_SECRET=twilio-auth-token
gcloud secrets versions describe "$TWILIO_AUTH_TOKEN_SECRET_VERSION" --secret "$TOKEN_SECRET" --project "$PROJECT_ID" >/dev/null \
  || { echo "Secret ${TOKEN_SECRET} has no version ${TWILIO_AUTH_TOKEN_SECRET_VERSION}." >&2; exit 1; }
if [[ -n "${TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION:-}" ]]; then
  gcloud secrets versions describe "$TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION" --secret "$TOKEN_SECRET" --project "$PROJECT_ID" >/dev/null \
    || { echo "Secret ${TOKEN_SECRET} has no version ${TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION}." >&2; exit 1; }
fi

# Read-only lookups that feed the rendered environment, all naming the project (the active one is the owner's).
TELEPHONY_URL="$(gcloud run services describe "$TELEPHONY" --project "$PROJECT_ID" --region "$TASKS_REGION" --format 'value(status.url)' 2>/dev/null || true)"
[[ -n "$TELEPHONY_URL" ]] || { echo "Deploy ${TELEPHONY} first (infra/deploy-telephony.sh)." >&2; exit 1; }
# Must equal the telephony PUBLIC_BASE_URL: it is the OIDC audience of the emergency tasks.
TELEPHONY_URL="https://${TELEPHONY}-${PROJECT_NUMBER}.${TASKS_REGION}.run.app"
# Where the case and dashboard links in emergency and no-response notifications point.
APP_BASE_URL="${APP_BASE_URL:-$(web_origin)}"

# The complete --set-env-vars / --set-secrets strings are built and validated in Node (no delimiter collision, no
# duplicate or unexpected key, no FORCE_LIVE_DROP, nothing but the allowed variables) BEFORE anything is changed.
# --set-env-vars replaces every variable, so the links to the other services are kept once those services exist.
# FORCE_LIVE_DROP (the gateway's forced Live-socket drop test hook) is refused by Gate A: a deploy that serves signed
# streams carries no test hook (plan 3.7 A1), and nothing set by hand survives this script either.
# The breaker values are read from the environment inside the renderer: both services have to agree on the cooldown,
# so they are passed through only when set and the shared default stays in one place (loadVoiceBreakerConfig).
# The Gemini region and model are set explicitly rather than left to the code's defaults, so that which model is
# being called in which region is answerable from `gcloud run services describe`.
DERIVED=(
  "GOOGLE_CLOUD_PROJECT=${PROJECT_ID}"
  "GEMINI_LOCATION=${GEMINI_LOCATION:-$REGION}"
  "GEMINI_MODEL=${GEMINI_MODEL:-gemini-3.8-live}"
  "RECORDINGS_BUCKET=${RECORDINGS_BUCKET}"
  "TELEPHONY_BASE_URL=${TELEPHONY_URL}"
  "TASKS_LOCATION=${TASKS_REGION}"
  "EMERGENCY_QUEUE=${QUEUE}"
  "TASKS_INVOKER_SA=${INVOKER_SA}"
  "APP_BASE_URL=${APP_BASE_URL}"
  "PUBLIC_STREAM_URL=${STREAM_URL}"
)
if gcloud run services describe kopichat-notifier --project "$PROJECT_ID" --region "$TASKS_REGION" >/dev/null 2>&1; then
  DERIVED+=("NOTIFIER_BASE_URL=https://kopichat-notifier-${PROJECT_NUMBER}.${TASKS_REGION}.run.app" "NOTIFY_QUEUE=notifications")
fi
if gcloud run services describe kopichat-analyzer --project "$PROJECT_ID" --region "$TASKS_REGION" >/dev/null 2>&1; then
  DERIVED+=("ANALYZER_BASE_URL=https://kopichat-analyzer-${PROJECT_NUMBER}.${TASKS_REGION}.run.app" "ANALYSIS_QUEUE=call-analysis")
fi
GATEWAY_ENV="$(node infra/stream-config.mjs render gateway-env "${DERIVED[@]}")"
GATEWAY_SECRETS="$(node infra/stream-config.mjs render gateway-secrets)"
ATTACH_ENV="$(node infra/stream-config.mjs render telephony-attach "$STREAM_URL")"

gcloud config set project "$PROJECT_ID" >/dev/null

echo "==> Enabling APIs"
gcloud services enable aiplatform.googleapis.com storage.googleapis.com

echo "==> Checking prerequisites"
gcloud storage buckets describe "gs://${RECORDINGS_BUCKET}" >/dev/null \
  || { echo "Bucket gs://${RECORDINGS_BUCKET} not found." >&2; exit 1; }

# On a redeploy telephony already points at this gateway, so the new revision is on the live call path the moment it
# serves. Dispatch and the call queue are therefore paused, and confirmed, before anything is built or deployed.
echo "==> Pausing dispatch and the call queue"
pause_dispatch "$PROJECT_ID" "$TASKS_REGION" || { echo "Cloud Scheduler dispatch could not be confirmed paused. Nothing was deployed." >&2; exit 1; }
pause_call_queue "$PROJECT_ID" "$TASKS_REGION" || { echo "The call queue could not be confirmed paused. Nothing was deployed." >&2; exit 1; }

echo "==> Service account"
gcloud iam service-accounts describe "$RUNTIME_SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create kopichat-voice --display-name "KopiChat voice gateway (Cloud Run runtime)"
for role in roles/datastore.user roles/cloudtasks.enqueuer roles/aiplatform.user; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$RUNTIME_SA" --role "$role" --condition=None >/dev/null
done
# Recordings: write-only, limited to this bucket.
gcloud storage buckets add-iam-policy-binding "gs://${RECORDINGS_BUCKET}" \
  --member "serviceAccount:$RUNTIME_SA" --role roles/storage.objectCreator >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$INVOKER_SA" \
  --member "serviceAccount:$RUNTIME_SA" --role roles/iam.serviceAccountUser >/dev/null
# The Twilio token, on that one secret and not project-wide (plan 7.2).
gcloud secrets add-iam-policy-binding "$TOKEN_SECRET" \
  --member "serviceAccount:$RUNTIME_SA" --role roles/secretmanager.secretAccessor >/dev/null

echo "==> Emergency queue"
# Separate from outbound-calls so an emergency never waits behind the daily dial rate limit.
QUEUE_FLAGS=(--location "$TASKS_REGION" --max-dispatches-per-second 20 --max-concurrent-dispatches 20
  --max-attempts 20 --min-backoff 1s --max-backoff 10s --max-doublings 3)
if gcloud tasks queues describe "$QUEUE" --location "$TASKS_REGION" >/dev/null 2>&1; then
  gcloud tasks queues update "$QUEUE" "${QUEUE_FLAGS[@]}" >/dev/null
else
  gcloud tasks queues create "$QUEUE" "${QUEUE_FLAGS[@]}"
fi

echo "==> Building image"
IMAGE="${TASKS_REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/voice-gateway:$(date +%Y%m%d-%H%M%S)"
gcloud builds submit --config cloudbuild.yaml --service-account "projects/${PROJECT_ID}/serviceAccounts/${BUILD_SA}" \
  --substitutions "_SERVICE=voice-gateway,_IMAGE=${IMAGE}" .

echo "==> Deploying Cloud Run"
# Twilio cannot send Google credentials, so ingress is public; each stream must present the
# per-call token stored in Firestore. CPU stays allocated because audio flows over an open
# WebSocket between requests; the timeout bounds a single call.
gcloud run deploy "$SERVICE" --image "$IMAGE" --region "$REGION" --service-account "$RUNTIME_SA" \
  --allow-unauthenticated --min-instances 1 --max-instances 10 --cpu 1 --memory 1Gi \
  --concurrency 20 --timeout 3600 --no-cpu-throttling --cpu-boost \
  --set-env-vars "$GATEWAY_ENV" \
  --set-secrets "$GATEWAY_SECRETS"

echo "==> Health check"
# A failed check is fatal and stops here: `cmd && echo` would not (set -e ignores a failure in an && list), and the next
# step is the one that attaches the call path.
curl -fsS "${GATEWAY_URL}/health" || {
  echo "The gateway health check failed. This run did not change VOICE_STREAM_URL (on a redeploy telephony may already point at this gateway). Cloud Scheduler dispatch and the call queue are paused and stay paused." >&2
  exit 1
}
echo

echo "==> Gate B, gateway side (before telephony is attached)"
gateway_readback "$PROJECT_ID" "$REGION" "$STREAM_URL" || {
  echo "Gate B (gateway side) did not pass. This run did not change VOICE_STREAM_URL; dispatch and the call queue remain paused." >&2
  exit 1
}

echo "==> Pointing telephony at the gateway"
gcloud run services update "$TELEPHONY" --project "$PROJECT_ID" --region "$TASKS_REGION" \
  --update-env-vars "$ATTACH_ENV" >/dev/null

echo "==> Gate B, gateway and telephony"
# The gateway region goes first: assignments in a prefix list are expanded left to right, so naming REGION first would
# hand the gateway read the telephony region.
EXPECTED_STREAM_URL="$STREAM_URL" GATEWAY_REGION="$REGION" REGION="$TASKS_REGION" infra/gate-b-readback.sh || {
  echo "Gate B did not pass after telephony was pointed at the gateway. Dispatch and the call queue remain paused: do not enable them." >&2
  exit 1
}

echo "Deployed: ${GATEWAY_URL}"
echo "Gate B passed on both services. Cloud Scheduler dispatch and the call queue (${CALL_QUEUE_NAME}) are PAUSED and this script leaves them paused."
echo "Next: Gate C, an owner-approved confirmation call on this exact configuration (staff Call now to a registered test phone, accepted:<label>)."
echo "The queue STAYS PAUSED for that call (resuming it would also dispatch every queued scheduled dial, retry and staff request): staff makes one Call now (a paused queue accepts it), then infra/run-gate-c-call.sh runs that one task by name and re-checks the queue is still PAUSED."
echo "Only after Gate C passes and the owner approves, resume the queue deliberately (after reviewing its backlog) and enable scheduled calls with infra/enable-dispatch.sh (see its header)."
