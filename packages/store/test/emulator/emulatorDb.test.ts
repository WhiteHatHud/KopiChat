import { describe, expect, it } from 'vitest';
import { assertEmulatorOnly, emulatorChildEnv } from './emulatorDb.js';

const HOST = '127.0.0.1:8080';

describe('emulator guard', () => {
  it('accepts a local emulator and a demo project', () => {
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', {})).not.toThrow();
    expect(() => assertEmulatorOnly('localhost:8080', 'demo-kopichat-x', { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', GOOGLE_CLOUD_PROJECT: 'demo-kopichat', FIREBASE_CONFIG: '{"projectId":"demo-kopichat"}' })).not.toThrow();
  });
  it('refuses a missing or remote host, a real project id, and a real project in the environment', () => {
    expect(() => assertEmulatorOnly(undefined, 'demo-kopichat', {})).toThrow(/local emulator/);
    expect(() => assertEmulatorOnly('firestore.googleapis.com:443', 'demo-kopichat', {})).toThrow(/local emulator/);
    expect(() => assertEmulatorOnly('127.0.0.1.evil.example:8080', 'demo-kopichat', {})).toThrow(/local emulator/);
    expect(() => assertEmulatorOnly(HOST, 'kopichat-cfb13', {})).toThrow(/demo-/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_AUTH_EMULATOR_HOST: 'identitytoolkit.googleapis.com:443' })).toThrow(/AUTH/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { GOOGLE_CLOUD_PROJECT: 'kopichat-cfb13' })).toThrow(/demo-/);
  });
  it('matches project ids exactly: "demo-" must be the prefix and nothing odd may follow', () => {
    for (const id of ['kopichat-demo-1', 'x-demo-kopichat', 'demo-', 'demo-Kopichat', 'demo-kopichat_1', 'demo-kopichat.web.app', 'demo-a b', 'DEMO-x', 'demo-x\n']) {
      expect(() => assertEmulatorOnly(HOST, id, {}), id).toThrow(/demo-/);
    }
    for (const name of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT']) {
      expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { [name]: 'prod-demo-kopichat' }), name).toThrow(/demo-/);
      expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { [name]: 'demo-kopichat,kopichat-cfb13' }), name).toThrow(/demo-/);
    }
  });
  it('requires FIREBASE_CONFIG to be unset or JSON naming a demo project, and never follows a path', () => {
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_CONFIG: '/home/someone/firebase-config.json' })).toThrow(/FIREBASE_CONFIG/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_CONFIG: '{"projectId":"kopichat-cfb13"}' })).toThrow(/FIREBASE_CONFIG/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_CONFIG: '{"note":"demo-kopichat"}' })).toThrow(/FIREBASE_CONFIG/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_CONFIG: '{"projectId":"kopichat-cfb13","x":"demo-"}' })).toThrow(/FIREBASE_CONFIG/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_CONFIG: 'null' })).toThrow(/FIREBASE_CONFIG/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_CONFIG: '' })).not.toThrow();
  });
  it('requires a local Auth emulator when the test uses Auth', () => {
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', {}, { requireAuth: true })).toThrow(/AUTH/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_AUTH_EMULATOR_HOST: 'auth.example.com:9099' }, { requireAuth: true })).toThrow(/AUTH/);
    expect(() => assertEmulatorOnly(HOST, 'demo-kopichat', { FIREBASE_AUTH_EMULATOR_HOST: '[::1]:9099' }, { requireAuth: true })).not.toThrow();
  });
  it('hands a child process only the validated hosts and the demo project', () => {
    const env = { FIRESTORE_EMULATOR_HOST: HOST, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', GOOGLE_APPLICATION_CREDENTIALS: '/secret/key.json', GOOGLE_CLOUD_PROJECT: 'demo-other', SENDGRID_API_KEY: 'x', FIREBASE_CONFIG: '{"projectId":"demo-other"}' };
    expect(emulatorChildEnv('demo-kopichat-migration', env, { requireAuth: true })).toEqual({
      FIRESTORE_EMULATOR_HOST: HOST,
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      GOOGLE_CLOUD_PROJECT: 'demo-kopichat-migration',
      GCLOUD_PROJECT: 'demo-kopichat-migration',
    });
    expect(() => emulatorChildEnv('demo-kopichat', { ...env, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' })).toThrow(/local emulator/);
    expect(() => emulatorChildEnv('demo-kopichat', { ...env, FIREBASE_AUTH_EMULATOR_HOST: 'auth.example.com:9099' })).toThrow(/AUTH/);
  });
});
