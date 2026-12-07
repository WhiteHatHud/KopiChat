import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, ORG_HEADER, ORG_UNAVAILABLE_EVENT, requestJson, SESSION_REVOKED_EVENT, setSelectedOrgId } from '../src/api';
import {
  filterActiveMemberships,
  formatAuditActor,
  formatAuditEntry,
  hasOrgRoleAtLeast,
  listTimeZoneChoices,
  selectPreferredOrg,
  type MembershipSummary,
} from '../src/orgs';

const m = (orgId: string, over: Partial<MembershipSummary> = {}): MembershipSummary => ({
  orgId,
  orgName: `AAC ${orgId}`,
  timeZone: 'Asia/Singapore',
  role: 'member',
  status: 'active',
  orgStatus: 'active',
  verified: true,
  demo: false,
  ...over,
});

describe('which organization staff pages act for', () => {
  it('keeps the one last chosen on this device while it is still usable', () => {
    const all = [m('a'), m('b')];
    expect(selectPreferredOrg(all, 'b')?.orgId).toBe('b');
    expect(selectPreferredOrg(all, null)?.orgId).toBe('a');
    expect(selectPreferredOrg(all, 'gone')?.orgId).toBe('a');
  });

  it('takes the first preference still usable: one just joined, then this tab’s, then the device’s', () => {
    const all = [m('a'), m('b'), m('c')];
    expect(selectPreferredOrg(all, 'c', 'b', 'a')?.orgId).toBe('c');
    expect(selectPreferredOrg(all, undefined, 'b', 'a')?.orgId).toBe('b');
    expect(selectPreferredOrg(all, undefined, 'gone', 'c')?.orgId).toBe('c');
  });

  it('never picks one whose access is off or which is suspended', () => {
    const all = [m('a', { status: 'disabled' }), m('b', { orgStatus: 'suspended' }), m('c')];
    expect(filterActiveMemberships(all).map((x) => x.orgId)).toEqual(['c']);
    expect(selectPreferredOrg(all, 'a')?.orgId).toBe('c');
    expect(selectPreferredOrg([m('a', { status: 'disabled' })], 'a')).toBeNull();
    expect(selectPreferredOrg([], null)).toBeNull();
  });

  it('ranks roles the way the API does', () => {
    expect(hasOrgRoleAtLeast('owner', 'admin')).toBe(true);
    expect(hasOrgRoleAtLeast('admin', 'admin')).toBe(true);
    expect(hasOrgRoleAtLeast('member', 'admin')).toBe(false);
    expect(hasOrgRoleAtLeast(undefined, 'member')).toBe(false);
  });

  it('offers Singapore first and the current zone even when the browser does not list it', () => {
    const zones = listTimeZoneChoices('Etc/Custom');
    expect(zones[0]).toBe('Asia/Singapore');
    expect(zones).toContain('Etc/Custom');
    expect(new Set(zones).size).toBe(zones.length);
  });
});

