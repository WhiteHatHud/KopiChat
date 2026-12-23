// Pure logic shared by the deploy scripts for the Twilio Media Stream signature check
// (docs/verification/twilio-ws-signature-plan.md sections 3.1, 3.7, 4.2 and 7.2, ADR 0009).
//
// Everything here is a function of its arguments: no environment, no file, no network and no gcloud
// call, so it can be unit-tested and the scripts call it through infra/stream-config.mjs. Messages
// name the variable and the rule, never the refused value, because a mistyped value can be a secret.

export const STREAM_PATH = '/twilio/stream';
export const GATEWAY_SERVICE = 'kopichat-voice-gateway';
export const DEFAULT_GATEWAY_REGION = 'us-central1';
export const TOKEN_SECRET = 'twilio-auth-token';

/** The gateway's labels, in its order. A test pins this list to `STREAM_FORM_LABELS` in the gateway. */
export const FORM_LABELS = Object.freeze([
  'wss',
  'wss_slash',
  'https',
  'https_slash',
  'wss_443',
  'wss_slash_443',
  'https_443',
  'https_slash_443',
]);

const present = (v) => typeof v === 'string' && v !== '';

/** The one definition of the gateway's public host. */
export function gatewayHost(projectNumber, region) {
  const pn = String(projectNumber ?? '');
  const rg = present(region) ? region : DEFAULT_GATEWAY_REGION;
  if (!/^[0-9]{6,20}$/.test(pn)) throw new Error('the project number must be digits');
  if (!/^[a-z]+-[a-z]+[0-9]+$/.test(rg)) throw new Error('GATEWAY_REGION is not a Google Cloud region name');
  return `${GATEWAY_SERVICE}-${pn}.${rg}.run.app`;
}

/**
 * The one definition of the stream URL: the gateway's PUBLIC_STREAM_URL and telephony's
 * VOICE_STREAM_URL (both scripts, and the gateway script's final update of telephony) are this string.
 */
export function streamUrl(projectNumber, region) {
  return `wss://${gatewayHost(projectNumber, region)}${STREAM_PATH}`;
}

/** A2: scheme wss, path exactly /twilio/stream, no query, fragment, userinfo, port or trailing slash. */
export function checkStreamUrl(url) {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(String(url ?? ''));
  if (!m) return ['A2: the stream URL is not a valid URL'];
  const [, scheme, authority, path, query, fragment] = m;
  const errors = [];
  if (scheme !== 'wss') errors.push('A2: the stream URL scheme must be wss');
  if (authority.includes('@')) errors.push('A2: the stream URL must not carry userinfo');
  if (/:[0-9]*$/.test(authority.slice(authority.lastIndexOf('@') + 1))) errors.push('A2: the stream URL must not carry a port');
  if (!authority) errors.push('A2: the stream URL has no host');
  if (path !== STREAM_PATH) errors.push(`A2: the stream URL path must be exactly ${STREAM_PATH}`);
  if (query !== undefined) errors.push('A2: the stream URL must not carry a query');
  if (fragment !== undefined) errors.push('A2: the stream URL must not carry a fragment');
  return errors;
}

/** A1 and A5 for the forms list: `+` separated known labels, no comma (gcloud splits on it). */
export function parseForms(raw) {
  if (!present(raw)) return { errors: ['A1: STREAM_SIGNATURE_FORMS is required (labels separated by +)'], forms: [], rendered: '' };
  const errors = [];
  if (raw.includes(',')) errors.push('A5: STREAM_SIGNATURE_FORMS must not contain a comma (use + between labels)');
  if (raw !== raw.trim() || /\s/.test(raw)) errors.push('A5: STREAM_SIGNATURE_FORMS must not contain whitespace');
  const parts = raw.split('+');
  if (parts.some((p) => p === '')) errors.push('A5: STREAM_SIGNATURE_FORMS has an empty label');
  const labels = parts.filter((p) => p !== '');
  if (labels.some((p) => !FORM_LABELS.includes(p.trim()) && !p.includes(',') && !/\s/.test(p))) {
    errors.push('A1: STREAM_SIGNATURE_FORMS has an unknown label');
  }
  if (new Set(labels).size !== labels.length) errors.push('A1: STREAM_SIGNATURE_FORMS has a duplicate label');
  return { errors, forms: errors.length ? [] : labels, rendered: errors.length ? '' : labels.join('+') };
}

/** A pinned Secret Manager version is a positive integer. `latest`, an alias or anything else floats or injects. */
export function validatePinnedVersion(v) {
  return typeof v === 'string' && /^[1-9][0-9]*$/.test(v);
}

