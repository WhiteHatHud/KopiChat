import { buildCallSpeechMetrics, consentWithdrawalCount, hasRecordedConsent, type ConsentWithdrawal } from '@kopichat/core';
import { canonicalizeEmail, canonicalizePhone } from './auth.js';
import { HttpError } from './errors.js';
import type { CallRecord, FamilyAccess, FamilyContact, Resident, ResidentOwner, StaffContact } from '@kopichat/store';
import type { CallImport, ResidentInput, ResidentPatch } from './schemas.js';

type FamilyInput = NonNullable<ResidentInput['family']>;

/** The signed-in AAC staff account making a change. */
export interface StaffActor {
  uid: string;
  email?: string;
  name?: string;
  phone?: string;
  sms?: string;
}

/** A member of the team who can be put in charge of a senior: one alerts can reach by phone. */
export type ResponsibleStaff = StaffActor & { phone: string };

export function hasStaffPhone(staff: StaffActor): staff is ResponsibleStaff {
  return Boolean(staff.phone);
}

/** The responsible staff member is in charge, so alerts go to their account's numbers. */
export function buildStaffContact(staff: ResponsibleStaff): StaffContact {
  return {
    uid: staff.uid,
    name: staff.name ?? staff.email ?? 'Care team',
    phone: staff.phone,
    voice: staff.phone,
    ...(staff.sms ? { sms: staff.sms } : {}),
    ...(staff.email ? { email: staff.email } : {}),
  };
}

/** Enough for a family; each entry is a next-of-kin viewer who can read about the senior's days. */
export const FAMILY_ACCESS_MAX = 5;

function contactLookup(f: FamilyInput | undefined): string[] {
  if (!f) return [];
  return [f.sms && canonicalizePhone(f.sms), f.email && canonicalizeEmail(f.email)].filter((v): v is string => Boolean(v));
}

/** The one place `familyLookup` is computed, so access granted and access revoked cannot drift apart. */
function lookupOf(family: FamilyInput | undefined, access: FamilyAccess[] | undefined): string[] {
  return [...new Set([...contactLookup(family), ...(access ?? []).map((a) => a.email)])];
}

function ownerOf(staff: StaffActor, at: string): ResidentOwner {
  return { uid: staff.uid, ...(staff.email ? { email: staff.email } : {}), ...(staff.name ? { name: staff.name } : {}), since: at };
}

export function isResidentCoordinator(r: Resident, uid: string): boolean {
  return r.owner?.uid === uid;
}

/** The primary next-of-kin contact, who gets alerts, as opposed to someone only allowed to view. */
export function matchesPrimaryNok(r: Resident, contacts: string[]): boolean {
  return contactLookup(r.family).some((c) => contacts.includes(c));
}

function toFamily(f: FamilyInput, previous?: FamilyContact): FamilyContact {
  const sameContacts = previous && contactLookup(previous).join() === contactLookup(f).join();
  return {
    ...f,
    // The SMS number doubles as the number for automated voice alerts in emergencies.
    voice: f.sms,
    pushTokens: sameContacts ? (previous.pushTokens ?? []) : [],
  };
}

/**
 * `inCharge` is responsible for the senior until they hand them over: whoever registers them,
 * unless an admin registers them for a colleague.
 */
export function createSeniorProfile(
  input: ResidentInput,
  id: string,
  orgId: string,
  now: Date,
  staff: StaffActor,
  inCharge: ResponsibleStaff,
): Resident {
  const at = now.toISOString();
  const { family, serviceStartedAt, callConsent, staffUid: _staffUid, ...rest } = input;
  return {
    ...rest,
    id,
    orgId,
    staff: buildStaffContact(inCharge),
    ...(family ? { family: toFamily(family) } : {}),
    ...(callConsent
      ? {
          callConsent: { ...callConsent, recordedAt: at, recordedBy: staff.uid },
          consent: { shareMood: true, recordedAt: at, recordedBy: staff.uid },
        }
      : {}),
    owner: ownerOf(inCharge, at),
    familyAccess: [],
    familyLookup: lookupOf(family, []),
    serviceStartedAt: serviceStartedAt ?? at,
    ...(!callConsent && !serviceStartedAt ? { serviceStartPending: true } : {}),
    active: true,
    createdAt: at,
    updatedAt: at,
  };
}

