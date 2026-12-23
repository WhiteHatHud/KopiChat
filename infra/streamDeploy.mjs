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

// ---------------------------------------------------------------------------------------------
// Rendered `--set-env-vars` / `--set-secrets` strings. gcloud splits those on every comma, so a value that
// carries one adds keys (FORCE_LIVE_DROP, a second STREAM_SIGNATURE_MODE, ...). Every item is built here, each value
// is held to a conservative character set, and the COMPLETE rendered string is then parsed back the way gcloud
// parses it and compared with what was meant. Messages name the variable, never its value.

/** A value may hold letters, digits and . _ : / @ + - only: no comma, equals sign, caret, space, quote or line break. */
const SAFE_VALUE = /^[A-Za-z0-9._:/@+-]+$/;
const VAR_NAME = /^[A-Z][A-Z0-9_]*$/;
const SECRET_REF = /^[a-z][a-z0-9-]*:(latest|[1-9][0-9]*)$/;
const SECRET_REF_PINNED = /^[a-z][a-z0-9-]*:[1-9][0-9]*$/;
const E164 = /^\+[0-9]{6,15}$/;
const shown = (k) => (/^[A-Za-z0-9_]{1,40}$/.test(k) ? k : '<invalid name>');

export const BREAKER_ENV_NAMES = Object.freeze(['GATEWAY_COOLDOWN_SEC', 'GATEWAY_TRANSIENT_FAILURES']);
export const TURN_ENV_NAMES = Object.freeze([
  'LIVE_SILENCE_MS',
  'LIVE_END_OF_SPEECH_SENSITIVITY',
  'SILENCE_PROMPT_INTERVALS_SEC',
  'SILENCE_PROMPT_SEC',
  'SILENCE_PROMPTS',
]);
export const GATEWAY_REQUIRED_ENV = Object.freeze([
  'GOOGLE_CLOUD_PROJECT',
  'GEMINI_LOCATION',
  'GEMINI_MODEL',
  'RECORDINGS_BUCKET',
  'TELEPHONY_BASE_URL',
  'TASKS_LOCATION',
  'EMERGENCY_QUEUE',
  'TASKS_INVOKER_SA',
  'APP_BASE_URL',
  'STREAM_SIGNATURE_MODE',
  'PUBLIC_STREAM_URL',
  'STREAM_SIGNATURE_FORMS',
]);
export const GATEWAY_ALLOWED_ENV = Object.freeze([
  ...GATEWAY_REQUIRED_ENV,
  'NOTIFIER_BASE_URL',
  'NOTIFY_QUEUE',
  'ANALYZER_BASE_URL',
  'ANALYSIS_QUEUE',
  ...BREAKER_ENV_NAMES,
  ...TURN_ENV_NAMES,
]);
export const TELEPHONY_REQUIRED_ENV = Object.freeze([
  'PUBLIC_BASE_URL',
  'TWILIO_VOICE_FROM',
  'GOOGLE_CLOUD_PROJECT',
  'TASKS_LOCATION',
  'CALL_QUEUE',
  'TASKS_INVOKER_SA',
  'TASK_CALLER_EMAILS',
]);
export const TELEPHONY_ALLOWED_ENV = Object.freeze([...TELEPHONY_REQUIRED_ENV, 'VOICE_STREAM_URL', ...BREAKER_ENV_NAMES]);
const GATEWAY_INPUT_NAMES = Object.freeze([
  'PROJECT_ID',
  'RECORDINGS_BUCKET',
  'GEMINI_LOCATION',
  'GEMINI_MODEL',
  'APP_BASE_URL',
  'GATEWAY_REGION',
  'REGION_TELEPHONY',
  ...BREAKER_ENV_NAMES,
  ...TURN_ENV_NAMES,
]);
const TELEPHONY_INPUT_NAMES = Object.freeze(['PROJECT_ID', 'REGION', 'GATEWAY_REGION', ...BREAKER_ENV_NAMES]);

/** Operator inputs that reach a rendered list: each, when set, stays inside the safe character set. */
export function checkOperatorInputs(env, names) {
  const errors = [];
  for (const name of names) {
    if (present(env[name]) && !SAFE_VALUE.test(env[name])) {
      errors.push(`A5: ${name} has a character outside the allowed set (letters, digits and . _ : / @ + -)`);
    }
  }
  return errors;
}

