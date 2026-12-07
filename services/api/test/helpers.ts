import { Readable } from 'node:stream';
import { mapWellnessDomains, PDPA_PRIVACY_NOTICE, type CallTag, type Case, type Detection, type SpendSettings } from '@kopichat/core';
import {
  MemoryStore,
  type CallRecord,
  type CallWellbeing,
  type Membership,
  type Organization,
  type OrgRole,
  type Resident,
  type StoredCase,
} from '@kopichat/store';
import { createApiServer, ORG_HEADER, type AppDeps } from '../src/app.js';
import type { AuthAdmin, TokenVerifier, VerifiedToken } from '../src/auth.js';
import type { MediaReader } from '../src/gcs.js';
import { createSeniorProfile } from '../src/residents.js';
import { residentInputSchema, type ResidentInput } from '../src/schemas.js';

export const NOW = new Date('2026-10-01T03:00:00.000Z'); // 11:00 SGT

/** When every test token's holder signed in, in seconds as Firebase reports it: an hour before NOW. */
export const SIGNED_IN = NOW.getTime() / 1000 - 3600;

export const TOKENS: Record<string, VerifiedToken> = {
  /** Owner of org-1. */
  staff: { uid: 'staff-1', email: 'staff@example.org', emailVerified: true, authTime: SIGNED_IN },
  /** The same person, signed in again at NOW. */
  staffSignedInAgain: { uid: 'staff-1', email: 'staff@example.org', emailVerified: true, authTime: NOW.getTime() / 1000 },
  /** Member of org-1. */
  otherStaff: { uid: 'staff-2', email: 'faizal@example.org', emailVerified: true, name: 'Faizal', authTime: SIGNED_IN },
  /** Admin of org-1. */
  admin: { uid: 'staff-3', email: 'priya@example.org', emailVerified: true, name: 'Priya', authTime: SIGNED_IN },
  /** Owner of org-2, a different AAC. */
  outsider: { uid: 'staff-9', email: 'director@elsewhere.org', emailVerified: true, name: 'Darren', authTime: SIGNED_IN },
  /** Signed up, belongs nowhere yet. */
  newcomer: { uid: 'new-1', email: 'nurul@example.org', emailVerified: true, name: 'Nurul', authTime: SIGNED_IN },
  unverifiedNewcomer: { uid: 'new-2', email: 'marcus@example.org', emailVerified: false, authTime: SIGNED_IN },
  relative: { uid: 'fam-3', email: 'bob@example.org', emailVerified: true },
  unverifiedRelative: { uid: 'fam-4', email: 'bob@example.org', emailVerified: false },
  familyPhone: { uid: 'fam-1', phoneNumber: '+6591000002' },
  familyEmail: { uid: 'fam-2', email: 'Alice@Example.org', emailVerified: true },
  unverifiedEmail: { uid: 'x-1', email: 'alice@example.org', emailVerified: false },
  stranger: { uid: 'x-2', phoneNumber: '+6599999999' },
};

export class FakeVerifier implements TokenVerifier {
  async verify(idToken: string): Promise<VerifiedToken> {
    const t = TOKENS[idToken];
    if (!t) throw new Error('bad token');
    return t;
  }
}

export const fakeRecordings: MediaReader = {
  open: async () => Readable.from([Buffer.from('fictional WAV bytes')]),
};

export function residentInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Mdm Lim Siew Lan',
    preferredName: 'Auntie Siew Lan',
    phone: '+6591000001',
    callTime: '10:00',
    timeZone: 'Asia/Singapore',
    vulnerability: { livesAlone: true, hasCloseSupporter: false, needsCare: false, chronicConditions: ['diabetes'] },
    family: { name: 'Alice Lim', relationship: 'daughter', sms: '+65 9100 0002', email: 'alice@example.org' },
    ...overrides,
  };
}

/** Who `makeResident` puts in charge: staff-1, with the numbers on their membership. */
export const WEI_LING = { uid: 'staff-1', email: 'staff@example.org', name: 'Wei Ling', phone: '+6561000000' };

export function makeResident(id: string, overrides: Record<string, unknown> = {}): Resident {
  return createSeniorProfile(
    residentInputSchema.parse(
      residentInput({
        callConsent: { accepted: true, noticeVersion: PDPA_PRIVACY_NOTICE.version },
        ...overrides,
      }),
    ) as ResidentInput,
    id,
    'org-1',
    NOW,
    WEI_LING,
    WEI_LING,
  );
}

export function detection(overrides: Partial<Detection> = {}): Detection {
  return {
    residentId: 'res-1',
    rule: 'I2',
    urgency: 'watch',
    confidence: 0.8,
    summary: 'Barely ate yesterday',
    evidence: [{ callId: 'call-1', quote: 'I only had a biscuit', startMs: 1000, endMs: 2000 }],
    detectedAt: '2026-10-01T01:05:00.000Z',
    ...overrides,
  };
}