describe('the activity log, in words', () => {
  const entry = (action: string, detail: Record<string, string | number> = {}, label = 'Priya') => ({
    id: 'x',
    at: '2026-10-01T03:00:00.000Z',
    actor: { uid: 'u' },
    action,
    target: { type: 'member', id: 'u2', label },
    detail,
  });

  it('describes each kind of change', () => {
    expect(formatAuditEntry(entry('member.role_changed', { from: 'member', to: 'admin' }))).toBe('Changed Priya from Member to Admin');
    expect(formatAuditEntry(entry('member.removed', { residentsUnassigned: 2 }))).toBe('Removed Priya; 2 senior(s) now unassigned');
    expect(formatAuditEntry(entry('member.removed', { residentsUnassigned: 0 }))).toBe('Removed Priya');
    expect(formatAuditEntry(entry('invitation.created', { role: 'admin' }, 'farid@example.org'))).toBe('Invited farid@example.org as admin');
    expect(formatAuditEntry(entry('organization.updated', { fields: 'name,timeZone' }))).toBe('Changed organization settings (name, timeZone)');
    expect(formatAuditEntry(entry('resident.owner_changed', { to: 'u2', toName: 'Priya', from: 'u1', fromName: 'Farid' }, 'Mei Ling'))).toBe(
      'Made Priya responsible for Mei Ling instead of Farid',
    );
    expect(formatAuditEntry(entry('resident.owner_changed', { from: 'u1', fromName: 'Farid' }, 'Mei Ling'))).toBe('Handed Mei Ling over from Farid');
    expect(formatAuditEntry(entry('resident.family_access_granted', { email: 'bob@example.org' }, 'Mei Ling'))).toBe(
      'Gave bob@example.org access to Mei Ling',
    );
  });

  it('shows an action it does not know by its code rather than hiding it', () => {
    expect(formatAuditEntry(entry('something.new'))).toBe('something.new');
  });

  it('says when next-of-kin released a message, and names people by address as well as name', () => {
    expect(formatAuditEntry(entry('resident.contact_request_decided', { decision: 'approve', by: 'family' }, 'Mei Ling'))).toBe(
      'Approved a message Mei Ling asked for, as next-of-kin',
    );
    expect(formatAuditActor({ uid: 'u', name: 'Priya Nair', email: 'priya@example.org' })).toBe('Priya Nair (priya@example.org)');
    expect(formatAuditActor({ uid: 'u', email: 'priya@example.org' })).toBe('priya@example.org');
    expect(formatAuditActor({ uid: 'u' })).toBe('Someone');
  });

  it('says what verification changed, and that KopiChat did it rather than a member', () => {
    expect(formatAuditEntry(entry('organization.verified'))).toBe('Verified the organization: calls, alerts and next-of-kin dashboards are on');
    expect(formatAuditEntry(entry('organization.unverified'))).toBe('Withdrew the verification: calls, alerts and next-of-kin dashboards are off');
    expect(formatAuditActor({ uid: 'operator', email: 'ops@kopichat.example' })).toBe('KopiChat support (ops@kopichat.example)');
    expect(formatAuditActor({ uid: 'migration' })).toBe('KopiChat (account migration)');
  });
});

describe('the API client', () => {
  afterEach(() => {
    setSelectedOrgId(null);
    vi.unstubAllGlobals();
  });

  const stubFetch = (status = 200, body: unknown = {}) => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };
  const headersOf = (fetch: ReturnType<typeof stubFetch>) => new Headers(fetch.mock.calls[0]![1].headers);

  it('sends the organization on staff requests and never on next-of-kin ones', async () => {
    const fetch = stubFetch();
    setSelectedOrgId('org-1');
    await requestJson('/api/residents', 't');
    expect(headersOf(fetch).get(ORG_HEADER)).toBe('org-1');
    expect(ORG_HEADER).toBe('x-kopichat-org');
    fetch.mockClear();
    await requestJson('/api/family/residents', 't');
    expect(headersOf(fetch).has(ORG_HEADER)).toBe(false);
  });

  it('lets a caller name another organization, as leaving one does', async () => {
    const fetch = stubFetch();
    setSelectedOrgId('org-1');
    await requestJson('/api/organization/members/u', 't', { method: 'DELETE', headers: { [ORG_HEADER]: 'org-2' } });
    expect(headersOf(fetch).get(ORG_HEADER)).toBe('org-2');
  });

  it('tells the app when this device was signed out everywhere, and keeps the reason', async () => {
    stubFetch(401, { error: 'You were signed out', reason: 'session_revoked' });
    const heard = vi.fn();
    const target = new EventTarget();
    vi.stubGlobal('window', Object.assign(target, { dispatchEvent: target.dispatchEvent.bind(target) }));
    target.addEventListener(SESSION_REVOKED_EVENT, heard);
    const err = await requestJson('/api/residents', 't').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).reason).toBe('session_revoked');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('tells the app when the organization it acts for can no longer be used, but not for one named explicitly', async () => {
    const heard = vi.fn();
    const target = new EventTarget();
    vi.stubGlobal('window', Object.assign(target, { dispatchEvent: target.dispatchEvent.bind(target) }));
    target.addEventListener(ORG_UNAVAILABLE_EVENT, heard);
    setSelectedOrgId('org-1');
    for (const reason of ['not_a_member', 'membership_disabled', 'organization_suspended']) {
      stubFetch(403, { reason });
      await requestJson('/api/residents', 't').catch(() => undefined);
    }
    expect(heard).toHaveBeenCalledTimes(3);
    stubFetch(403, { reason: 'forbidden_role' });
    await requestJson('/api/organization/audit', 't').catch(() => undefined);
    stubFetch(403, { reason: 'not_a_member' });
    await requestJson('/api/organization/members/u', 't', { method: 'DELETE', headers: { [ORG_HEADER]: 'org-2' } }).catch(() => undefined);
    expect(heard).toHaveBeenCalledTimes(3);
  });
});