/**
 * Parses a rendered list the way gcloud does (items split on every comma, NAME at the first equals sign) and
 * checks it as a whole: no alternate-delimiter prefix, no line break, no empty item, no unknown or duplicate key,
 * every required key present, every value from the safe character set (or a secret reference, `latest` or pinned).
 */
export function validateRenderedList(text, { allowedKeys, requiredKeys = [], kind = 'env', pinnedKeys = [] }) {
  const errors = [];
  const pairs = [];
  const raw = typeof text === 'string' ? text : '';
  if (/^\^.+?\^/.test(raw)) {
    errors.push('the rendered list starts with a gcloud alternate delimiter (^X^), which these scripts never use');
    return { errors, pairs };
  }
  if (/[\r\n]/.test(raw)) errors.push('an item contains a line break');
  const items = raw === '' ? [] : raw.split(',');
  const seen = new Set();
  for (const item of items) {
    if (item === '') {
      errors.push('the list has an empty item (a leading, trailing or doubled comma)');
      continue;
    }
    const eq = item.indexOf('=');
    if (eq < 1) {
      errors.push('an item is not of the form NAME=value');
      continue;
    }
    const key = item.slice(0, eq);
    const value = item.slice(eq + 1);
    if (!VAR_NAME.test(key)) {
      errors.push(`${shown(key)} is not an upper-case variable name`);
      continue;
    }
    if (key === 'FORCE_LIVE_DROP') errors.push('FORCE_LIVE_DROP must never be part of a deploy');
    else if (!allowedKeys.includes(key)) errors.push(`${key} is not an allowed variable here`);
    if (seen.has(key)) errors.push(`${key} appears more than once (duplicate)`);
    seen.add(key);
    if (value === '') errors.push(`${key} has an empty value`);
    else if (kind === 'secrets') {
      if (!(pinnedKeys.includes(key) ? SECRET_REF_PINNED : SECRET_REF).test(value)) {
        errors.push(`${key} is not a ${pinnedKeys.includes(key) ? 'pinned ' : ''}secret reference NAME:VERSION`);
      }
    } else if (!SAFE_VALUE.test(value)) errors.push(`${key} has a character outside the allowed set`);
    pairs.push([key, value]);
  }
  for (const key of requiredKeys) if (!seen.has(key)) errors.push(`${key} is missing`);
  return { errors, pairs };
}

/** Builds `NAME=value,...` from pairs and refuses unless the finished string parses back to exactly those pairs. */
function renderList(pairs, opts) {
  const errors = [];
  for (const [key, value] of pairs) {
    if (typeof value !== 'string' || value === '') errors.push(`${shown(key)} has no value`);
    else if (opts.kind === 'secrets') {
      if (!(opts.pinnedKeys?.includes(key) ? SECRET_REF_PINNED : SECRET_REF).test(value)) errors.push(`${shown(key)} is not a valid secret reference`);
    } else if (!SAFE_VALUE.test(value)) errors.push(`${shown(key)} has a character outside the allowed set (letters, digits and . _ : / @ + -)`);
    if (key === 'FORCE_LIVE_DROP') errors.push('FORCE_LIVE_DROP must never be part of a deploy');
    else if (!opts.allowedKeys.includes(key)) errors.push(`${shown(key)} is not an allowed variable here`);
  }
  if (errors.length) return { errors: [...new Set(errors)], rendered: '' };
  const rendered = pairs.map(([k, v]) => `${k}=${v}`).join(',');
  const whole = validateRenderedList(rendered, opts);
  const same = whole.pairs.length === pairs.length && whole.pairs.every(([k, v], i) => k === pairs[i][0] && v === pairs[i][1]);
  if (whole.errors.length || !same) {
    return { errors: whole.errors.length ? whole.errors : ['the rendered list does not parse back to the items it was built from'], rendered: '' };
  }
  return { errors: [], rendered };
}

const optionalFromEnv = (env, names) => names.filter((n) => present(env[n])).map((n) => [n, env[n]]);

