#!/usr/bin/env bash
# Code-only redeploy: builds fresh images and rolls them out to services that already exist,
# keeping their env vars, service accounts and IAM as they are. Targets build and roll out in
# parallel, which is safe because nothing here touches IAM (the full scripts conflict when run
# together). After changing env vars, IAM or other infra, use the full infra/deploy-<service>.sh.
# Usage: PROJECT_ID=my-project ./infra/deploy-code.sh analyzer api web
#   targets: analyzer api notifier telephony web
#
# The voice gateway is NOT a target. This script keeps a service's existing configuration, so it would roll a new
# image onto the gateway without Gate A (enforce, approved forms, pinned token versions, no FORCE_LIVE_DROP) and
# without the Gate B read-back: whatever the running revision carries, a `:latest` token reference included, would
# be carried over unexamined. Use infra/deploy-voice-gateway.sh.
# Cloud Scheduler is not touched here either; dispatch is only ever enabled by infra/enable-dispatch.sh.
set -euo pipefail

: "${PROJECT_ID:?Set PROJECT_ID to your Google Cloud project ID}"
REPO=kopichat
REPO_REGION="${REPO_REGION:-asia-southeast1}"
BUILD_SA="kopichat-build@${PROJECT_ID}.iam.gserviceaccount.com"
LOGS="${LOGS:-/tmp/kopichat-deploy}"

cd "$(dirname "$0")/.."

region_of() {
  case $1 in
    analyzer | api | notifier | telephony) echo "${REGION:-asia-southeast1}" ;;
    *) return 1 ;;
  esac
}

(($#)) || { echo "Usage: $0 <analyzer|api|notifier|telephony|web>..." >&2; exit 1; }
for t in "$@"; do
  [[ $t != voice-gateway ]] || {
    echo "voice-gateway is not a target here: it would skip Gate A. Use infra/deploy-voice-gateway.sh." >&2
    exit 1
  }
  [[ $t == web ]] || region_of "$t" >/dev/null || { echo "Unknown target: $t" >&2; exit 1; }
done

deploy_service() {
  local svc=$1 region image url
  region=$(region_of "$svc")
  gcloud run services describe "kopichat-$svc" --project "$PROJECT_ID" --region "$region" >/dev/null 2>&1 \
    || { echo "kopichat-$svc is not deployed yet; run infra/deploy-$svc.sh first" >&2; return 1; }
  image="${REPO_REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/${svc}:$(date +%Y%m%d-%H%M%S)"
  gcloud builds submit --project "$PROJECT_ID" --config cloudbuild.yaml \
    --service-account "projects/${PROJECT_ID}/serviceAccounts/${BUILD_SA}" \
    --substitutions "_SERVICE=${svc},_IMAGE=${image}" .
  gcloud run services update "kopichat-$svc" --project "$PROJECT_ID" --region "$region" --image "$image"
  url=$(gcloud run services describe "kopichat-$svc" --project "$PROJECT_ID" --region "$region" --format 'value(status.url)')
  # Private services need an identity token; public ones answer without it.
  curl -fsS "${url}/health" >/dev/null 2>&1 \
    || curl -fsS -H "Authorization: Bearer $(gcloud auth print-identity-token)" "${url}/health" >/dev/null
  echo "Deployed: ${url} (${image##*:})"
}

deploy_web() {
  (cd apps/web && npm run build)
  npx -y firebase-tools@latest deploy --only hosting --project "$PROJECT_ID" --non-interactive
}

mkdir -p "$LOGS"
pids=()
for t in "$@"; do
  if [[ $t == web ]]; then deploy_web >"$LOGS/$t.log" 2>&1 &
  else deploy_service "$t" >"$LOGS/$t.log" 2>&1 &
  fi
  pids+=($!)
  echo "started $t (log: $LOGS/$t.log)"
done

failed=0
i=0
for t in "$@"; do
  if wait "${pids[$i]}"; then
    echo "ok      $t  $(tail -n 1 "$LOGS/$t.log")"
  else
    echo "FAILED  $t  (log: $LOGS/$t.log)"
    tail -n 15 "$LOGS/$t.log"
    failed=1
  fi
  i=$((i + 1))
done
exit "$failed"
