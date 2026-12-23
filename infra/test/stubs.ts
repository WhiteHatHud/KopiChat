import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeDescribeDir, type DescribeOptions } from './fixtures.js';

export const REPO = resolve(import.meta.dirname, '../..');

/**
 * The only host programs a deploy script may reach, each linked by name into a directory of its own.
 * The scripts run with PATH = stub directory + this directory, so a command that is not listed is
 * "command not found" instead of resolving to a real binary (a real `gcloud` or `curl` included).
 */
export const HOST_UTILITIES = ['bash', 'env', 'cat', 'sed', 'head', 'tail', 'dirname', 'date', 'mktemp', 'chmod', 'rm', 'mkdir'] as const;

function findOnHostPath(name: string): string {
  for (const d of (process.env.PATH ?? '').split(':')) {
    const candidate = join(d, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      /* next */
    }
  }
  throw new Error(`host utility ${name} not found`);
}

export interface Call {
  argv: string[];
}

const GCLOUD = `#!/bin/bash
# Test stub. Records its argv (tab separated) and answers from canned values. Talks to nothing.
printf '%s\\t' "$@" >> "$STUB_LOG"; printf '\\n' >> "$STUB_LOG"
args=" $* "
case "$args" in
  *" projects describe "*) [[ -n "\${STUB_FAIL_PROJECT:-}" ]] && exit 1; printf '%s' "\${STUB_PROJECT_NUMBER:-123456789012}"; exit 0 ;;
  *" secrets versions describe "*) [[ -n "\${STUB_FAIL_SECRET:-}" ]] && exit 1; exit 0 ;;
  *" scheduler jobs describe "*|*" scheduler jobs list "*) [[ -n "\${STUB_SCHEDULER_UNREADABLE:-}" ]] && exit 1 ;;&
  *" scheduler jobs list "*) [[ -z "\${STUB_NO_JOB:-}" || -e "$STUB_LOG.dispatching" ]] && printf 'projects/p/locations/l/jobs/kopichat-dispatch\\n'; exit 0 ;;
  *" scheduler jobs describe "*"value(state)"*) [[ -n "\${STUB_NO_JOB:-}" && ! -e "$STUB_LOG.dispatching" ]] && exit 1; [[ -n "\${STUB_JOB_STATE_EMPTY:-}" ]] && exit 0; if [[ -e "$STUB_LOG.job" ]]; then cat "$STUB_LOG.job"; else printf '%s' "\${STUB_JOB_STATE:-PAUSED}"; fi; exit 0 ;;
  *" tasks queues pause "*) [[ -n "\${STUB_QUEUE_STUCK:-}" ]] || : > "$STUB_LOG.paused.$(printf '%s\\n' "$@" | sed -n '/-calls$/p' | head -1)"; exit 0 ;;
  *" tasks queues describe "*"value(state)"*)
    q="$(printf '%s\\n' "$@" | sed -n '/-calls$/p' | head -1)"
    if [[ -e "$STUB_LOG.resumed" ]]; then printf 'RUNNING'; elif [[ -e "$STUB_LOG.paused.$q" ]]; then printf 'PAUSED'; else printf '%s' "\${STUB_QUEUE_STATE:-RUNNING}"; fi; exit 0 ;;
  *" tasks list "*) printf '%s' "\${STUB_TASKS:-}"; exit 0 ;;
  *" tasks run "*) [[ -n "\${STUB_RUN_FAIL:-}" ]] && exit 1; [[ -n "\${STUB_RUN_RESUMES:-}" ]] && : > "$STUB_LOG.resumed"; exit 0 ;;
  *" scheduler jobs describe "*) [[ -n "\${STUB_NO_JOB:-}" ]] && exit 1; exit 0 ;;
  # The job's state after a change: resume and create enable it, pause pauses it unless STUB_PAUSE_STUCK (the call
  # succeeds but the job stays as it was). Before any change, STUB_JOB_STATE (default PAUSED) is what it reads.
  *" scheduler jobs resume "*|*" scheduler jobs create "*) : > "$STUB_LOG.dispatching"; printf 'ENABLED' > "$STUB_LOG.job"; exit 0 ;;
  *" scheduler jobs pause "*) [[ -z "\${STUB_PAUSE_STUCK:-}" ]] && printf 'PAUSED' > "$STUB_LOG.job"; exit 0 ;;
  *" run services describe "*"--format=json"*)
    if [[ -n "\${STUB_JSON_DIR:-}" ]]; then
      d="$STUB_JSON_DIR"
      # A rollout that lands while dispatch is being enabled: after a resume or create, read these documents instead.
      if [[ -e "$STUB_LOG.dispatching" && -n "\${STUB_JSON_DIR_AFTER_DISPATCH:-}" ]]; then d="$STUB_JSON_DIR_AFTER_DISPATCH"; fi
      svc="$(printf '%s\\n' "$@" | sed -n '/^kopichat-/p' | head -1)"; cat "$d/$svc.json"; exit 0
    fi ;;&
  *" tasks queues describe "*"--format=json"*)
    if [[ -n "\${STUB_JSON_DIR:-}" ]]; then cat "$STUB_JSON_DIR/queue.json"; exit 0; fi ;;&
  *" run services describe kopichat-telephony "*"value(status.url)"*) printf 'https://kopichat-telephony-%s.asia-southeast1.run.app' "\${STUB_PROJECT_NUMBER:-123456789012}"; exit 0 ;;
  *" run services describe kopichat-voice-gateway "*) [[ -n "\${STUB_NO_GATEWAY:-}" ]] && exit 1; exit 0 ;;
  *" run services describe kopichat-notifier "*|*" run services describe kopichat-analyzer "*) exit 1 ;;
  *" run services describe "*"--format=json"*) printf '{}'; exit 0 ;;
esac
exit 0
`;