export function updateSeniorProfile(r: Resident, patch: ResidentPatch, now: Date, staffUid = 'unknown', staffName?: string): Resident {
  const {
    family,
    shareMood,
    familySharingRevision,
    callConsent,
    withdrawCallConsent,
    callConsentRevision: expectedRevision,
    portrait,
    ...rest
  } = patch;
  const at = now.toISOString();
  const next: Resident = { ...r, ...rest, updatedAt: at };
  const withdrawal = (previous?: ConsentWithdrawal): ConsentWithdrawal => ({
    at,
    by: staffUid,
    ...(staffName ? { name: staffName } : {}),
    revision: (previous?.revision ?? 0) + 1,
  });
  if (portrait === null) delete next.portrait;
  else if (portrait) next.portrait = portrait;
  // Who heard it and when is the point of recording PDPA consent, so it is written server-side.
  if (shareMood !== undefined && shareMood !== r.consent?.shareMood) {
    const previous = r.consent?.lastWithdrawal;
    if (previous && familySharingRevision !== previous.revision) {
      throw new HttpError(409, 'Family sharing changed. Refresh the senior’s details before recording approval.', 'consent_changed');
    }
    const lastWithdrawal = !shareMood && r.consent?.shareMood ? withdrawal(previous) : previous;
    next.consent = { shareMood, recordedAt: at, recordedBy: staffUid, ...(lastWithdrawal ? { lastWithdrawal } : {}) };
  }
  if (withdrawCallConsent && r.callConsent && hasRecordedConsent(r.callConsent)) {
    if ((expectedRevision ?? 0) !== consentWithdrawalCount(r.callConsent)) {
      throw new HttpError(409, 'Call approval changed. Refresh the senior’s details before recording withdrawal.', 'consent_changed');
    }
    next.callConsent = { ...r.callConsent, accepted: false, lastWithdrawal: withdrawal(r.callConsent.lastWithdrawal) };
  }
  if (callConsent && !hasRecordedConsent(r.callConsent)) {
    const lastWithdrawal = r.callConsent?.lastWithdrawal;
    const { revision, ...approval } = callConsent;
    if (lastWithdrawal && revision !== lastWithdrawal.revision) {
      throw new HttpError(409, 'Call approval changed. Refresh the senior’s details before recording approval.', 'consent_changed');
    }
    next.callConsent = { ...approval, recordedAt: at, recordedBy: staffUid, ...(lastWithdrawal ? { lastWithdrawal } : {}) };
    // The current first-use PDPA notice includes family mood/loneliness updates. Keep any
    // previously recorded choice, including an opt-out, and any explicit sharing change.
    if (!r.callConsent && shareMood === undefined && !r.consent) {
      next.consent = { shareMood: true, recordedAt: at, recordedBy: staffUid };
    }
    // A delayed enrolment must still get its full baseline and first check-in rotation.
    // Legacy residents and explicitly backdated imports retain their existing service start.
    if (r.serviceStartPending) {
      next.serviceStartedAt = at;
      delete next.serviceStartPending;
    }
  }
  if (family === null) {
    delete next.family;
  } else if (family) {
    next.family = toFamily(family, r.family);
  }
  next.familyLookup = lookupOf(next.family, next.familyAccess);
  return next;
}

export function takeSeniorOwnership(r: Resident, staff: ResponsibleStaff, now: Date): Resident {
  return { ...r, owner: ownerOf(staff, now.toISOString()), staff: buildStaffContact(staff), updatedAt: now.toISOString() };
}