/** The pin rules shared by both scripts. */
function pinErrors(env) {
  const errors = [];
  const token = env.TWILIO_AUTH_TOKEN_SECRET_VERSION;
  if (!present(token)) errors.push('A1: TWILIO_AUTH_TOKEN_SECRET_VERSION is required (a pinned Secret Manager version number, never latest)');
  else if (!validatePinnedVersion(token)) errors.push('A1: TWILIO_AUTH_TOKEN_SECRET_VERSION must be a pinned version number, never latest');
  const next = env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION;
  if (present(next)) {
    if (!validatePinnedVersion(next)) errors.push('A1: TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION must be a pinned version number, never latest');
    else if (next === token) errors.push('A1: TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION must differ from TWILIO_AUTH_TOKEN_SECRET_VERSION');
  }
  return errors;
}

/** Gate A, the checks that need only the environment (A1, A5). Run before any gcloud call. */
export function gateAStatic(env) {
  const errors = [];
  const mode = env.STREAM_SIGNATURE_MODE;
  if (!present(mode)) errors.push('A1: STREAM_SIGNATURE_MODE must be set explicitly; only enforce is accepted for Cloud Run');
  else if (mode !== 'enforce') errors.push('A1: STREAM_SIGNATURE_MODE must be enforce for Cloud Run (off and report are refused)');
  const forms = parseForms(env.STREAM_SIGNATURE_FORMS);
  errors.push(...forms.errors);
  errors.push(...pinErrors(env));
  if (present(env.FORCE_LIVE_DROP)) errors.push('A1: FORCE_LIVE_DROP must not be set on a deploy that serves signed streams (plan 3.7 A1)');
  return {
    errors,
    rendered: {
      mode: errors.length ? undefined : 'enforce',
      forms: forms.rendered || undefined,
      tokenVersion: env.TWILIO_AUTH_TOKEN_SECRET_VERSION,
      nextVersion: present(env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION) ? env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION : undefined,
    },
  };
}

/** Gate A for telephony: it takes no mode and no forms, but the same pin and the call-queue knobs. */
export function gateATelephony(env) {
  const knobs = checkQueueKnobs(env);
  return { errors: [...pinErrors(env), ...knobs.errors], rendered: { tokenVersion: env.TWILIO_AUTH_TOKEN_SECRET_VERSION, ...knobs } };
}

/**
 * Gate A, the checks that need the project number (A2, A3). `env` may carry PUBLIC_STREAM_URL or
 * VOICE_STREAM_URL: neither is an input, so a value there is only checked to equal the definition.
 */
export function gateAUrl(env, projectNumber, region) {
  let url;
  try {
    url = streamUrl(projectNumber, region);
  } catch (e) {
    return { errors: [`A3: ${e.message}`], url: undefined };
  }
  const errors = checkStreamUrl(url);
  for (const name of ['PUBLIC_STREAM_URL', 'VOICE_STREAM_URL']) {
    const v = env[name];
    if (present(v) && v !== url) errors.push(`A3: ${name} in the environment differs from the shared stream URL definition (unset it; both scripts derive it)`);
  }
  return { errors, url };
}

/** The call-queue knobs of plan 4.2: defaults keep today's behaviour (10 attempts, no duration flag). */
export function checkQueueKnobs(env) {
  const errors = [];
  const attempts = env.CALL_QUEUE_MAX_ATTEMPTS;
  const duration = env.CALL_QUEUE_MAX_RETRY_DURATION;
  let maxAttempts = '10';
  if (present(attempts)) {
    if (/^[1-9][0-9]{0,2}$/.test(attempts) || attempts === '1000') maxAttempts = attempts;
    else errors.push('CALL_QUEUE_MAX_ATTEMPTS must be an integer from 1 to 1000');
  }
  let maxRetryDuration;
  if (present(duration)) {
    if (/^[0-9]+[smhd]$/.test(duration)) maxRetryDuration = duration;
    else errors.push('CALL_QUEUE_MAX_RETRY_DURATION must be a duration such as 0s, 600s or 1h');
  }
  return { errors, maxAttempts, maxRetryDuration };
}

// ---------------------------------------------------------------------------------------------
// Gate B: read-back of a deployed revision (plan 3.7 B1 to B4). Input is the JSON of
// `gcloud run services describe --format=json` for both services and, for a drill, of
// `gcloud tasks queues describe`. Output is check ids and statuses only.

function containerEnv(svc) {
  return svc?.spec?.template?.spec?.containers?.[0]?.env ?? [];
}
const envValue = (svc, name) => containerEnv(svc).find((e) => e.name === name && e.value !== undefined)?.value;
const secretRef = (svc, name) => containerEnv(svc).find((e) => e.name === name)?.valueFrom?.secretKeyRef;

function serviceUrls(svc) {
  const urls = new Set();
  if (svc?.status?.url) urls.add(svc.status.url);
  const annotated = svc?.metadata?.annotations?.['run.googleapis.com/urls'];
  if (typeof annotated === 'string') {
    try {
      for (const u of JSON.parse(annotated)) if (typeof u === 'string') urls.add(u);
    } catch {
      /* an unreadable annotation just contributes nothing */
    }
  }
  return [...urls];
}
const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return '';
  }
};

