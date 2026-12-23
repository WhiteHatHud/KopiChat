# Shared helpers for the deploy scripts. Source after `gcloud config set project`.

# Prints an env var from an already deployed Cloud Run service, or nothing. An optional fourth argument names the
# project explicitly, for a caller that has not (and must not yet) set the active gcloud project.
deployed_env() {
  local service=$1 region=$2 name=$3 project=${4:-}
  local scope=()
  [[ -z "$project" ]] || scope=(--project "$project")
  gcloud run services describe "$service" "${scope[@]}" --region "$region" --format=json 2>/dev/null |
    node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{try{const e=JSON.parse(s).spec.template.spec.containers[0].env??[];process.stdout.write(e.find((x)=>x.name===process.argv[1])?.value??"")}catch{}})' "$name"
}

# The origin staff and families open: the first Hosting site in firebase.json. The links in
# notifications and the origins the API accepts are derived from it, so they follow the web app
# wherever it is deployed instead of defaulting to the project's own site (named after the project
# ID). The second site in firebase.json only redirects here. Run from the repository root.
web_origin() {
  local site
  site="$(node -e 'process.stdout.write([].concat(require("./firebase.json").hosting)[0]?.site ?? "")')"
  [[ -n "$site" ]] || { echo "firebase.json: the first hosting entry has no \"site\"" >&2; exit 1; }
  printf 'https://%s.web.app' "$site"
}

# Every Hosting site in firebase.json, comma-separated, for the API's allowed origins. The redirecting
# sites serve no app, but a page loaded there before they began redirecting keeps running and
# calling the API until it is reloaded; refusing it shows staff "Failed to fetch" on every screen.
web_origins() {
  node -e 'process.stdout.write([].concat(require("./firebase.json").hosting).filter((h)=>h.site).flatMap((h)=>[`https://${h.site}.web.app`,`https://${h.site}.firebaseapp.com`]).join(","))'
}

# Twilio numbers are not kept in the repository: take them from the environment, else keep what
# the service already runs with, else stop.
twilio_number() {
  local var=$1 service=$2 region=$3 project=${4:-} value
  value="${!var:-$(deployed_env "$service" "$region" "$var" "$project")}"
  [[ -n "$value" ]] || { echo "Set $var to your Twilio number (E.164)" >&2; exit 1; }
  printf '%s' "$value"
}

# ---------------------------------------------------------------------------------------------
# Dispatch gating (plan 3.7 Gate C, provider plan G7). Cloud Scheduler dispatch is the only thing that places
# scheduled calls. The deploy scripts never turn it on: they pause it, and infra/enable-dispatch.sh is the one
# separately invoked step that resumes it, after Gate B and an owner-confirmed Gate C.
DISPATCH_JOB=kopichat-dispatch

# Prints the job state (ENABLED, PAUSED, ...), or nothing when there is no such job. Fails when that cannot be told:
# a read that fails for another reason, or a job that reports no state, must not be taken for "no job".
dispatch_state() {
  local project=$1 region=$2 out listed
  if out="$(gcloud scheduler jobs describe "$DISPATCH_JOB" --project "$project" --location "$region" --format 'value(state)' 2>/dev/null)"; then
    [[ -n "$out" ]] || return 1
    printf '%s' "$out"
    return 0
  fi
  listed="$(gcloud scheduler jobs list --project "$project" --location "$region" --format 'value(name)')" || return 1
  [[ "$listed" == *"/${DISPATCH_JOB}"* ]] && return 1
  return 0
}

# Pauses the dispatch job if there is one and fails unless it reads back PAUSED. No job: nothing to pause.
pause_dispatch() {
  local project=$1 region=$2 state
  state="$(dispatch_state "$project" "$region")" || { echo "Cannot tell whether Cloud Scheduler job ${DISPATCH_JOB} exists; not continuing." >&2; return 1; }
  [[ -n "$state" ]] || return 0
  gcloud scheduler jobs pause "$DISPATCH_JOB" --project "$project" --location "$region" >/dev/null || return 1
  state="$(dispatch_state "$project" "$region")" || return 1
  [[ "$state" == PAUSED ]] || { echo "Cloud Scheduler job ${DISPATCH_JOB} did not read back PAUSED; not continuing." >&2; return 1; }
}

