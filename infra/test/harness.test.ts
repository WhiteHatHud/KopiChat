import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HOST_UTILITIES, isMutating, makeSandbox } from './stubs.js';

const call = (...argv: string[]) => ({ argv });

describe('stub harness: which gcloud calls count as changes', () => {
  it.each([
    ['run', 'services', 'describe', 'kopichat-telephony', '--format=json'],
    ['secrets', 'versions', 'describe', '3', '--secret', 'twilio-auth-token'],
    ['tasks', 'queues', 'describe', 'outbound-calls'],
    ['projects', 'describe', 'demo-project'],
    ['scheduler', 'jobs', 'describe', 'kopichat-dispatch'],
    ['scheduler', 'jobs', 'list', '--location', 'l'],
  ])('%j is a read', (...argv) => expect(isMutating(call(...argv))).toBe(false));

  it.each([
    ['run', 'deploy', 'describe'],
    ['run', 'deploy', 'kopichat-voice-gateway', '--description', 'list'],
    ['run', 'services', 'update', 'kopichat-telephony', '--update-env-vars', 'A=list'],
    ['secrets', 'versions', 'access', '3', '--secret', 'twilio-auth-token'],
    ['secrets', 'create', 'describe'],
    ['tasks', 'queues', 'update', 'q', '--description', 'x'],
    ['scheduler', 'jobs', 'resume', 'kopichat-dispatch'],
    ['config', 'set', 'project', 'p'],
    ['builds', 'list'],
    [],
  ])('%j is a change', (...argv) => expect(isMutating(call(...argv))).toBe(true));
});

describe('stub harness: PATH', () => {
  it('holds only the stub directory and a directory of named host utilities', () => {
    const sb = makeSandbox();
    const dirs = sb.path.split(':');
    expect(dirs).toHaveLength(2);
    expect(dirs.some((d) => d === '/usr/bin' || d === '/bin' || d === '/usr/local/bin')).toBe(false);
    expect(readdirSync(dirs[1]!).sort()).toEqual([...HOST_UTILITIES].sort());
  });

  it('cannot reach a host binary that is not listed', () => {
    const sb = makeSandbox();
    const r = sb.exec(['bash', '-c', 'command -v ls || command -v awk || command -v python3 || echo none'], {});
    expect(r.stdout.trim()).toBe('none');
  });
});
