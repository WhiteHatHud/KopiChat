import { loadBudgetSettings } from '@kopichat/core';
import { describe, expect, it } from 'vitest';
import { loadAnalyzerConfig } from '../src/config.js';

const base = {
  PUBLIC_BASE_URL: 'https://kopichat-analyzer.example.run.app/',
  GOOGLE_CLOUD_PROJECT: 'kopichat-test',
  TASKS_INVOKER_SA: 'kopichat-tasks@kopichat-test.iam.gserviceaccount.com',
};

describe('loadAnalyzerConfig', () => {
  it('applies Singapore defaults', () => {
    expect(loadAnalyzerConfig(base)).toEqual({
      port: 8080,
      publicBaseUrl: 'https://kopichat-analyzer.example.run.app',
      project: 'kopichat-test',
      gemini: { location: 'global', model: 'gemini-3.8-flash' },
      appBaseUrl: 'https://kopichat-test.web.app',
      staffLocale: 'en',
      tasks: { location: 'asia-southeast1', queue: 'call-analysis', notifyQueue: 'notifications', invokerServiceAccount: base.TASKS_INVOKER_SA },
      allowedCallers: [base.TASKS_INVOKER_SA],
      leaseSec: 300,
      settleSec: 60,
      modelAttempts: 4,
      spend: loadBudgetSettings({}),
    });
  });

  it('reads overrides', () => {
    const c = loadAnalyzerConfig({
      ...base,
      PORT: '9000',
      GEMINI_LOCATION: 'asia-southeast1',
      GEMINI_MODEL: 'gemini-3.8-pro',
      APP_BASE_URL: 'https://app.example',
      STAFF_LOCALE: 'en',
      NOTIFIER_BASE_URL: 'https://notifier.example/',
      ANALYSIS_QUEUE: 'q',
      NOTIFY_QUEUE: 'n',
      TASKS_LOCATION: 'us-central1',
      TASK_CALLER_EMAILS: 'a@x.iam.gserviceaccount.com, b@x.iam.gserviceaccount.com',
      ANALYSIS_LEASE_SEC: '120',
      ANALYSIS_SETTLE_SEC: '0',
      MODEL_ATTEMPTS: '2',
    });
    expect(c).toMatchObject({
      port: 9000,
      gemini: { location: 'asia-southeast1', model: 'gemini-3.8-pro' },
      appBaseUrl: 'https://app.example',
      staffLocale: 'en',
      notifierBaseUrl: 'https://notifier.example',
      tasks: { location: 'us-central1', queue: 'q', notifyQueue: 'n' },
      allowedCallers: ['a@x.iam.gserviceaccount.com', 'b@x.iam.gserviceaccount.com'],
      leaseSec: 120,
      settleSec: 0,
      modelAttempts: 2,
    });
  });

  it('rejects missing or invalid settings', () => {
    for (const name of ['PUBLIC_BASE_URL', 'GOOGLE_CLOUD_PROJECT', 'TASKS_INVOKER_SA'] as const) {
      expect(() => loadAnalyzerConfig({ ...base, [name]: '' })).toThrow(`${name} is not set`);
    }
    expect(() => loadAnalyzerConfig({ ...base, PUBLIC_BASE_URL: 'http://x.example' })).toThrow('https');
    expect(() => loadAnalyzerConfig({ ...base, NOTIFIER_BASE_URL: 'not a url' })).toThrow('not a valid URL');
    expect(() => loadAnalyzerConfig({ ...base, STAFF_LOCALE: 'fr' })).toThrow('STAFF_LOCALE');
    expect(() => loadAnalyzerConfig({ ...base, MODEL_ATTEMPTS: '0' })).toThrow('MODEL_ATTEMPTS');
    expect(() => loadAnalyzerConfig({ ...base, ANALYSIS_LEASE_SEC: '1.5' })).toThrow('ANALYSIS_LEASE_SEC');
  });
});