/** The gateway's complete `--set-env-vars` string. `derived` holds the items the script computes (NAME to value). */
export function renderGatewayEnv(env, derived) {
  const errors = [...gateAStatic(env).errors];
  const pairs = [
    ...Object.entries(derived),
    ...optionalFromEnv(env, BREAKER_ENV_NAMES),
    ...optionalFromEnv(env, TURN_ENV_NAMES),
    ['STREAM_SIGNATURE_MODE', env.STREAM_SIGNATURE_MODE ?? ''],
    ['STREAM_SIGNATURE_FORMS', env.STREAM_SIGNATURE_FORMS ?? ''],
  ];
  if (derived.PUBLIC_STREAM_URL !== undefined) errors.push(...checkStreamUrl(derived.PUBLIC_STREAM_URL));
  const list = renderList(pairs, { allowedKeys: GATEWAY_ALLOWED_ENV, requiredKeys: GATEWAY_REQUIRED_ENV });
  errors.push(...list.errors);
  const unique = [...new Set(errors)];
  return { errors: unique, rendered: unique.length ? '' : list.rendered };
}

/** The gateway's `--set-secrets` string: the token at its pinned version and, for a rotation, the pinned NEXT. */
export function renderGatewaySecrets(env) {
  const errors = pinErrors(env);
  if (errors.length) return { errors, rendered: '' };
  const pairs = [['TWILIO_AUTH_TOKEN', `${TOKEN_SECRET}:${env.TWILIO_AUTH_TOKEN_SECRET_VERSION}`]];
  if (present(env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION)) pairs.push(['TWILIO_AUTH_TOKEN_NEXT', `${TOKEN_SECRET}:${env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION}`]);
  return renderList(pairs, { kind: 'secrets', allowedKeys: ['TWILIO_AUTH_TOKEN', 'TWILIO_AUTH_TOKEN_NEXT'], requiredKeys: ['TWILIO_AUTH_TOKEN'], pinnedKeys: ['TWILIO_AUTH_TOKEN', 'TWILIO_AUTH_TOKEN_NEXT'] });
}

/** Telephony's complete `--set-env-vars` string. VOICE_STREAM_URL is in `derived` only when the gateway exists. */
export function renderTelephonyEnv(env, derived) {
  const errors = checkOperatorInputs(env, BREAKER_ENV_NAMES);
  if (derived.TWILIO_VOICE_FROM !== undefined && !E164.test(derived.TWILIO_VOICE_FROM)) errors.push('TWILIO_VOICE_FROM must be an E.164 number');
  if (derived.VOICE_STREAM_URL !== undefined) errors.push(...checkStreamUrl(derived.VOICE_STREAM_URL));
  const pairs = [...Object.entries(derived), ...optionalFromEnv(env, BREAKER_ENV_NAMES)];
  const list = renderList(pairs, { allowedKeys: TELEPHONY_ALLOWED_ENV, requiredKeys: TELEPHONY_REQUIRED_ENV });
  const all = [...new Set([...errors, ...list.errors])];
  return { errors: all, rendered: all.length ? '' : list.rendered };
}

/** Telephony's `--set-secrets`: the token pinned, the other three as they have been (latest). */
export function renderTelephonySecrets(env) {
  const errors = pinErrors({ TWILIO_AUTH_TOKEN_SECRET_VERSION: env.TWILIO_AUTH_TOKEN_SECRET_VERSION });
  if (errors.length) return { errors, rendered: '' };
  const pairs = [
    ['TWILIO_ACCOUNT_SID', 'twilio-account-sid:latest'],
    ['TWILIO_AUTH_TOKEN', `${TOKEN_SECRET}:${env.TWILIO_AUTH_TOKEN_SECRET_VERSION}`],
    ['TWILIO_API_KEY_SID', 'twilio-api-key-sid:latest'],
    ['TWILIO_API_KEY_SECRET', 'twilio-api-key-secret:latest'],
  ];
  const keys = pairs.map(([k]) => k);
  return renderList(pairs, { kind: 'secrets', allowedKeys: keys, requiredKeys: keys, pinnedKeys: ['TWILIO_AUTH_TOKEN'] });
}

/** The one-item `--update-env-vars` that attaches telephony to the gateway. */
export function renderTelephonyAttach(url) {
  const errors = checkStreamUrl(url);
  if (errors.length) return { errors, rendered: '' };
  return renderList([['VOICE_STREAM_URL', url]], { allowedKeys: ['VOICE_STREAM_URL'], requiredKeys: ['VOICE_STREAM_URL'] });
}

