import { DEFAULT_TIME_ZONE } from './i18n';

export type OrgRole = 'owner' | 'admin' | 'member';

export interface MembershipSummary {
  orgId: string;
  orgName: string;
  timeZone: string;
  role: OrgRole;
  status: 'active' | 'disabled';
  orgStatus: 'active' | 'suspended';
  /** Until KopiChat verifies the organization, it rings, alerts and shows nobody (see `UnverifiedNotice`). */
  verified: boolean;
  /** Reaches only its registered test phones, and the API masks every number. */
  demo: boolean;
}

export interface PendingInvitation {
  id: string;
  orgName: string;
  orgVerified: boolean;
  role: Exclude<OrgRole, 'owner'>;
  invitedBy: string | null;
  expiresAt: string;
}

/** `GET /api/me`. */
export interface Me {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  /** Where alerts reach them when they are in charge of a senior; null until they add it. */
  phone: string | null;
  sms: string | null;
  /** The account belongs to a demo organization, so `phone` and `sms` arrive masked and cannot be edited in place. */
  phonesMasked: boolean;
  memberships: MembershipSummary[];
  invitations: PendingInvitation[];
}

export interface Member {
  uid: string;
  email: string;
  name: string | null;
  role: OrgRole;
  status: 'active' | 'disabled';
  joinedAt: string;
  /** Has a phone number on their account, so alerts can reach them as staff in charge. */
  canBeInCharge: boolean;
}

export function formatMemberOption(m: Member): string {
  return m.name ? `${m.name} (${m.email})` : m.email;
}

export interface OrgInvitation {
  id: string;
  email: string;
  role: Exclude<OrgRole, 'owner'>;
  invitedBy: string | null;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

/** `GET /api/organization`. Billing and usage are only there for admins. */
export interface OrganizationView {
  id: string;
  name: string;
  timeZone: string;
  role: OrgRole;
  verified: boolean;
  demo: boolean;
  callMediaRetentionDays?: number | null;
  createdAt?: string;
  billing?: { plan: 'trial' | 'internal'; email: string; limits: { residents: number; members: number } };
  usage?: { residents: number; members: number };
}

export interface AuditEntry {
  id: string;
  at: string;
  actor: { uid: string; email?: string; name?: string };
  action: string;
  target?: { type: string; id: string; label?: string };
  detail?: Record<string, string | number | boolean | null>;
}

const RANK: Record<OrgRole, number> = { member: 0, admin: 1, owner: 2 };

/** Mirrors the API's rule; the API enforces it, this only decides what to offer. */
export function hasOrgRoleAtLeast(role: OrgRole | undefined | null, min: OrgRole): boolean {
  return role ? RANK[role] >= RANK[min] : false;
}

const ROLE_LABEL: Record<OrgRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
};

export function formatOrgRole(role: OrgRole): string {
  return ROLE_LABEL[role];
}

const ROLE_MEANING: Record<OrgRole, string> = {
  owner: 'Everything an admin can do, plus managing owners and billing.',
  admin: 'Invites and manages AAC care staff, reassigns seniors and edits their details, sees the activity log.',
  member: 'Works with seniors and the triage queue.',
};

export function describeOrgRole(role: OrgRole): string {
  return ROLE_MEANING[role];
}

function roleFrom(value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(ROLE_LABEL, value) ? formatOrgRole(value as OrgRole) : undefined;
}

/** Memberships the account can act for right now. */
export function filterActiveMemberships(all: MembershipSummary[]): MembershipSummary[] {
  return all.filter((m) => m.status === 'active' && m.orgStatus === 'active');
}

/** The first preference that is still usable, else the first usable organization. */
export function selectPreferredOrg(all: MembershipSummary[], ...preferred: (string | null | undefined)[]): MembershipSummary | null {
  const usable = filterActiveMemberships(all);
  for (const p of preferred) {
    const hit = p ? usable.find((m) => m.orgId === p) : undefined;
    if (hit) return hit;
  }
  return usable[0] ?? null;
}

export const buildOrgStorageKey = (uid: string) => `kopichat.org.${uid}`;

/** Every zone the browser knows, with Singapore time first. */
export function listTimeZoneChoices(current?: string): string[] {
  const known = (Intl as { supportedValuesOf?: (key: 'timeZone') => string[] }).supportedValuesOf?.('timeZone') ?? [];
  const first = [DEFAULT_TIME_ZONE, Intl.DateTimeFormat().resolvedOptions().timeZone, current].filter((z): z is string => Boolean(z));
  return [...new Set([...first, ...known])];
}

