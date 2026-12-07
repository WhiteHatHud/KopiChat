// Creates the shared demo accounts, or puts them back, from a file kept out of the repository.
// Staff accounts become members of the organization; family accounts only get a password, and see a
// resident once that resident's family access lists them. Running it again resets every password to the
// file's, which is how to recover after someone changes one.
// Usage: node infra/set-demo-accounts.mjs <project-id> <org-id> <accounts-file>
//   accounts-file: {"accounts": [{"email": "ops@kopichat.example", "password": "...", "name": "...", "kind": "staff" | "family"}]}
// Requires `gcloud auth application-default login`.
import { readFileSync } from 'node:fs';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { buildMembershipKey } from '@kopichat/store';

const usage = 'Usage: node infra/set-demo-accounts.mjs <project-id> <org-id> <accounts-file>';
const [projectId, orgId, file] = process.argv.slice(2);
if (!projectId || !/^[A-Za-z0-9-]{1,100}$/.test(orgId ?? '') || !file || process.argv.length > 5) {
  console.error(usage);
  process.exit(1);
}
const { accounts } = JSON.parse(readFileSync(file, 'utf8'));
for (const a of accounts) {
  if (!a.email?.includes('@') || !a.password || !a.name || !['staff', 'family'].includes(a.kind)) {
    console.error(`Each account needs email, password, name and kind (staff or family): ${a.email ?? '?'}`);
    process.exit(1);
  }
}

const app = initializeApp({ projectId });
const auth = getAuth(app);
const db = getFirestore(app);
const org = await db.collection('organizations').doc(orgId).get();
if (!org.exists) {
  console.error(`No organization ${orgId} in ${projectId}.`);
  process.exit(1);
}

for (const a of accounts) {
  const email = a.email.trim().toLowerCase();
  const fields = { email, password: a.password, displayName: a.name, emailVerified: true, disabled: false };
  let user;
  try {
    user = await auth.updateUser((await auth.getUserByEmail(email)).uid, fields);
  } catch (err) {
    if (err?.code !== 'auth/user-not-found') throw err;
    user = await auth.createUser(fields);
  }
  if (a.kind === 'family') {
    console.log(`family ${email} ready`);
    continue;
  }
  const at = new Date().toISOString();
  const ref = db.collection('memberships').doc(buildMembershipKey(orgId, user.uid));
  // Never lower an owner or admin who happens to share the address; only add or reactivate a member.
  const outcome = await db.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    if (current.exists) {
      tx.update(ref, { status: 'active', name: a.name, updatedAt: at });
      return `kept as ${current.data().role}`;
    }
    tx.create(ref, { orgId, uid: user.uid, email, name: a.name, role: 'member', status: 'active', joinedAt: at, updatedAt: at });
    return 'added as member';
  });
  console.log(`staff  ${email} ${outcome} of "${org.data().name}"`);
}
