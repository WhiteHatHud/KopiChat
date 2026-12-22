import { FirestoreStore } from '../../src/firestore.js';

/**
 * Every emulator test opens its Firestore through this file, so the safety rules are checked in one place:
 * the host must be a local emulator, the project id must carry the `demo-` prefix (the emulator then never
 * contacts a real project), and nothing here reads a credential file.
 */
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}$/;

export const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;

export function assertEmulatorOnly(host: string | undefined, projectId: string, env: NodeJS.ProcessEnv = process.env): void {
  if (!host || !LOCAL_HOST.test(host)) throw new Error(`Refusing to run: FIRESTORE_EMULATOR_HOST must be a local emulator, got ${host ?? 'nothing'}`);
  if (!/^demo-[a-z0-9-]+$/.test(projectId)) throw new Error(`Refusing to run: project id must start with "demo-", got ${projectId}`);
  const auth = env.FIREBASE_AUTH_EMULATOR_HOST;
  if (auth && !LOCAL_HOST.test(auth)) throw new Error(`Refusing to run: FIREBASE_AUTH_EMULATOR_HOST must be local, got ${auth}`);
  for (const name of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'FIREBASE_CONFIG'] as const) {
    const v = env[name];
    if (v && !v.includes('demo-')) throw new Error(`Refusing to run: ${name} names a project that is not a demo- project`);
  }
}

/** A Firestore on the emulator for one project id, emptied first. Each test file uses its own id, because the data is per project. */
export async function openEmulatorDb(projectId: string) {
  assertEmulatorOnly(emulatorHost, projectId);
  const { initializeApp, getApps } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const app = getApps().find((a) => a.name === projectId) ?? initializeApp({ projectId }, projectId);
  const db = getFirestore(app);
  try {
    db.settings({ ignoreUndefinedProperties: true });
  } catch {
    // already initialized in this worker
  }
  const clear = async () => {
    const res = await fetch(`http://${emulatorHost}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
    if (!res.ok) throw new Error(`Could not clear the emulator: ${res.status}`);
  };
  await clear();
  return { db, clear, store: new FirestoreStore(db) };
}
