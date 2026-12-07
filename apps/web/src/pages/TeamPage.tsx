import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useLocation } from 'react-router';
import { useAccount } from '../account';
import { ApiError, requestJson } from '../api';
import { useAuth } from '../auth';
import { LoadError, Loading } from '../components/States';
import { TeamNav } from '../components/TeamNav';
import { formatSgDateTime } from '../format';
import { createAndEmailStaffInvite, formatInviteEmailError } from '../invitations';
import { describeOrgRole, formatOrgRole, hasOrgRoleAtLeast, type Member, type OrgInvitation, type OrgRole } from '../orgs';
import { usePageTitle } from '../title';

/** Who works in this Active Ageing Centre / organization, and for admins: inviting, changing roles, turning access off. */
export function TeamPage() {
  usePageTitle('Team');
  const { token, user } = useAuth();
  const { current } = useAccount();
  const location = useLocation();
  const created = Boolean((location.state as { created?: boolean } | null)?.created);
  const isAdmin = hasOrgRoleAtLeast(current?.role, 'admin');
  const [members, setMembers] = useState<Member[] | null>(null);
  const [invitations, setInvitations] = useState<OrgInvitation[]>([]);
  const [loadError, setLoadError] = useState('');

  const load = useCallback(async () => {
    try {
      const tok = await token();
      const [m, i] = await Promise.all([
        requestJson<{ members: Member[] }>('/api/organization/members', tok),
        isAdmin ? requestJson<{ invitations: OrgInvitation[] }>('/api/organization/invitations', tok) : Promise.resolve({ invitations: [] }),
      ]);
      setMembers(m.members);
      setInvitations(i.invitations);
      setLoadError('');
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load the team');
    }
  }, [token, isAdmin]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="stack page">
      <header className="page-header">
        <div>
          <h1>{current?.orgName ?? 'Team'}</h1>
          <p className="meta">
            You are {current ? `${formatOrgRole(current.role).toLowerCase()} here` : 'a member'}. {current ? describeOrgRole(current.role) : ''}
          </p>
        </div>
      </header>
      <TeamNav />
      {created && (
        <p className="notice-success card" role="status">
          Your Active Ageing Centre is ready. Invite your colleagues below, then add your first senior.
        </p>
      )}
      {loadError && <LoadError message={loadError} onRetry={() => void load()} />}
      {!members && !loadError && <Loading label="Loading the team…" />}
      {members && (
        <>
          {isAdmin && <InviteForm onInvited={load} />}
          {isAdmin && invitations.length > 0 && <PendingInvitations invitations={invitations} onChanged={load} />}
          <MemberList members={members} myUid={user?.uid ?? ''} myRole={current?.role ?? 'member'} onChanged={load} />
        </>
      )}
    </div>
  );
}

function InviteForm({ onInvited }: { onInvited: () => Promise<void> }) {
  const { token, sendInvitationEmail } = useAuth();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const { invitation, emailError } = await createAndEmailStaffInvite({ email: email.trim(), role }, await token(), sendInvitationEmail);
      if (emailError) {
        setError(`The invitation for ${invitation.email} was saved, but its first email attempt failed. ${emailError}`);
      } else {
        setStatus(`Sign-in email sent to ${invitation.email}. They can open the link, confirm their email address, and choose Join to accept your invitation.`);
      }
      setEmail('');
      await onInvited();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not invite them');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="card stack" onSubmit={(e) => void submit(e)} aria-labelledby="invite-heading">
      <h2 id="invite-heading">Invite a colleague</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="notice-success" role="status">{status}</p>}
      <div className="field-grid">
        <label>
          Their work email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required maxLength={254} spellCheck={false} autoComplete="off" />
        </label>
        <label>
          Role
          <select value={role} onChange={(e) => setRole(e.target.value as 'member' | 'admin')}>
            <option value="member">Member: {describeOrgRole('member')}</option>
            <option value="admin">Admin: {describeOrgRole('admin')}</option>
          </select>
        </label>
      </div>
      <p className="meta">
        We will email them a sign-in link. They can create an account or sign in, then review and accept the invitation. Only an account that has confirmed this address can join. Invitations are open for 14 days.
      </p>
      <div className="form-actions">
        <button type="submit" disabled={busy || !email.trim()}>{busy ? 'Inviting…' : 'Invite'}</button>
      </div>
    </form>
  );
}