const PLAN_LABEL: Record<'trial' | 'internal', string> = {
  trial: 'Trial',
  internal: 'KopiChat internal',
};

export function formatPlanName(plan: 'trial' | 'internal'): string {
  return PLAN_LABEL[plan];
}

const FOLLOW_UP_STEP: Record<string, string> = { drafted: 'Drafted', redrafted: 'Drafted again', approved: 'Approved', discarded: 'Discarded' };

/** What happened, in a sentence an AAC admin can scan. */
export function formatAuditEntry(e: AuditEntry): string {
  const who = e.target?.label ?? e.target?.id ?? '';
  const d = e.detail ?? {};
  switch (e.action) {
    case 'organization.created':
      return `Created the organization ${who}`;
    case 'organization.updated':
      return `Changed organization settings (${String(d.fields ?? '').split(',').join(', ')})`;
    case 'organization.verified':
      return 'Verified the organization: calls, alerts and next-of-kin dashboards are on';
    case 'organization.unverified':
      return 'Withdrew the verification: calls, alerts and next-of-kin dashboards are off';
    case 'organization.demo_updated':
      return d.demo
        ? `Made this a demo organization: KopiChat reaches only its test phones (${d.labels ?? `${d.destinations} registered`})`
        : 'Ended demo mode: KopiChat reaches the numbers on seniors’ records again';
    case 'member.joined':
      return `Joined as ${roleFrom(d.role)?.toLowerCase() ?? 'member'}`;
    case 'member.role_changed':
      return `Changed ${who} from ${roleFrom(d.from) ?? d.from} to ${roleFrom(d.to) ?? d.to}`;
    case 'member.disabled':
      return `Turned off access for ${who}`;
    case 'member.enabled':
      return `Turned access back on for ${who}`;
    case 'member.removed':
      return `Removed ${who}${d.residentsUnassigned ? `; ${d.residentsUnassigned} senior(s) now unassigned` : ''}`;
    case 'member.left':
      return `Left the organization${d.residentsUnassigned ? `; ${d.residentsUnassigned} senior(s) now unassigned` : ''}`;
    case 'member.sessions_revoked':
      return 'Signed out on every device';
    case 'invitation.created':
      return `Invited ${who} as ${roleFrom(d.role)?.toLowerCase() ?? 'member'}`;
    case 'invitation.revoked':
      return `Withdrew the invitation for ${who}`;
    case 'invitation.declined':
      return `Declined the invitation for ${who}`;
    case 'resident.created':
      return `Registered ${who}`;
    case 'resident.updated':
      if (d.withdrawal === 'both') return `Withdrew call consent and next-of-kin sharing for ${who}`;
      if (d.withdrawal === 'calls') return `Withdrew call consent for ${who}`;
      if (d.withdrawal === 'family') return `Withdrew next-of-kin sharing for ${who}`;
      return `Changed details of ${who}`;
    case 'resident.owner_changed':
      if (!d.to) return `Handed ${who} over${d.fromName ? ` from ${d.fromName}` : ''}`;
      return `Made ${d.toName ?? 'someone'} responsible for ${who}${d.fromName ? ` instead of ${d.fromName}` : ''}`;
    case 'resident.family_access_granted':
      return `Gave ${d.email ?? 'a next-of-kin account'} access to ${who}`;
    case 'resident.family_access_revoked':
      return `Removed ${d.email ?? 'a next-of-kin account'}’s access to ${who}`;
    case 'resident.contact_request_decided':
      return `${d.decision === 'approve' ? 'Approved' : 'Rejected'} a message ${who} asked for${d.by === 'family' ? ', as next-of-kin' : ''}`;
    case 'case.updated':
      return `Updated a case (${String(d.fields ?? '').split(',').join(', ')})`;
    case 'case.follow_up':
      return `${FOLLOW_UP_STEP[String(d.step)] ?? 'Changed'} a follow-up question on a case`;
    default:
      return e.action;
  }
}

/** Names are chosen freely, so the address is shown too: anyone could call themselves the owner. */
export function formatAuditActor(actor: AuditEntry['actor']): string {
  if (actor.name && actor.email) return `${actor.name} (${actor.email})`;
  if (actor.uid === 'operator') return `KopiChat support${actor.email ? ` (${actor.email})` : ''}`;
  if (actor.uid === 'migration' && !actor.email) return 'KopiChat (account migration)';
  return actor.name ?? actor.email ?? 'Someone';
}
