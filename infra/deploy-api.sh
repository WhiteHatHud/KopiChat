#!/usr/bin/env bash
# Deploys the staff/family API. Browsers call it with a Firebase ID token, so Cloud Run
# itself allows unauthenticated requests and the app checks the token.
# Usage: PROJECT_ID=my-project RECORDINGS_BUCKET=my-bucket ./infra/deploy-api.sh
# Set IMAGE to redeploy an image that is already built.
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
: "${RECORDINGS_BUCKET:?Set RECORDINGS_BUCKET to the Cloud Storage bucket for call recordings}"
REGION="${REGION:-asia-southeast1}"
SERVICE=kopichat-api
REPO=kopichat
RUNTIME_SA="kopichat-api@${PROJECT_ID}.iam.gserviceaccount.com"
BUILD_SA="kopichat-build@${PROJECT_ID}.iam.gserviceaccount.com"
# "Call now" (issue #13) queues dial tasks for the telephony service, signed as the same invoker
# account Cloud Scheduler and the telephony service's own tasks use.
INVOKER_SA="kopichat-tasks@${PROJECT_ID}.iam.gserviceaccount.com"
CALL_QUEUE=outbound-calls

cd "$(dirname "$0")/.."
gcloud config set project "$PROJECT_ID" >/dev/null
gcloud services enable aiplatform.googleapis.com >/dev/null
source infra/lib.sh
# --set-env-vars replaces every variable, so a cooldown set by hand would otherwise go back to 10.
STAFF_CALL_COOLDOWN_MIN="${STAFF_CALL_COOLDOWN_MIN:-$(deployed_env "$SERVICE" "$REGION" STAFF_CALL_COOLDOWN_MIN)}"
STAFF_CALL_COOLDOWN_MIN="${STAFF_CALL_COOLDOWN_MIN:-10}"
echo "==> \"Call now\" cooldown: ${STAFF_CALL_COOLDOWN_MIN} min"
WEB_ORIGINS="${WEB_ORIGINS:-http://localhost:5173,$(web_origins)}"

echo "==> Service account"
gcloud iam service-accounts describe "$RUNTIME_SA" >/dev/null 2>&1 \
  || gcloud iam service-accounts create kopichat-api --display-name "KopiChat API (Cloud Run runtime)"
# roles/aiplatform.user: Gemini words the follow-up questions staff ask for (F03).
for role in roles/datastore.user roles/firebaseauth.admin roles/cloudtasks.enqueuer roles/aiplatform.user; do
  gcloud projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$RUNTIME_SA" --role "$role" --condition=None >/dev/null
done
gcloud storage buckets add-iam-policy-binding "gs://${RECORDINGS_BUCKET}" \
  --member "serviceAccount:$RUNTIME_SA" --role roles/storage.objectViewer >/dev/null
# Lets the API create dial tasks that carry an OIDC token for the invoker account. The account is
# created by deploy-telephony.sh; without it "Call now" stays off (the route answers 503).
TELEPHONY_ENV=""
if gcloud iam service-accounts describe "$INVOKER_SA" >/dev/null 2>&1; then
  gcloud iam service-accounts add-iam-policy-binding "$INVOKER_SA" \
    --member "serviceAccount:$RUNTIME_SA" --role roles/iam.serviceAccountUser >/dev/null
  PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format 'value(projectNumber)')"
  TELEPHONY_ENV=";TELEPHONY_BASE_URL=https://kopichat-telephony-${PROJECT_NUMBER}.${REGION}.run.app;TASKS_LOCATION=${REGION};CALL_QUEUE=${CALL_QUEUE};TASKS_INVOKER_SA=${INVOKER_SA};STAFF_CALL_COOLDOWN_MIN=${STAFF_CALL_COOLDOWN_MIN}"
elif [[ -n "$(deployed_env "$SERVICE" "$REGION" TELEPHONY_BASE_URL)" ]]; then
  # "Call now" works today; a failed lookup must not deploy a revision that turns it off.
  echo "Could not read ${INVOKER_SA}, but ${SERVICE} has \"Call now\" on. Stopping rather than turning it off." >&2
  exit 1
else
  echo "Note: ${INVOKER_SA} does not exist yet; run deploy-telephony.sh first to enable \"Call now\"." >&2
fi

echo "==> Building image"
if [[ -n "${IMAGE:-}" ]]; then
  echo "Using existing image ${IMAGE}"
else
  IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/api:$(date +%Y%m%d-%H%M%S)"
  gcloud builds submit --config cloudbuild.yaml --service-account "projects/${PROJECT_ID}/serviceAccounts/${BUILD_SA}" \
    --substitutions "_SERVICE=api,_IMAGE=${IMAGE}" .
fi

echo "==> Deploying Cloud Run"
# The list delimiter must not occur in any value: WEB_ORIGINS has commas, TASKS_INVOKER_SA an @.
gcloud run deploy "$SERVICE" --image "$IMAGE" --region "$REGION" --service-account "$RUNTIME_SA" \
  --allow-unauthenticated --min-instances 0 --max-instances 5 --cpu 1 --memory 512Mi \
  --timeout 60 \
  --set-env-vars "^;^GOOGLE_CLOUD_PROJECT=${PROJECT_ID};RECORDINGS_BUCKET=${RECORDINGS_BUCKET};WEB_ORIGINS=${WEB_ORIGINS};GEMINI_LOCATION=${API_GEMINI_LOCATION:-global};GEMINI_MODEL=${API_GEMINI_MODEL:-gemini-3.8-flash}${TELEPHONY_ENV}"

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format 'value(status.url)')"
echo "==> Health check"
curl -fsS "${URL}/health" && echo
echo "Deployed: ${URL}"