function PendingInvitations({ invitations, onChanged }: { invitations: OrgInvitation[]; onChanged: () => Promise<void> }) {
  const { token, sendInvitationEmail } = useAuth();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const send = async (invitation: OrgInvitation) => {
    if (invitation.expired) return;
    setBusy(`${invitation.id}/email`);
    setError('');
    setStatus('');
    try {
      await sendInvitationEmail(invitation.email);
      setStatus(`Sign-in email sent to ${invitation.email}. If it does not arrive in a few minutes, ask them to check their spam or junk folder.`);
    } catch (err) {
      setError(`Email to ${invitation.email} was not sent. ${formatInviteEmailError(err)}`);
    } finally {
      setBusy('');
    }
  };

  const withdraw = async (id: string) => {
    setBusy(`${id}/withdraw`);
    setError('');
    setStatus('');
    try {
      await requestJson(`/api/organization/invitations/${encodeURIComponent(id)}`, await token(), { method: 'DELETE' });
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not withdraw it');
    } finally {
      setBusy('');
    }
  };

  return (
    <section className="card stack" aria-labelledby="pending-heading">
      <h2 id="pending-heading">Waiting to join</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="notice-success" role="status">{status}</p>}
      <p className="meta">
        Send a new sign-in email if the first one was not received or its link expired. This keeps the existing invitation and role.
      </p>
      <ul className="access-list">
        {invitations.map((i) => (
          <li key={i.id}>
            <div className="access-row">
              <div>
                <p className="access-email">{i.email} <span className={`badge role-${i.role}`}>{formatOrgRole(i.role)}</span> {i.expired && <span className="badge status-off">Expired</span>}</p>
                <p className="meta">
                  {i.invitedBy ? `Invited by ${i.invitedBy} ` : 'Invited '}{formatSgDateTime(i.createdAt)} SGT.{' '}
                  {i.expired
                    ? 'Withdraw it and invite them again.'
                    : `Open until ${formatSgDateTime(i.expiresAt)} SGT.`}
                </p>
              </div>
              <div className="member-controls">
                <button type="button" className="ghost" disabled={Boolean(busy) || i.expired} onClick={() => void send(i)}>
                  {busy === `${i.id}/email` ? 'Sending…' : 'Send sign-in email'}
                </button>
                <button type="button" className="ghost" disabled={Boolean(busy)} onClick={() => void withdraw(i.id)}>
                  {busy === `${i.id}/withdraw` ? 'Withdrawing…' : 'Withdraw'}
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function MemberList({ members, myUid, myRole, onChanged }: { members: Member[]; myUid: string; myRole: OrgRole; onChanged: () => Promise<void> }) {
  const active = members.filter((m) => m.status === 'active').length;
  return (
    <section className="card stack" aria-labelledby="members-heading">
      <h2 id="members-heading">Members ({active})</h2>
      <ul className="access-list">
        {members.map((m) => <MemberRow key={m.uid} member={m} self={m.uid === myUid} myRole={myRole} onChanged={onChanged} />)}
      </ul>
    </section>
  );
}

function MemberRow({ member, self, myRole, onChanged }: { member: Member; self: boolean; myRole: OrgRole; onChanged: () => Promise<void> }) {
  const { token } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [confirmOwner, setConfirmOwner] = useState(false);
  const canManage = !self && hasOrgRoleAtLeast(myRole, 'admin') && (member.role !== 'owner' || myRole === 'owner');
  const who = member.name ?? member.email;

  const run = async (path: string, init: RequestInit) => {
    setBusy(true);
    setError('');
    try {
      await requestJson(path, await token(), init);
      setConfirmRemove(false);
      setConfirmOwner(false);
      await onChanged();
    } catch (err) {
      setError(err instanceof ApiError || err instanceof Error ? err.message : 'Could not save that');
    } finally {
      setBusy(false);
    }
  };
  const url = `/api/organization/members/${encodeURIComponent(member.uid)}`;
  const patch = (body: object) => run(url, { method: 'PATCH', body: JSON.stringify(body) });

  return (
    <li>
      <div className="access-row">
        <div>
          <p>
            <span className="member-name">{who}</span>
            {self && <span className="meta"> (you)</span>}{' '}
            <span className={`badge role-${member.role}`}>{formatOrgRole(member.role)}</span>{' '}
            {member.status === 'disabled' && <span className="badge status-off">Access off</span>}
          </p>
          <p className="meta">{member.name ? `${member.email} · ` : ''}Joined {formatSgDateTime(member.joinedAt)} SGT</p>
        </div>
        {canManage && (
          <div className="member-controls">
            <label className="sr-only" htmlFor={`role-${member.uid}`}>Role for {who}</label>
            <select
              id={`role-${member.uid}`}
              value={confirmOwner ? 'owner' : member.role}
              disabled={busy}
              onChange={(e) => {
                if (e.target.value === 'owner') setConfirmOwner(true);
                else {
                  setConfirmOwner(false);
                  void patch({ role: e.target.value });
                }
              }}
            >
              <option value="member">{formatOrgRole('member')}</option>
              <option value="admin">{formatOrgRole('admin')}</option>
              {myRole === 'owner' && <option value="owner">{formatOrgRole('owner')}</option>}
            </select>
            <button type="button" className="ghost" disabled={busy} onClick={() => void patch({ status: member.status === 'active' ? 'disabled' : 'active' })}>
              {member.status === 'active' ? 'Turn off access' : 'Turn access back on'}
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirmRemove(true)}>Remove</button>
          </div>
        )}
      </div>
      {confirmOwner && (
        <div className="stack confirm notice">
          <p>
            Make {who} an owner? Owners can do everything, including managing other owners and billing. They cannot step down themselves; another owner has to change their role.
          </p>
          <div className="row">
            <button type="button" disabled={busy} onClick={() => void patch({ role: 'owner' })}>{busy ? 'Saving…' : `Make ${who} an owner`}</button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirmOwner(false)}>Cancel</button>
          </div>
        </div>
      )}
      {confirmRemove && (
        <div className="stack confirm notice">
          <p>
            Remove {who} from the organization? Seniors they are responsible for become unassigned. To keep things as they are for someone who will be back, turn off their access instead.
          </p>
          <div className="row">
            <button type="button" disabled={busy} onClick={() => void run(url, { method: 'DELETE' })}>{busy ? 'Removing…' : `Remove ${who}`}</button>
            <button type="button" className="ghost" disabled={busy} onClick={() => setConfirmRemove(false)}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </li>
  );
}