/** Whether the template read back is the revision that serves all traffic. */
function servingProblems(svc) {
  const problems = [];
  const created = svc?.status?.latestCreatedRevisionName;
  const ready = svc?.status?.latestReadyRevisionName;
  const traffic = svc?.status?.traffic ?? [];
  if (!created || created !== ready) problems.push('latest_not_ready');
  const live = traffic.filter((t) => (t.percent ?? 0) > 0);
  if (live.length !== 1 || live[0].percent !== 100 || live[0].revisionName !== ready) problems.push('traffic_not_on_latest');
  if (traffic.some((t) => t.tag)) problems.push('revision_tag');
  return problems;
}

export function evaluateGateB({ gateway, telephony, callQueue, expected }) {
  const checks = [];
  const add = (id, status, reasons = []) => checks.push({ id, status, reasons });
  const serving = servingProblems(gateway);
  const telephonyServing = servingProblems(telephony);

  // B1: the deployed values are the approved ones, on the revision that serves.
  const b1 = [];
  if (serving.length) b1.push('template_not_serving');
  if (telephonyServing.length) b1.push('telephony_template_not_serving');
  if (envValue(gateway, 'STREAM_SIGNATURE_MODE') !== 'enforce') b1.push('mode');
  if (envValue(gateway, 'STREAM_SIGNATURE_FORMS') !== expected.forms) b1.push('forms');
  if (containerEnv(gateway).some((e) => e.name === 'FORCE_LIVE_DROP')) b1.push('forced_drop');
  const token = secretRef(gateway, 'TWILIO_AUTH_TOKEN');
  if (token?.name !== TOKEN_SECRET || token?.key !== expected.tokenVersion || !validatePinnedVersion(token?.key)) b1.push('token_pin');
  const next = secretRef(gateway, 'TWILIO_AUTH_TOKEN_NEXT');
  if (expected.nextVersion === undefined ? next !== undefined : next?.name !== TOKEN_SECRET || next?.key !== expected.nextVersion) b1.push('next_pin');
  const telephonyToken = secretRef(telephony, 'TWILIO_AUTH_TOKEN');
  if (telephonyToken?.name !== TOKEN_SECRET || telephonyToken?.key !== token?.key) b1.push('telephony_token_pin');
  add('B1', b1.length ? 'fail' : 'pass', b1);

  // B2: the URL agreement as deployed.
  const b2 = [];
  if (telephonyServing.length) b2.push('telephony_template_not_serving');
  const publicUrl = envValue(gateway, 'PUBLIC_STREAM_URL');
  const voiceUrl = envValue(telephony, 'VOICE_STREAM_URL');
  if (checkStreamUrl(publicUrl).length) b2.push('gateway_url_shape');
  if (checkStreamUrl(voiceUrl).length) b2.push('telephony_url_shape');
  const hosts = new Set(serviceUrls(gateway).map(hostOf));
  if (!publicUrl || !hosts.has(hostOf(String(publicUrl).replace(/^wss:/, 'https:')))) b2.push('gateway_host_not_a_service_url');
  if (publicUrl === undefined || voiceUrl !== publicUrl) b2.push('urls_differ');
  add('B2', b2.length ? 'fail' : 'pass', b2);

  // B3: traffic, tags and every public URL accounted for.
  const b3 = [...serving, ...telephonyServing.map((r) => `telephony_${r}`)];
  for (const svc of [gateway, telephony]) {
    if (serviceUrls(svc).some((u) => !hostOf(u).endsWith('.run.app'))) b3.push('url_not_accounted_for');
  }
  add('B3', b3.length ? 'fail' : 'pass', [...new Set(b3)]);

  // B4: the drill queue limits, when a drill is planned. A missing field is unconfirmed, not a pass.
  if (!expected.drill) add('B4', 'skipped');
  else {
    const retry = callQueue?.retryConfig;
    if (!retry) add('B4', 'unconfirmed', ['no_queue_read_back']);
    else if (Number(retry.maxAttempts) !== 1) add('B4', 'fail', ['max_attempts']);
    else if (retry.maxRetryDuration === undefined) add('B4', 'unconfirmed', ['max_retry_duration_absent']);
    else if (retry.maxRetryDuration !== '0s') add('B4', 'fail', ['max_retry_duration']);
    else add('B4', 'pass');
  }
  return { ok: checks.every((c) => c.status === 'pass' || c.status === 'skipped'), checks };
}

/** One line per check, ids, statuses and fixed reason codes only: no value from either document. */
export function formatGateB(result) {
  const lines = result.checks.map((c) => `${c.id} ${c.status}${c.reasons?.length ? `: ${c.reasons.join(',')}` : ''}`);
  lines.push(`GATE B ${result.ok ? 'pass' : 'fail'}`);
  return `${lines.join('\n')}\n`;
}
