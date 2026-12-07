import { hasOrgRoleAtLeast, type OrgRole } from './orgs';
import type { Resident, ResidentOwner } from './types';

export type Ownership = 'mine' | 'theirs' | 'unassigned';

/** Only the responsible care staff member can change a senior's family access; the API enforces it. */
export function resolveSeniorOwnership(r: Pick<Resident, 'owner'>, uid: string | undefined): Ownership {
  if (!r.owner) return 'unassigned';
  return uid !== undefined && r.owner.uid === uid ? 'mine' : 'theirs';
}

/** Admins can also change anyone's details and contacts; next-of-kin access stays with the responsible member. */
export function canEditSeniorDetails(r: Pick<Resident, 'owner'>, uid: string | undefined, role: OrgRole | undefined | null): boolean {
  return resolveSeniorOwnership(r, uid) === 'mine' || hasOrgRoleAtLeast(role, 'admin');
}

export function formatCoordinatorName(owner: ResidentOwner): string {
  return owner.name ?? owner.email ?? 'Another member of staff';
}

/** The limit the API holds to; shown so nobody finds it by being refused. */
export const FAMILY_ACCESS_MAX = 5;
