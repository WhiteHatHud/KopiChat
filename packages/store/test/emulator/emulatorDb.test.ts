import { describe, expect, it } from 'vitest';
import { assertEmulatorOnly } from './emulatorDb.js';

describe('emulator guard', () => {
  it('accepts a local emulator and a demo project', () => {
    expect(() => assertEmulatorOnly('127.0.0.1:8080', 'demo-kopichat', {})).not.toThrow();
    expect(() => assertEmulatorOnly('localhost:8080', 'demo-kopichat-x', { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099', GOOGLE_CLOUD_PROJECT: 'demo-kopichat' })).not.toThrow();
  });
  it('refuses a missing or remote host, a real project id, and a real project in the environment', () => {
    expect(() => assertEmulatorOnly(undefined, 'demo-kopichat', {})).toThrow(/local emulator/);
    expect(() => assertEmulatorOnly('firestore.googleapis.com:443', 'demo-kopichat', {})).toThrow(/local emulator/);
    expect(() => assertEmulatorOnly('127.0.0.1.evil.example:8080', 'demo-kopichat', {})).toThrow(/local emulator/);
    expect(() => assertEmulatorOnly('127.0.0.1:8080', 'kopichat-cfb13', {})).toThrow(/demo-/);
    expect(() => assertEmulatorOnly('127.0.0.1:8080', 'demo-kopichat', { FIREBASE_AUTH_EMULATOR_HOST: 'identitytoolkit.googleapis.com:443' })).toThrow(/AUTH/);
    expect(() => assertEmulatorOnly('127.0.0.1:8080', 'demo-kopichat', { GOOGLE_CLOUD_PROJECT: 'kopichat-cfb13' })).toThrow(/demo-/);
  });
});
