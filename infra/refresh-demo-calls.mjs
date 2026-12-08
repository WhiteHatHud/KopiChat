// Rewrites the fictional Singapore Active Ageing Centres' call histories so they end today, and
// points their sample cases at the new calls. Run it before a demo; `npm run demo:companies` only
// adds missing records and never moves dates. Seniors are matched by name among records carrying
// the demo marker, so copies of a demo senior in another organization are refreshed too. Seniors,
// schedules and case statuses stay.
// Usage: node infra/refresh-demo-calls.mjs <project-id> [--apply]
// Requires `npm run build -w @kopichat/api` and `gcloud auth application-default login`.
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { DEMO_SEED, generateDemoSeedData } from '../services/api/dist/demo.js';

const [projectId, flag] = process.argv.slice(2);
if (!projectId || (flag && flag !== '--apply') || process.argv.length > 4) {
  console.error('Usage: node infra/refresh-demo-calls.mjs <project-id> [--apply]');
  process.exit(1);
}
const apply = flag === '--apply';
const db = getFirestore(initializeApp({ projectId }));
db.settings({ ignoreUndefinedProperties: true });

const data = generateDemoSeedData(new Date());
const byName = new Map(data.residents.map((r) => [r.name, r]));
const residents = (await db.collection('residents').where('demoSeed', '==', DEMO_SEED).get()).docs;
const cases = (await db.collection('cases').where('demoSeed', '==', DEMO_SEED).get()).docs;

let batch = db.batch();
let pending = 0;
const write = async (ref, value) => {
  batch.set(ref, value);
  if (++pending === 400) {
    if (apply) await batch.commit();
    batch = db.batch();
    pending = 0;
  }
};

for (const doc of residents) {
  const source = byName.get(doc.data().name);
  if (!source) {
    console.log(`${doc.id}: ${doc.data().name} is not a demo senior name; left alone`);
    continue;
  }
  const calls = data.calls.filter((c) => c.residentId === source.id);
  for (const call of calls) {
    await write(doc.ref.collection('calls').doc(call.id), { ...call, residentId: doc.id, demoSeed: DEMO_SEED });
  }
  const latest = calls.map((c) => c.startedAt).sort().at(-1);
  console.log(`${doc.id}: ${calls.length} calls for ${doc.data().name}, latest ${latest}`);

  for (const stored of cases.filter((c) => c.data().residentId === doc.id)) {
    const fresh = data.cases.find((c) => c.residentId === source.id);
    if (!fresh) continue;
    const detections = fresh.detections.map((d) => ({ ...d, residentId: doc.id }));
    await write(stored.ref, { ...stored.data(), detections, firstDetectedAt: fresh.firstDetectedAt, updatedAt: fresh.updatedAt });
    console.log(`  ${stored.id}: detected ${fresh.firstDetectedAt}, still ${stored.data().status}`);
  }
}
if (apply && pending) await batch.commit();
console.log(apply ? 'Written.' : 'Preview only; run again with --apply to write.');
