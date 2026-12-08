// Makes an organization a demo organization, or ends that (ADR 0005). A demo organization reaches only
// the test destinations listed here: "Call now", emergency calls and every alert to anyone else are
// refused, the daily check-in is not scheduled, and its screens show phone numbers masked.
//
// List only phones and inboxes whose holder has agreed to be rung and messaged by KopiChat, and say who
// that is. The file is a JSON array:
//   [{ "id": "phone-a", "label": "Test phone A", "phone": "+6591234567", "email": "ops@kopichat.example",
//      "holder": "Wei Ling (presenter)", "consentedAt": "2026-12-07T09:00:00+08:00" }]
// Each entry needs a phone or an email. Running it again replaces the whole list.
//
// Without --apply it shows what would change. --off turns demo mode off: the organization then reaches
// whoever its residents' records name, like any other.
// Usage: node infra/set-demo-destinations.mjs <project-id> <org-id> --by <your email> (--file <destinations.json> | --off) [--apply]
// Requires `gcloud auth application-default login`.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { redactPhoneNumber } from '@kopichat/core';

const usage = 'Usage: node infra/set-demo-destinations.mjs <project-id> <org-id> --by <your email> (--file <destinations.json> | --off) [--apply]';
const args = process.argv.slice(2);
const flag = (f) => {
  const i = args.indexOf(f);
  return i === -1 ? false : (args.splice(i, 1), true);
};
const option = (f) => {
  const i = args.indexOf(f);
  return i === -1 ? undefined : args.splice(i, 2)[1]?.trim();
};
const apply = flag('--apply');
const off = flag('--off');
const by = option('--by')?.toLowerCase();
const file = option('--file');
const [projectId, orgId] = args;
if (
  !projectId ||
  !/^[A-Za-z0-9-]{1,100}$/.test(orgId ?? '') ||
  args.length !== 2 ||
  !by?.includes('@') ||
  by.startsWith('--') ||
  off === Boolean(file) ||
  args.some((a) => a.startsWith('--'))
) {
  console.error(usage);
  process.exit(1);
}

const E164 = /^\+[1-9]\d{7,14}$/;
const masked = redactPhoneNumber;

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function readDestinations(path) {
  let list;
  try {
    list = JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    fail(`Could not read ${path}: ${err.message}`);
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > 20) fail('The file must be a JSON array of 1 to 20 destinations.');
  const out = list.map((d, i) => {
    const where = `Destination ${i + 1}`;
    if (!d || typeof d !== 'object') fail(`${where} is not an object.`);
    const id = String(d.id ?? '').trim();
    const label = String(d.label ?? '').trim();
    const holder = String(d.holder ?? '').trim();
    const phone = d.phone === undefined ? undefined : String(d.phone).replace(/[\s\-().]/g, '');
    const email = d.email === undefined ? undefined : String(d.email).trim().toLowerCase();
    const consentedAt = Date.parse(d.consentedAt ?? '');
    if (!/^[a-z0-9-]{1,40}$/.test(id)) fail(`${where}: id must be 1-40 lowercase letters, digits or hyphens.`);
    if (!label || label.length > 60) fail(`${where} (${id}): label must be 1-60 characters.`);
    if (!holder || holder.length > 100) fail(`${where} (${id}): say who holds it and agreed (holder).`);
    if (!phone && !email) fail(`${where} (${id}): needs a phone or an email.`);
    if (phone && !E164.test(phone)) fail(`${where} (${id}): phone must be E.164, e.g. +6591234567.`);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(`${where} (${id}): email does not look right.`);
    if (!Number.isFinite(consentedAt) || consentedAt > Date.now()) fail(`${where} (${id}): consentedAt must be a past date and time.`);
    return {
      id,
      label,
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
      holder,
      consentedAt: new Date(consentedAt).toISOString(),
      recordedBy: by,
    };
  });
  const duplicate = (key) => out.map(key).filter(Boolean).find((v, i, all) => all.indexOf(v) !== i);
  if (duplicate((d) => d.id)) fail(`Two destinations share the id ${duplicate((d) => d.id)}.`);
  if (duplicate((d) => d.phone)) fail('Two destinations share a phone number.');
  if (duplicate((d) => d.email)) fail(`Two destinations share the email ${duplicate((d) => d.email)}.`);
  // Staff tell numbers apart by what the masked form shows.
  if (duplicate((d) => d.phone && masked(d.phone))) fail(`Two phone numbers would look the same masked (${duplicate((d) => d.phone && masked(d.phone))}).`);
  return out;
}

const destinations = file ? await readDestinations(file) : null;

const app = initializeApp({ projectId });
const db = getFirestore(app);
db.settings({ ignoreUndefinedProperties: true });
const orgRef = db.collection('organizations').doc(orgId);
const snap = await orgRef.get();
if (!snap.exists) fail(`No organization ${orgId} in ${projectId}.`);
const org = snap.data();
console.log(`"${org.name}" (${orgId}), plan ${org.billing?.plan}; ${org.verifiedAt ? 'verified' : 'NOT verified: it reaches nobody until it is (infra/verify-organization.mjs)'}`);
console.log(org.demo ? `  demo organization since ${org.demo.enabledAt}, ${org.demo.destinations.length} destination(s)` : '  not a demo organization');

if (off && !org.demo) {
  console.log('Not a demo organization; nothing to turn off.');
  process.exit(0);
}

if (destinations) {
  for (const d of destinations) console.log(`  ${d.id}: ${d.label} · ${[d.phone && masked(d.phone), d.email].filter(Boolean).join(' · ')} · held by ${d.holder}`);
  const phones = new Set(destinations.map((d) => d.phone).filter(Boolean));
  const residents = (await db.collection('residents').where('orgId', '==', orgId).get()).docs.map((d) => d.data());
  const unreachable = residents.filter((r) => r.active && !phones.has(r.phone));
  if (unreachable.length) console.log(`  ${unreachable.length} active resident(s) have a number not in the list; KopiChat will not ring them.`);
}

if (!apply) {
  console.log(off ? 'Would end demo mode. Re-run with --apply.' : 'Would set these destinations. Re-run with --apply.');
  process.exit(0);
}

const at = new Date().toISOString();
const auditRef = orgRef.collection('audit').doc(`${at}_${randomUUID()}`);
const outcome = await db.runTransaction(async (tx) => {
  const current = (await tx.get(orgRef)).data();
  if (!current) return 'unchanged';
  tx.update(
    orgRef,
    off
      ? { demo: FieldValue.delete(), updatedAt: at }
      : { demo: { destinations, enabledAt: current.demo?.enabledAt ?? at, enabledBy: current.demo?.enabledBy ?? by }, updatedAt: at },
  );
  tx.create(auditRef, {
    id: auditRef.id,
    orgId,
    at,
    actor: { uid: 'operator', email: by },
    action: 'organization.demo_updated',
    target: { type: 'organization', id: orgId, label: current.name },
    // Labels only: the activity log is read on screens the numbers are kept off.
    detail: off ? { demo: false } : { demo: true, destinations: destinations.length, labels: destinations.map((d) => d.label).join(', ') },
  });
  return off ? 'turned off' : 'set';
});
if (outcome === 'unchanged') fail('The organization was deleted meanwhile; nothing done.');
console.log(`"${org.name}": demo destinations ${outcome}.`);
