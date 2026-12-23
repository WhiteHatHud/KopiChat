import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO = resolve(import.meta.dirname, '../..');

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
  *" run services describe "*"--format=json"*)
    if [[ -n "\${STUB_JSON_DIR:-}" ]]; then
      svc="$(printf '%s\\n' "$@" | sed -n '/^kopichat-/p' | head -1)"; cat "$STUB_JSON_DIR/$svc.json"; exit 0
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
  const log = join(dir, 'gcloud.log');
  writeFileSync(log, '');
  const path = `${bin}:/usr/bin:/bin`;

  /** Run a command in a scrubbed environment. */
  function exec(command: string[], env: Record<string, string | undefined>, input?: string) {
    const clean = Object.entries({ PATH: path, STUB_LOG: log, ...env })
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
    run: (script: string, env: Record<string, string | undefined>, input?: string) => exec([resolve(REPO, script)], env, input),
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

/** Fail closed: anything that is not clearly a read is treated as a change, `config set` included. */
export function isMutating(call: Call): boolean {
  return !call.argv.some((a) => a === 'describe' || a === 'list' || a === 'access');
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
