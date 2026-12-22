import type { App } from 'firebase-admin/app';
import { FirestoreStore } from '../../src/firestore.js';

/**
 * Every emulator test opens Firestore through this file, so the safety rules are checked in one place,
 * before the first request or child process:
 * - the Firestore host (and the Auth host, when a test uses Auth or sets it) is a local emulator;
 * - the project id is exactly `demo-<letters, digits, hyphens>`, so the emulator never contacts a real project;
 * - the project variables in the environment, if set, are demo projects too, and FIREBASE_CONFIG, if set,
 *   is JSON naming a demo project;
 * - the app that is used was created here under a dedicated name and carries the expected project id;
 * - nothing here reads a credential file.
 */
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}$/;
const DEMO_PROJECT = /^demo-[a-z0-9-]+$/;

export const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;

export interface GuardOptions {
  /** The test uses the Auth emulator: its host must be set, and local. */
  requireAuth?: boolean;
}

export function assertEmulatorOnly(host: string | undefined, projectId: string, env: NodeJS.ProcessEnv = process.env, options: GuardOptions = {}): void {
  if (!host || !LOCAL_HOST.test(host)) throw new Error(`Refusing to run: FIRESTORE_EMULATOR_HOST must be a local emulator, got ${host ?? 'nothing'}`);
  if (!DEMO_PROJECT.test(projectId)) throw new Error(`Refusing to run: project id must be "demo-" and lower-case letters, digits or hyphens, got ${projectId}`);
  const auth = env.FIREBASE_AUTH_EMULATOR_HOST;
  if (options.requireAuth && !auth) throw new Error('Refusing to run: FIREBASE_AUTH_EMULATOR_HOST must be set to a local Auth emulator');
  if (auth && !LOCAL_HOST.test(auth)) throw new Error(`Refusing to run: FIREBASE_AUTH_EMULATOR_HOST must be local, got ${auth}`);
  for (const name of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT'] as const) {
    const v = env[name];
    if (v && !DEMO_PROJECT.test(v)) throw new Error(`Refusing to run: ${name} names a project that is not a demo- project`);
  }
  const config = env.FIREBASE_CONFIG;
  if (config) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(config);
    } catch {
      throw new Error('Refusing to run: FIREBASE_CONFIG must be unset or JSON (a file path is not followed)');
    }
    const id = (parsed as { projectId?: unknown } | null)?.projectId;
    if (typeof id !== 'string' || !DEMO_PROJECT.test(id)) throw new Error('Refusing to run: FIREBASE_CONFIG does not name a demo- project');
  }
}

/**
 * The environment for a child process that talks to the emulators: the validated local hosts and the demo
 * project, and nothing else (no credentials, no inherited project settings).
 */
export function emulatorChildEnv(projectId: string, env: NodeJS.ProcessEnv = process.env, options: GuardOptions = {}): Record<string, string> {
  assertEmulatorOnly(env.FIRESTORE_EMULATOR_HOST, projectId, env, options);
  const out: Record<string, string> = { FIRESTORE_EMULATOR_HOST: env.FIRESTORE_EMULATOR_HOST!, GOOGLE_CLOUD_PROJECT: projectId, GCLOUD_PROJECT: projectId };
  if (env.FIREBASE_AUTH_EMULATOR_HOST) out.FIREBASE_AUTH_EMULATOR_HOST = env.FIREBASE_AUTH_EMULATOR_HOST;
  return out;
}

/**
 * A dedicated, named Admin app for one demo project. An app of that name is reused only after its effective
 * project id is checked; the default app and apps of other names are never touched. `client` gives a second,
 * independent client of the same project (its own connection), for tests that need two writers.
 */
export async function getEmulatorApp(projectId: string, client = 'a'): Promise<App> {
  assertEmulatorOnly(emulatorHost, projectId);
  const { initializeApp, getApps } = await import('firebase-admin/app');
  const name = `kopichat-emulator-${projectId}-${client}`;
  const existing = getApps().find((a) => a.name === name);
  const app = existing ?? initializeApp({ projectId }, name);
  if (app.options.projectId !== projectId) throw new Error(`Refusing to run: app ${name} has project id ${String(app.options.projectId)}, expected ${projectId}`);
  return app;
}

/** Firestore for a project's app, with the settings the stores need (set once per app). */
export async function emulatorFirestore(projectId: string, client = 'a') {
  const { getFirestore } = await import('firebase-admin/firestore');
  const db = getFirestore(await getEmulatorApp(projectId, client));
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // already initialized in this worker
  }
  return db;
}

/** A Firestore on the emulator for one project id, emptied first. Each test file uses its own id, because the data is per project. */
export async function openEmulatorDb(projectId: string) {
  const db = await emulatorFirestore(projectId);
  const clear = async () => {
    const res = await fetch(`http://${emulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`Could not clear the emulator: ${res.status}`);
  };
  await clear();
  return { db, clear, store: new FirestoreStore(db), /** A second client of the same project, with its own store. */ second: async () => new FirestoreStore(await emulatorFirestore(projectId, 'b')) };
}