const CURL = `#!/bin/bash
# Test stub. Records argv and stdin, answers {"ok":true}. Never opens a socket.
stdin=""
if [[ ! -t 0 ]]; then stdin="$(cat)"; fi
printf '%s\\t' "$@" >> "$STUB_LOG.curl"; printf '\\n' >> "$STUB_LOG.curl"
printf '%s\\n---\\n' "$stdin" >> "$STUB_LOG.curl.stdin"
if [[ -n "\${STUB_HEALTH_FAIL:-}" && "$*" == */health* ]]; then exit 22; fi
printf '{"ok":true}'
exit 0
`;

/** A fresh stub directory: gcloud and curl stubs, and node reachable without the nvm directory on PATH. */
export function makeSandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'kopichat-infra-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, body] of [
    ['gcloud', GCLOUD],
    ['curl', CURL],
  ] as const) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  symlinkSync(process.execPath, join(bin, 'node'));
  const util = join(dir, 'util');
  mkdirSync(util);
  for (const name of HOST_UTILITIES) symlinkSync(findOnHostPath(name), join(util, name));
  const log = join(dir, 'gcloud.log');
  writeFileSync(log, '');
  // The default read-back documents: the deployment the scripts are told to make. A test that deploys something
  // else (other forms, a NEXT token, another region) or wants a bad read-back rewrites them with `describe()`.
  let describeDir = writeDescribeDir(dir);
  let customDescribe = false;
  const path = `${bin}:${util}`;

  /** Run a command in a scrubbed environment. */
  function exec(command: string[], env: Record<string, string | undefined>, input?: string) {
    const clean = Object.entries({ PATH: path, STUB_LOG: log, STUB_JSON_DIR: describeDir, ...env })
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${v}`);
    return spawnSync('env', ['-i', ...clean, ...command], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 60_000,
      ...(input !== undefined ? { input } : {}),
    });
  }
  // Prove the stubs are what a script would resolve, before anything runs.
  const resolved = exec(['bash', '-c', 'command -v gcloud; command -v curl; command -v node'], {});
  const [g, c, n] = resolved.stdout.trim().split('\n');
  if (g !== join(bin, 'gcloud') || c !== join(bin, 'curl') || n !== join(bin, 'node')) {
    throw new Error(`stubs are not first on PATH: ${resolved.stdout}`);
  }

  return {
    dir,
    path,
    /** Replace what the gcloud stub reads back for `run services describe ... --format=json`. */
    describe: (o: DescribeOptions = {}, extra: { queue?: object } = {}) => {
      customDescribe = true;
      describeDir = writeDescribeDir(dir, o, extra);
      return describeDir;
    },
    run: (script: string, env: Record<string, string | undefined>, input?: string) => {
      // Unless the test chose what is read back, the read-back is the deployment `env` asks for.
      if (!customDescribe) {
        describeDir = writeDescribeDir(dir, {
          ...(env.GATEWAY_REGION ? { region: env.GATEWAY_REGION } : {}),
          ...(env.STREAM_SIGNATURE_FORMS ? { forms: env.STREAM_SIGNATURE_FORMS } : {}),
          ...(env.TWILIO_AUTH_TOKEN_SECRET_VERSION ? { tokenVersion: env.TWILIO_AUTH_TOKEN_SECRET_VERSION } : {}),
          ...(env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION ? { nextVersion: env.TWILIO_AUTH_TOKEN_NEXT_SECRET_VERSION } : {}),
        });
      }
      return exec([resolve(REPO, script)], env, input);
    },
    exec,
    gcloudCalls: (): Call[] => parseLog(log),
    curlCalls: (): Call[] => parseLog(`${log}.curl`),
    curlStdin: (): string => (existsSync(`${log}.curl.stdin`) ? readFileSync(`${log}.curl.stdin`, 'utf8') : ''),
  };
}

function parseLog(file: string): Call[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ argv: line.split('\t').slice(0, -1) }));
}

/**
 * The only gcloud invocations a script may make without changing anything, matched by their exact leading
 * words. Matching is by prefix and not by "an argument equals describe": `run deploy describe` or
 * `secrets versions access 3` are not reads. `secrets versions access` is deliberately absent (it returns a secret).
 */
export const READ_ONLY_PREFIXES: readonly (readonly string[])[] = [
  ['projects', 'describe'],
  ['run', 'services', 'describe'],
  ['secrets', 'describe'],
  ['secrets', 'versions', 'describe'],
  ['tasks', 'queues', 'describe'],
  ['tasks', 'list'],
  ['scheduler', 'jobs', 'describe'],
  ['scheduler', 'jobs', 'list'],
  ['iam', 'service-accounts', 'describe'],
  ['storage', 'buckets', 'describe'],
  ['artifacts', 'repositories', 'describe'],
  ['firestore', 'databases', 'describe'],
];

/** Fail closed: anything not on the read-only list is a change, `config set` included. */
export function isMutating(call: Call): boolean {
  return !READ_ONLY_PREFIXES.some((prefix) => prefix.every((word, i) => call.argv[i] === word));
}

export function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

/** gcloud's list flag: comma separated, or `^X^` to pick another separator. */
export function splitGcloudList(value: string): string[] {
  const m = /^\^(.)\^/.exec(value);
  return m ? value.slice(3).split(m[1]!) : value.split(',');
}

export function envObject(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of splitGcloudList(value)) {
    const eq = item.indexOf('=');
    if (eq < 1 || !/^[A-Z][A-Z0-9_]*$/.test(item.slice(0, eq))) throw new Error(`not a NAME=value item: ${item.slice(0, 20)}`);
    out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return out;
}
