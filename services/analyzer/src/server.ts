import { randomUUID } from 'node:crypto';
import { CloudTasksClient } from '@google-cloud/tasks';
import { GoogleGenAI } from '@google/genai';
import { CloudTasksQueue, GoogleOidcVerifier } from '@kopichat/cloud';
import { FirestoreStore } from '@kopichat/store';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { OAuth2Client } from 'google-auth-library';
import { createAnalyzerApp } from './app.js';
import { loadAnalyzerConfig } from './config.js';
import { GcsMediaPurger } from './gcsRetention.js';
import { GeminiCallReviewer } from './model.js';
import { GcsAudioStore, GeminiSpeechListener } from './voice.js';

const config = loadAnalyzerConfig(process.env);

// Google credentials come from the Cloud Run service account (Application Default Credentials).
const firebase = initializeApp();
const db = getFirestore(firebase);
db.settings({ ignoreUndefinedProperties: true });

const ai = new GoogleGenAI({ enterprise: true, project: config.project, location: config.gemini.location });
const tasks = new CloudTasksClient();
const queue = (name: string, targetBaseUrl: string) =>
  new CloudTasksQueue(tasks, {
    project: config.project,
    location: config.tasks.location,
    queue: name,
    targetBaseUrl,
    serviceAccountEmail: config.tasks.invokerServiceAccount,
  });

const app = createAnalyzerApp({
  store: new FirestoreStore(db),
  reviewer: new GeminiCallReviewer(ai, config.gemini.model),
  recordings: new GcsAudioStore(getStorage(firebase)),
  ...(config.recordingsBucket ? { mediaDeletion: new GcsMediaPurger(getStorage(firebase), config.recordingsBucket) } : {}),
  listener: new GeminiSpeechListener(ai, config.gemini.model),
  queue: queue(config.tasks.queue, config.publicBaseUrl),
  ...(config.notifierBaseUrl ? { notifications: queue(config.tasks.notifyQueue, config.notifierBaseUrl) } : {}),
  verifier: new GoogleOidcVerifier(new OAuth2Client(), config.publicBaseUrl, config.allowedCallers),
  now: () => new Date(),
  newId: randomUUID,
  config,
  logger: true,
});

await app.listen({ port: config.port, host: '0.0.0.0' });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