export function storedCase(overrides: Partial<StoredCase> = {}): StoredCase {
  const base: Case & { orgId: string } = {
    id: 'case-1',
    orgId: 'org-1',
    residentId: 'res-1',
    rule: 'I2',
    autoUrgency: 'watch',
    status: 'open',
    detections: [detection()],
    firstDetectedAt: '2026-10-01T01:05:00.000Z',
    updatedAt: '2026-10-01T01:05:00.000Z',
    notifications: [],
  };
  return { ...base, ...overrides };
}

export function call(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    id: 'call-1',
    residentId: 'res-1',
    source: 'live',
    status: 'completed',
    channel: 'pstn',
    startedAt: '2026-10-01T01:00:00.000Z',
    endedAt: '2026-10-01T01:04:00.000Z',
    durationSec: 240,
    audioUri: 'gs://kopichat-audio/res-1/call-1.wav',
    transcript: [
      { speaker: 'agent', text: 'Hello Auntie Siew Lan, this is KopiChat, an AI companion.', startMs: 0, endMs: 3000 },
      { speaker: 'resident', text: 'I only had a biscuit', startMs: 3500, endMs: 5000 },
    ],
    summary: { health: 'Feeling tired', meals: 'Only a biscuit yesterday', topics: ['grandson'] },
    familySummary: { health: 'A little tired', meals: 'Ate very little yesterday', topics: ['grandson'] },
    analysisPending: false,
    createdAt: '2026-10-01T01:05:00.000Z',
    ...overrides,
  };
}

export function wellbeing(tags: CallTag[], headline?: string): CallWellbeing {
  return { tags, domains: mapWellnessDomains(tags.map((t) => t.id)), ...(headline ? { headline } : {}) };
}

/** Tags said in the resident turn of `call()`. */
export function said(...ids: CallTag['id'][]): CallTag[] {
  return ids.map((id) => ({ id, turn: 1, basis: 'said', confidence: 0.9 }));
}

export function idGen(prefix = 'id'): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

const JOINED = '2026-09-01T00:00:00.000Z';

export function organization(id: string, overrides: Partial<Organization> = {}): Organization {
  return {
    id,
    name: id === 'org-1' ? 'Toa Payoh AAC' : 'Tampines Silver Care',
    timeZone: 'Asia/Singapore',
    status: 'active',
    verifiedAt: JOINED,
    verifiedBy: 'migration',
    billing: { plan: 'internal', email: 'billing@example.org', limits: { residents: 50, members: 10 } },
    createdAt: JOINED,
    createdBy: 'migration',
    updatedAt: JOINED,
    ...overrides,
  };
}

export function membership(orgId: string, token: keyof typeof TOKENS, role: OrgRole, overrides: Partial<Membership> = {}): Membership {
  const t = TOKENS[token]!;
  return {
    orgId,
    uid: t.uid,
    email: t.email!.toLowerCase(),
    ...(t.name ? { name: t.name } : {}),
    role,
    status: 'active',
    joinedAt: JOINED,
    updatedAt: JOINED,
    ...overrides,
  };
}

/**
 * org-1: staff (owner), admin, otherStaff (member). org-2: outsider (owner). Everyone has a +65 phone
 * number on their account, so they can be put in charge of a senior.
 */
export function seedAccounts(store: MemoryStore): void {
  store.seedAccounts({
    organizations: [organization('org-1'), organization('org-2')],
    memberships: [
      membership('org-1', 'staff', 'owner', { phone: WEI_LING.phone }),
      membership('org-1', 'admin', 'admin', { phone: '+6563333333' }),
      membership('org-1', 'otherStaff', 'member', { phone: '+6562222222', sms: '+6592222222' }),
      membership('org-2', 'outsider', 'owner', { phone: '+6564444444' }),
    ],
  });
}

export interface FakeAuthAdmin extends AuthAdmin {
  names: Map<string, string>;
  revoked: string[];
  validAfter: Map<string, number>;
}

export function fakeAuthAdmin(): FakeAuthAdmin {
  const names = new Map<string, string>();
  const revoked: string[] = [];
  const validAfter = new Map<string, number>();
  return {
    names,
    revoked,
    validAfter,
    setDisplayName: async (uid, name) => void names.set(uid, name),
    revokeSessions: async (uid) => {
      revoked.push(uid);
      validAfter.set(uid, Math.floor(NOW.getTime() / 1000) * 1000);
    },
    sessionsValidAfter: async (uid) => validAfter.get(uid),
  };
}

export function setup(
  opts: {
    spend?: SpendSettings;
    gateway?: AppDeps['gateway'];
    calls?: AppDeps['calls'];
    recordings?: AppDeps['recordings'];
    followUps?: AppDeps['followUps'];
    now?: () => Date;
  } = {},
) {
  const store = new MemoryStore();
  seedAccounts(store);
  const authAdmin = fakeAuthAdmin();
  const app = createApiServer({ store, verifier: new FakeVerifier(), recordings: fakeRecordings, authAdmin, now: () => NOW, newId: idGen(), ...opts });
  const as = (token: keyof typeof TOKENS | null, org?: string) => ({
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(org ? { [ORG_HEADER]: org } : {}) },
  });
  return { store, app, as, authAdmin };
}