/** An admin deciding who is responsible, whoever was before. */
export function reassignSeniorOwner(r: Resident, to: ResponsibleStaff, now: Date): Resident {
  if (isResidentCoordinator(r, to.uid)) return r;
  return takeSeniorOwnership(r, to, now);
}

/**
 * Brings the contact up to date with the account it was copied from, after its numbers changed.
 * A contact typed in before staff were chosen from the team is replaced by the owner's.
 */
export function syncCoordinatorContact(r: Resident, staff: ResponsibleStaff, now: Date): Resident {
  const theirs = r.staff?.uid ? r.staff.uid === staff.uid : r.owner?.uid === staff.uid;
  if (!theirs) return r;
  const staffContact = buildStaffContact(staff);
  if (JSON.stringify(staffContact) === JSON.stringify(r.staff)) return r;
  return { ...r, staff: staffContact, updatedAt: now.toISOString() };
}

/**
 * Nobody is responsible until someone takes them on, but alerts still need somewhere to go,
 * so they keep going to the staff member who was previously in charge.
 */
export function unassignSeniorOwner(r: Resident, now: Date): Resident {
  const { owner: _owner, ...rest } = r;
  return { ...rest, updatedAt: now.toISOString() };
}

export type GrantOutcome = 'added' | 'already_has_access' | 'family_contact' | 'full';

/** `email` must already be normalized. Granting twice is not an error: the access is there. */
export function addNokViewer(r: Resident, email: string, staffUid: string, now: Date): { resident: Resident; outcome: GrantOutcome } {
  const access = r.familyAccess ?? [];
  if (access.some((a) => a.email === email)) return { resident: r, outcome: 'already_has_access' };
  if (contactLookup(r.family).includes(email)) return { resident: r, outcome: 'family_contact' };
  if (access.length >= FAMILY_ACCESS_MAX) return { resident: r, outcome: 'full' };
  const at = now.toISOString();
  const familyAccess = [...access, { email, addedAt: at, addedBy: staffUid }];
  return { resident: { ...r, familyAccess, familyLookup: lookupOf(r.family, familyAccess), updatedAt: at }, outcome: 'added' };
}

export type RevokeOutcome = 'removed' | 'not_found' | 'family_contact';

/** The primary next-of-kin's own access goes with the contact, so it is changed there rather than here. */
export function removeNokViewer(r: Resident, email: string, now: Date): { resident: Resident; outcome: RevokeOutcome } {
  const access = r.familyAccess ?? [];
  if (!access.some((a) => a.email === email)) {
    return { resident: r, outcome: contactLookup(r.family).includes(email) ? 'family_contact' : 'not_found' };
  }
  const familyAccess = access.filter((a) => a.email !== email);
  return { resident: { ...r, familyAccess, familyLookup: lookupOf(r.family, familyAccess), updatedAt: now.toISOString() }, outcome: 'removed' };
}

export function registerNokPushToken(r: Resident, token: string, max = 10): Resident {
  if (!r.family) return r;
  const tokens = [...(r.family.pushTokens ?? []).filter((t) => t !== token), token].slice(-max);
  return { ...r, family: { ...r.family, pushTokens: tokens } };
}

/** USR-04: imported calls feed the speech baseline (I3) and, after analysis, conversation memory. */
export function createImportedCallRecords(r: Resident, input: CallImport, newId: () => string, now: Date): CallRecord[] {
  return input.calls.map((c) => {
    const id = newId();
    return {
      id,
      residentId: r.id,
      source: 'imported',
      status: 'completed',
      channel: r.channel,
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      durationSec: Math.round((Date.parse(c.endedAt) - Date.parse(c.startedAt)) / 1000),
      transcript: c.transcript,
      speech: buildCallSpeechMetrics(id, c.startedAt, c.transcript, null),
      analysisPending: true,
      createdAt: now.toISOString(),
    };
  });
}