# The call queue carries every outbound call: the scheduled check-ins, the staff "Call now" (services/api/src/app.ts
# enqueues buildManualDialTask on it) and the retries (services/telephony/src/calls.ts). Pausing it, with the dispatch job,
# is what keeps call placement gated while a gateway or telephony revision is unverified. The emergency queue is a
# different queue and is never paused here.
CALL_QUEUE_NAME=outbound-calls

queue_state() {
  gcloud tasks queues describe "$CALL_QUEUE_NAME" --project "$1" --location "$2" --format 'value(state)'
}

# Pauses the call queue and fails unless it reads back PAUSED. It is left paused on exit: resuming it releases whatever
# is queued, so it is an explicit operator step (see infra/enable-dispatch.sh).
pause_call_queue() {
  local project=$1 region=$2 state
  gcloud tasks queues pause "$CALL_QUEUE_NAME" --project "$project" --location "$region" >/dev/null || return 1
  state="$(queue_state "$project" "$region")" || return 1
  [[ "$state" == PAUSED ]] || { echo "Cloud Tasks queue ${CALL_QUEUE_NAME} did not read back PAUSED; not continuing." >&2; return 1; }
}

# Gate B, gateway side (plan 3.7): reads the deployed gateway back and checks B1 to B3 for what can be read from it.
# Read-only. Run before telephony is pointed at the gateway. Expects STREAM_SIGNATURE_FORMS and the token versions
# in the environment, and takes the stream URL this deploy derived: the deployed PUBLIC_STREAM_URL must equal it
# exactly (a hostname of the service's own URL inventory is not enough). Prints check ids, statuses and reason codes only.
gateway_readback() {
  local project=$1 region=$2 expected_url=${3:-} tmp rc
  [[ -n "$expected_url" ]] || { echo "gateway_readback needs the derived stream URL." >&2; return 1; }
  tmp="$(mktemp -d)" || return 1
  chmod 700 "$tmp"
  if gcloud run services describe kopichat-voice-gateway --project "$project" --region "$region" --format=json >"$tmp/gateway.json"; then
    rc=0
    EXPECTED_STREAM_URL="$expected_url" node infra/stream-config.mjs gate-b-gateway "$tmp/gateway.json" || rc=$?
  else
    rc=1
  fi
  rm -rf "$tmp"
  return "$rc"
}

# Reads both services (read-only, each in its own region, naming the project) into <dir>/gateway.json and
# <dir>/telephony.json. The caller owns <dir> (a mode-700 temporary directory) and removes it.
read_services() {
  local project=$1 gateway_region=$2 region=$3 dir=$4
  gcloud run services describe kopichat-voice-gateway --project "$project" --region "$gateway_region" --format=json >"$dir/gateway.json" || return 1
  gcloud run services describe kopichat-telephony --project "$project" --region "$region" --format=json >"$dir/telephony.json" || return 1
}

# Gate B over <dir>/gateway.json and <dir>/telephony.json (from read_services). Under GATE_B_DRILL=1 it also reads the
# call queue's retry config (read-only, into <dir>/queue.json) for B4, as infra/gate-b-readback.sh does.
gate_b_check() {
  local project=$1 region=$2 dir=$3
  local queue_arg=()
  if [[ "${GATE_B_DRILL:-}" == 1 ]]; then
    gcloud tasks queues describe "$CALL_QUEUE_NAME" --project "$project" --location "$region" --format=json >"$dir/queue.json" || return 1
    queue_arg=("$dir/queue.json")
  fi
  node infra/stream-config.mjs gate-b "$dir/gateway.json" "$dir/telephony.json" "${queue_arg[@]}"
}
