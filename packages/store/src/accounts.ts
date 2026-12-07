/**
 * Staff accounts belong to organizations: a care company and the people who work for it. Everything
 * staff can see or change (residents, their calls, cases, held messages) belongs to exactly one
 * organization, and a member of staff only ever sees their own organization's.
 *
 * Firebase Auth proves who someone is; a `Membership` is what makes them staff, and of which
 * organization, in which role. It is read on every request, so a change takes effect at once.
 */

import type { Store } from './types.js';

export type OrgRole = 'owner' | 'admin' | 'member';

/** Owners are made by promotion, never by invitation, so a mistyped address cannot take over an organization. */
export type InvitableRole = Exclude<OrgRole, 'owner'>;

/** Nothing is charged yet: `trial` is every self-serve organization, `internal` our own and migrated ones. */
export type Plan = 'trial' | 'internal';

export interface OrgLimits {
  residents: number;
  /** Active members plus pending invitations. */
  members: number;
}

/** Groundwork for billing. Limits are enforced now, so a self-serve trial cannot run up costs for everyone. */
export interface OrgBilling {
  plan: Plan;
  /** Where invoices will go once there are any. */
  email: string;
  limits: OrgLimits;
  /** The payment provider's customer, once one exists. */
  customerId?: string;
}

export interface Organization {
  id: string;
  name: string;
  /** IANA time zone used for new residents and for dates shown to staff. */
  timeZone: string;
  /** A suspended organization's staff cannot sign in to it; its residents' calls are not affected. */
  status: 'active' | 'suspended';
  /** Set by a KopiChat operator who has verified the AAC or care organisation; see `isOrgVerifiedForOutreach`. */
  verifiedAt?: string;
  /** The operator's account, or 'migration' for organisations migrated from earlier deployments. */
  verifiedBy?: string;
  callMediaRetention?: import('@kopichat/core').CallMediaRetention;
  billing: OrgBilling;
  /**
   * Present on a sandbox organisation used to demonstrate KopiChat: it reaches only these test
   * destinations and screens display redacted phone numbers. Set by an operator, never by staff.
   */
  demo?: DemoSettings;
  createdAt: string;
  /** uid of the account that created it, or 'migration'. */
  createdBy: string;
  updatedAt: string;
}

/** A phone or inbox whose holder has agreed to be rung and messaged by KopiChat during demonstrations. */
export interface DemoDestination {
  /** Short and stable; what staff pick in the app instead of the number. */
  id: string;
  /** What staff see, e.g. "Test phone A". */
  label: string;
  /** E.164. */
  phone?: string;
  /** Normalized. */
  email?: string;
  /** Who carries the device and gave the agreement. */
  holder: string;
  consentedAt: string;
  /** The operator who recorded the agreement. */
  recordedBy: string;
}

export interface DemoSettings {
  destinations: DemoDestination[];
  enabledAt: string;
  enabledBy: string;
}

export type DemoChannel = 'voice' | 'sms' | 'email';

export function isSandboxOrg(org: Organization | null | undefined): org is Organization & { demo: DemoSettings } {
  return !!org?.demo;
}

/** The registered test destination a number or address belongs to, if any. */
export function findSandboxDestination(org: Organization | null | undefined, channel: DemoChannel, address: string): DemoDestination | undefined {
  const want = channel === 'email' ? address.trim().toLowerCase() : address;
  return org?.demo?.destinations.find((d) => (channel === 'email' ? d.email === want : d.phone === want));
}

/**
 * Whether the organisation may reach this number or address. Outside a sandbox org every target is
 * permitted (subject to verification via `isOrgVerifiedForOutreach`); inside one, only registered test targets are allowed.
 */
export function isTargetAddressPermitted(org: Organization | null | undefined, channel: DemoChannel, address: string | undefined): boolean {
  if (!address) return false;
  if (!org?.demo) return true;
  return findSandboxDestination(org, channel, address) !== undefined;
}

/**
 * Whether KopiChat may place calls or send alerts on behalf of this AAC or care organisation.
 */
export function isOrgVerifiedForOutreach(org: Organization | null | undefined): boolean {
  return !!org?.verifiedAt;
}

/** For background workers holding a senior or outbox message. */
export async function canOrgReachContacts(store: Pick<Store, 'getOrganization'>, orgId: string | undefined): Promise<boolean> {
  return !!orgId && isOrgVerifiedForOutreach(await store.getOrganization(orgId));
}

export interface Membership {
  orgId: string;
  uid: string;
  /** Normalized; copied from the verified account so the team list needs no Auth lookups. */
  email: string;
  name?: string;
  /**
   * Where alerts reach them as the staff member in charge of a resident. Kept on every membership
   * of the account, like the name. Nobody can be put in charge until they have a phone number.
   */
  phone?: string;
  sms?: string;
  role: OrgRole;
  /** A disabled member keeps their place in the history but cannot act for the organization. */
  status: 'active' | 'disabled';
  joinedAt: string;
  updatedAt: string;
  /** ID tokens from sign-ins before this time are refused ("sign out everywhere"). */
  sessionsValidAfter?: string;
}

/** Who did something, as it was when they did it. */
export interface StaffRef {
  uid: string;
  email?: string;
  name?: string;
}

export type InvitationStatus = 'pending' | 'accepted' | 'declined' | 'revoked';

/**
 * Bound to an email address rather than a secret link: it can only be accepted by an account that
 * has proved it holds that address, so a forwarded or leaked link gives nobody access.
 */
export interface Invitation {
  id: string;
  orgId: string;
  /** Shown to the invitee, who cannot read the organization itself yet. */
  orgName: string;
  /** Normalized. */
  email: string;
  role: InvitableRole;
  status: InvitationStatus;
  invitedBy: StaffRef;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  /** uid of whoever accepted, declined or revoked it. */
  decidedBy?: string;
}

export type AuditAction =
  | 'organization.created'
  | 'organization.updated'
  | 'organization.verified'
  | 'organization.unverified'
  | 'organization.demo_updated'
  | 'member.joined'
  | 'member.role_changed'
  | 'member.disabled'
  | 'member.enabled'
  | 'member.removed'
  | 'member.left'
  | 'member.sessions_revoked'
  | 'invitation.created'
  | 'invitation.revoked'
  | 'invitation.declined'
  | 'resident.created'
  | 'resident.updated'
  | 'resident.owner_changed'
  | 'resident.family_access_granted'
  | 'resident.family_access_revoked'
  | 'resident.contact_request_decided'
  | 'case.updated'
  | 'case.follow_up';

export type AuditTargetType = 'organization' | 'member' | 'invitation' | 'resident' | 'case';

/** Append-only. Read by the organization's admins; never shown to family. */
export interface AuditEntry {
  /** From `auditId`: sorts by time, and stays unique when two things happen in the same millisecond. */
  id: string;
  orgId: string;
  at: string;
  actor: StaffRef;
  action: AuditAction;
  target?: { type: AuditTargetType; id: string; label?: string };
  detail?: Record<string, string | number | boolean | null>;
}

export function createAuditEntryId(at: string, unique: string): string {
  return `${at}_${unique}`;
}

/** Members in the order they joined, so lists are stable across store adapters. */
export function sortMembersByJoinDate(a: Membership, b: Membership): number {
  return a.joinedAt.localeCompare(b.joinedAt) || a.uid.localeCompare(b.uid);
}

/** One document per staff member per organisation. */
export function buildMembershipKey(orgId: string, uid: string): string {
  return `${orgId}_${uid}`;
}
