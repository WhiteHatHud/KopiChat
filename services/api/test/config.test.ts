import { loadBudgetSettings, loadVoiceBreakerConfig } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { readApiConfig } from '../src/config.js';

describe('readApiConfig', () => {
  it('reads the recordings bucket and defaults the port', () => {
    expect(readApiConfig({ RECORDINGS_BUCKET: 'sg-kopichat-recordings' })).toEqual({
      port: 8080,
      recordingsBucket: 'sg-kopichat-recordings',
      corsOrigins: [],
      spend: loadBudgetSettings({}),
      gateway: loadVoiceBreakerConfig({}),
    });
    expect(readApiConfig({ RECORDINGS_BUCKET: 'ok-bucket', WEB_ORIGINS: 'https://kopichat.web.app, http://localhost:5173' }).corsOrigins).toEqual([
      'https://kopichat.web.app',
      'http://localhost:5173',
    ]);
    expect(() => readApiConfig({ RECORDINGS_BUCKET: 'ok-bucket', WEB_ORIGINS: 'https://kopichat.web.app/staff' })).toThrow(/without a path/);
    expect(readApiConfig({ RECORDINGS_BUCKET: ' sg-kopichat-recordings ', PORT: '9000' }).port).toBe(9000);
  });

  it('turns on staff calls only with a telephony URL, and defaults Cloud Tasks location to asia-southeast1', () => {
    const env = { RECORDINGS_BUCKET: 'ok-bucket', GOOGLE_CLOUD_PROJECT: 'proj', TASKS_INVOKER_SA: 'kopichat-tasks@proj.iam.gserviceaccount.com' };
    expect(readApiConfig(env).calls).toBeUndefined();
    expect(readApiConfig({ ...env, TELEPHONY_BASE_URL: 'https://tel.example.run.app/' }).calls).toEqual({
      telephonyBaseUrl: 'https://tel.example.run.app',
      project: 'proj',
      location: 'asia-southeast1',
      queue: 'outbound-calls',
      invokerServiceAccount: 'kopichat-tasks@proj.iam.gserviceaccount.com',
      cooldownMs: 600_000,
    });
    expect(readApiConfig({ ...env, TELEPHONY_BASE_URL: 'https://t.example', STAFF_CALL_COOLDOWN_MIN: '0' }).calls!.cooldownMs).toBe(0);
    expect(() => readApiConfig({ ...env, TELEPHONY_BASE_URL: 'http://t.example' })).toThrow(/https/);
    expect(() => readApiConfig({ ...env, TELEPHONY_BASE_URL: 'https://t.example', TASKS_INVOKER_SA: '' })).toThrow(/TASKS_INVOKER_SA/);
    expect(() => readApiConfig({ ...env, TELEPHONY_BASE_URL: 'https://t.example', STAFF_CALL_COOLDOWN_MIN: '-1' })).toThrow(/COOLDOWN/);
  });

  it('fails fast on missing or invalid values', () => {
    expect(() => readApiConfig({})).toThrow(/RECORDINGS_BUCKET is not set/);
    expect(() => readApiConfig({ RECORDINGS_BUCKET: 'gs://sg-kopichat-recordings' })).toThrow(/not a valid bucket/);
    expect(() => readApiConfig({ RECORDINGS_BUCKET: 'Upper-Case' })).toThrow(/not a valid bucket/);
    expect(() => readApiConfig({ RECORDINGS_BUCKET: 'ok-bucket', PORT: 'abc' })).toThrow(/PORT is invalid/);
    expect(() => readApiConfig({ RECORDINGS_BUCKET: 'ok-bucket', PORT: '70000' })).toThrow(/PORT is invalid/);
  });
});