/** Gate A, the checks that need only the environment (A1, A5). Run before any gcloud call. */
export function gateAStatic(env) {
  const errors = [];
  errors.push(...checkOperatorInputs(env, GATEWAY_INPUT_NAMES));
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
  const extra = checkOperatorInputs(env, TELEPHONY_INPUT_NAMES);
  if (present(env.TWILIO_VOICE_FROM) && !E164.test(env.TWILIO_VOICE_FROM)) extra.push('A5: TWILIO_VOICE_FROM must be an E.164 number');
  if (present(env.STREAM_SIGNATURE_FORMS)) extra.push(...parseForms(env.STREAM_SIGNATURE_FORMS).errors);
  return { errors: [...pinErrors(env), ...knobs.errors, ...extra], rendered: { tokenVersion: env.TWILIO_AUTH_TOKEN_SECRET_VERSION, ...knobs } };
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

/**
 * The URLs the service reports. `ok` is false unless the `run.googleapis.com/urls` annotation is present and a
 * non-empty JSON list of strings: an inventory that cannot be read is no evidence that nothing is exposed.
 */
function urlInventory(svc) {
  const annotated = svc?.metadata?.annotations?.['run.googleapis.com/urls'];
  if (typeof annotated !== 'string') return { ok: false, urls: [] };
  let list;
  try {
    list = JSON.parse(annotated);
  } catch {
    return { ok: false, urls: [] };
  }
  if (!Array.isArray(list) || list.length === 0 || list.some((u) => typeof u !== 'string' || u === '')) return { ok: false, urls: [] };
  const urls = new Set(list);
  if (typeof svc?.status?.url === 'string' && svc.status.url !== '') urls.add(svc.status.url);
  return { ok: true, urls: [...urls] };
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

/**
 * A token binding is one entry, a secret reference (never a plaintext `value`), to the approved secret at
 * the approved pinned version. `expectedKey` undefined means the entry must not exist at all.
 */
function tokenBindingOk(svc, name, expectedKey) {
  const entries = containerEnv(svc).filter((e) => e.name === name);
  if (expectedKey === undefined) return entries.length === 0;
  if (entries.length !== 1) return false;
  const [e] = entries;
  const ref = e.valueFrom?.secretKeyRef;
  return e.value === undefined && ref?.name === TOKEN_SECRET && ref?.key === expectedKey && validatePinnedVersion(ref?.key);
}

/**
 * The revision that serves all traffic on each service, read from saved `describe` documents. A service without a
 * single 100% serving revision gives no revision at all, so an attestation cannot be bound to it.
 */
export function servingRevisions(gateway, telephony) {
  const errors = [];
  const one = (name, svc) => {
    if (servingProblems(svc).length) {
      errors.push(`${name}_not_serving`);
      return '';
    }
    return svc.status.latestReadyRevisionName;
  };
  const g = one('gateway', gateway);
  const t = one('telephony', telephony);
  return { errors, gateway: g, telephony: t };
}

/**
 * `expected.gatewayOnly` evaluates only what can be read from the gateway (the read-back before telephony is
 * attached): the result is partial and says so. Without it, a missing telephony document fails the gate.
 */
export function evaluateGateB({ gateway, telephony, callQueue, expected }) {
  const checks = [];
  const add = (id, fails, unconfirmed = []) =>
    checks.push({ id, status: fails.length ? 'fail' : unconfirmed.length ? 'unconfirmed' : 'pass', reasons: [...fails, ...unconfirmed] });
  const gatewayOnly = expected.gatewayOnly === true;
  const serving = servingProblems(gateway);
  const telephonyServing = gatewayOnly ? [] : servingProblems(telephony);
  const gatewayInventory = urlInventory(gateway);
  const telephonyInventory = gatewayOnly ? { ok: true, urls: [] } : urlInventory(telephony);

  // B1: the deployed values are the approved ones, on the revision that serves.
  const b1 = [];
  if (serving.length) b1.push('template_not_serving');
  if (telephonyServing.length) b1.push('telephony_template_not_serving');
  if (envValue(gateway, 'STREAM_SIGNATURE_MODE') !== 'enforce') b1.push('mode');
  if (envValue(gateway, 'STREAM_SIGNATURE_FORMS') !== expected.forms) b1.push('forms');
  if (containerEnv(gateway).some((e) => e.name === 'FORCE_LIVE_DROP')) b1.push('forced_drop');
  if (!tokenBindingOk(gateway, 'TWILIO_AUTH_TOKEN', expected.tokenVersion)) b1.push('token_pin');
  // No secondary token expected: the whole entry must be absent, a plaintext value included.
  if (!tokenBindingOk(gateway, 'TWILIO_AUTH_TOKEN_NEXT', expected.nextVersion)) b1.push('next_pin');
  if (!gatewayOnly && !tokenBindingOk(telephony, 'TWILIO_AUTH_TOKEN', expected.tokenVersion)) b1.push('telephony_token_pin');
  add('B1', b1);

  // B2: the URL agreement as deployed.
  const b2 = [];
  const b2u = [];
  if (telephonyServing.length) b2.push('telephony_template_not_serving');
  const publicUrl = envValue(gateway, 'PUBLIC_STREAM_URL');
  if (checkStreamUrl(publicUrl).length) b2.push('gateway_url_shape');
  // The exact URL the deploy derived, not any hostname of the inventory. The gateway-side read, which runs before
  // telephony is attached, cannot pass without it.
  if (expected.streamUrl === undefined) {
    if (gatewayOnly) b2.push('expected_url_missing');
  } else if (publicUrl !== expected.streamUrl) b2.push('gateway_url_not_expected');
  if (!publicUrl) b2.push('gateway_host_not_a_service_url');
  else if (!gatewayInventory.ok) b2u.push('gateway_url_inventory_unreadable');
  else if (!new Set(gatewayInventory.urls.map(hostOf)).has(hostOf(String(publicUrl).replace(/^wss:/, 'https:')))) b2.push('gateway_host_not_a_service_url');
  if (!gatewayOnly) {
    const voiceUrl = envValue(telephony, 'VOICE_STREAM_URL');
    if (checkStreamUrl(voiceUrl).length) b2.push('telephony_url_shape');
    if (publicUrl === undefined || voiceUrl !== publicUrl) b2.push('urls_differ');
    if (expected.streamUrl !== undefined && voiceUrl !== expected.streamUrl) b2.push('telephony_url_not_expected');
  }
  add('B2', b2, b2u);

  // B3: traffic, tags and every public URL accounted for.
  const b3 = [...serving, ...telephonyServing.map((r) => `telephony_${r}`)];
  const b3u = [];
  const services = gatewayOnly ? [['', gateway, gatewayInventory]] : [['', gateway, gatewayInventory], ['telephony_', telephony, telephonyInventory]];
  for (const [prefix, , inventory] of services) {
    if (!inventory.ok) b3u.push(`${prefix}url_inventory_unreadable`);
    else if (inventory.urls.some((u) => !hostOf(u).endsWith('.run.app'))) b3.push('url_not_accounted_for');
  }
  add('B3', [...new Set(b3)], b3u);

  // B4: the drill queue limits, when a drill is planned. A missing field is unconfirmed, not a pass.
  if (!expected.drill || gatewayOnly) checks.push({ id: 'B4', status: 'skipped', reasons: [] });
  else {
    const retry = callQueue?.retryConfig;
    if (!retry) add('B4', [], ['no_queue_read_back']);
    else if (Number(retry.maxAttempts) !== 1) add('B4', ['max_attempts']);
    else if (retry.maxRetryDuration === undefined) add('B4', [], ['max_retry_duration_absent']);
    else if (retry.maxRetryDuration !== '0s') add('B4', ['max_retry_duration']);
    else add('B4', []);
  }
  return { ok: checks.every((c) => c.status === 'pass' || c.status === 'skipped'), scope: gatewayOnly ? 'gateway' : 'full', checks };
}

/** One line per check, ids, statuses and fixed reason codes only: no value from either document. */
export function formatGateB(result) {
  const lines = result.checks.map((c) => `${c.id} ${c.status}${c.reasons?.length ? `: ${c.reasons.join(',')}` : ''}`);
  lines.push(`GATE B${result.scope === 'gateway' ? ' (gateway side)' : ''} ${result.ok ? 'pass' : 'fail'}`);
  return `${lines.join('\n')}\n`;
}
