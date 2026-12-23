import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { streamUrl } from '../streamDeploy.mjs';
import { isMutating, makeSandbox } from './stubs.js';

// The helper runs under `env -i` against stub executables: gcloud only answers from fixture files.
const URL_ = streamUrl('123456789012', 'us-central1');
const HOST = URL_.replace('wss://', '').replace('/twilio/stream', '');
const PHONE = '+6500000000';

function svc(env: Record<string, string>, secrets: Record<string, [string, string]>, url: string) {
  return {
    metadata: { annotations: { 'run.googleapis.com/urls': JSON.stringify([url]) } },
    spec: { template: { spec: { containers: [{ env: [
      ...Object.entries(env).map(([name, value]) => ({ name, value })),
      ...Object.entries(secrets).map(([name, [n, k]]) => ({ name, valueFrom: { secretKeyRef: { name: n, key: k } } })),
    ] }] } } },
    status: { url, latestCreatedRevisionName: 'r1', latestReadyRevisionName: 'r1', traffic: [{ revisionName: 'r1', percent: 100 }] },
  };
}

function fixtures(over: { voiceUrl?: string; queue?: object } = {}) {
  const sb = makeSandbox();
  const dir = join(sb.dir, 'gate-b-fixtures');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'kopichat-voice-gateway.json'), JSON.stringify(
    svc({ STREAM_SIGNATURE_MODE: 'enforce', STREAM_SIGNATURE_FORMS: 'wss+wss_slash', PUBLIC_STREAM_URL: URL_ }, { TWILIO_AUTH_TOKEN: ['twilio-auth-token', '3'] }, `https://${HOST}`)));
  writeFileSync(join(dir, 'kopichat-telephony.json'), JSON.stringify(
    svc({ VOICE_STREAM_URL: over.voiceUrl ?? URL_, TWILIO_VOICE_FROM: PHONE }, { TWILIO_AUTH_TOKEN: ['twilio-auth-token', '3'] }, 'https://kopichat-telephony-x.run.app')));
  writeFileSync(join(dir, 'queue.json'), JSON.stringify(over.queue ?? { retryConfig: { maxAttempts: 1, maxRetryDuration: '0s' } }));
  return { sb, dir };
}
const ENV = { PROJECT_ID: 'demo-project', STREAM_SIGNATURE_FORMS: 'wss+wss_slash', TWILIO_AUTH_TOKEN_SECRET_VERSION: '3' };

describe('infra/gate-b-readback.sh', () => {
  it('passes the approved deployment and prints statuses only', () => {
    const { sb, dir } = fixtures();
    const r = sb.run('infra/gate-b-readback.sh', { ...ENV, STUB_JSON_DIR: dir });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('B1 pass\nB2 pass\nB3 pass\nB4 skipped\nGATE B pass\n');
    expect(r.stdout + r.stderr).not.toContain(PHONE);
  });

  it('runs only reads', () => {
    const { sb, dir } = fixtures();
    sb.run('infra/gate-b-readback.sh', { ...ENV, GATE_B_DRILL: '1', STUB_JSON_DIR: dir });
    const calls = sb.gcloudCalls();
    expect(calls.length).toBe(3);
    expect(calls.filter(isMutating)).toEqual([]);
  });

  it('fails, exit non-zero, when telephony differs, without printing either URL or the phone number', () => {
    const { sb, dir } = fixtures({ voiceUrl: `${URL_}/` });
    const r = sb.run('infra/gate-b-readback.sh', { ...ENV, STUB_JSON_DIR: dir });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/B2 fail/);
    expect(r.stdout + r.stderr).not.toMatch(/run\.app|\+65/);
  });

  it('B4 under GATE_B_DRILL: passes at 1 and 0s, fails on 10 attempts', () => {
    const ok = fixtures();
    expect(ok.sb.run('infra/gate-b-readback.sh', { ...ENV, GATE_B_DRILL: '1', STUB_JSON_DIR: ok.dir }).stdout).toMatch(/B4 pass/);
    const bad = fixtures({ queue: { retryConfig: { maxAttempts: 10, maxRetryDuration: '0s' } } });
    const r = bad.sb.run('infra/gate-b-readback.sh', { ...ENV, GATE_B_DRILL: '1', STUB_JSON_DIR: bad.dir });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/B4 fail/);
  });

  it('requires the expected values and makes no call without them', () => {
    const sb = makeSandbox();
    const r = sb.run('infra/gate-b-readback.sh', { PROJECT_ID: 'demo-project' });
    expect(r.status).not.toBe(0);
    expect(sb.gcloudCalls()).toEqual([]);
  });

  it('says nothing of an unreadable document', () => {
    const { sb, dir } = fixtures();
    writeFileSync(join(dir, 'kopichat-telephony.json'), `{"VOICE": "${PHONE}" oops`);
    const r = sb.run('infra/gate-b-readback.sh', { ...ENV, STUB_JSON_DIR: dir });
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).not.toContain(PHONE);
  });
});
