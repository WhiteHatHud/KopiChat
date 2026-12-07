import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { useAccount } from '../account';
import { ApiError, requestJson } from '../api';
import { useAuth } from '../auth';
import { ResidentAvatar } from '../components/ResidentAvatar';
import { ResidentConsentCard } from '../components/ResidentConsentCard';
import { DailyCallSchedule } from '../components/DailyCallSchedule';
import { LoadError, Loading } from '../components/States';
import { formatSgDateTime, formatSgPhone } from '../format';
import { getDateLocale } from '../i18n';
import { formatMemberOption, hasOrgRoleAtLeast, type Member } from '../orgs';
import { canEditSeniorDetails, FAMILY_ACCESS_MAX, formatCoordinatorName, resolveSeniorOwnership } from '../ownership';
import { usePageTitle } from '../title';
import type { FamilyAccess, Resident } from '../types';

type AccessResult = { outcome: string; familyAccess: FamilyAccess[] };

const date = (iso: string) => new Date(iso).toLocaleDateString(getDateLocale(), { day: 'numeric', month: 'short', year: 'numeric' });

const FIELD_REASONS = new Set(['family_contact', 'access_full']);

export function ResidentDetailPage() {
  const { id = '' } = useParams();
  const { token, user } = useAuth();
  const { current } = useAccount();
  const location = useLocation();
  const saved = Boolean((location.state as { saved?: boolean } | null)?.saved);
  const [resident, setResident] = useState<Resident | null>(null);
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  usePageTitle(resident ? resident.name : 'Senior');

  useEffect(() => {
    setLoadError('');
    void token()
      .then((tok) => requestJson<Resident>(`/api/residents/${encodeURIComponent(id)}`, tok))
      .then(setResident)
      .catch((err: unknown) => setLoadError(err instanceof ApiError && err.status === 404
        ? 'This senior is not registered, or the link is out of date.'
        : err instanceof Error ? err.message : 'Could not load this senior'));
  }, [id, token, attempt]);

  useEffect(() => {
    if (resident?.id === id && location.hash === '#daily-call-schedule') {
      document.getElementById('daily-call-schedule')?.scrollIntoView({ block: 'start' });
    }
  }, [resident?.id, id, location.hash]);

  const back = (
    <p className="back-link">
      <Link to="/staff/residents"><span aria-hidden="true">← </span>Back to seniors</Link>
    </p>
  );
  if (loadError) return <div className="stack page">{back}<LoadError message={loadError} onRetry={() => setAttempt((n) => n + 1)} /></div>;
  if (!resident) return <div className="stack page">{back}<Loading layout="detail" label="Loading senior…" /></div>;
  const canEdit = canEditSeniorDetails(resident, user?.uid, current?.role);

  return (
    <div className="stack page">
      {back}
      <header className="page-header">
        <div className="resident-heading">
          <ResidentAvatar id={resident.id} name={resident.name} portrait={resident.portrait} />
          <div>
            <h1>{resident.name}</h1>
            <p className="meta">{[resident.preferredName, formatSgPhone(resident.phone), `daily call ${resident.callTime}`].filter(Boolean).join(' · ')}</p>
          </div>
        </div>
      </header>
      {saved && <p className="notice-success" role="status">Saved. The new details apply from the next call and the next alert.</p>}
      <div className="resident-detail">
        <DetailsCard resident={resident} uid={user?.uid} />
        <DailyCallSchedule key={resident.id} resident={resident} canEdit={canEdit} token={token} onSaved={setResident} />
        <ResidentConsentCard key={`consent-${resident.id}`} resident={resident} canEdit={canEdit} onSaved={setResident} />
        <Responsibility resident={resident} uid={user?.uid} onSaved={setResident} />
        <FamilyAccessCard resident={resident} uid={user?.uid} onSaved={(familyAccess) => setResident((previous) => previous && ({ ...previous, familyAccess }))} />
      </div>
    </div>
  );
}

function DetailsCard({ resident, uid }: { resident: Resident; uid?: string }) {
  const { current } = useAccount();
  const ownership = resolveSeniorOwnership(resident, uid);
  const canEdit = canEditSeniorDetails(resident, uid, current?.role);
  const who = resident.name;
  const v = resident.vulnerability;
  const staff = resident.staff;
  const family = resident.family;
  const phone = (n: string | undefined) => n && formatSgPhone(n);
  return (
    <section className="card stack details-card" aria-labelledby="details-heading">
      <div className="row details-head">
        <h2 id="details-heading">Details and contacts</h2>
        {canEdit && <Link className="button ghost" to={`/staff/residents/${encodeURIComponent(resident.id)}/edit`}>Edit details</Link>}
      </div>
      <dl className="person-context">
        <div>
          <dt>Senior</dt>
          <dd>{[resident.name, resident.preferredName && `called “${resident.preferredName}”`, formatSgPhone(resident.phone), `daily call ${resident.callTime}`].filter(Boolean).join(' · ')}</dd>
        </div>
        {v && (
          <div>
            <dt>Circumstances</dt>
            <dd>
              {[v.livesAlone ? 'Lives alone' : 'Lives with others', v.hasCloseSupporter ? 'Has someone nearby' : 'Nobody nearby', v.needsCare ? 'Needs care' : 'No care needs recorded', ...v.chronicConditions].join(' · ')}
              {resident.householdNotes && <><br /><span className="meta">{resident.householdNotes}</span></>}
            </dd>
          </div>
        )}
        {staff && (
          <div>
            <dt>Staff in charge</dt>
            <dd>
              {[staff.name, phone(staff.phone) && `phone ${phone(staff.phone)}`, phone(staff.sms) && `texts ${phone(staff.sms)}`, staff.email].filter(Boolean).join(' · ')}
              {!resident.owner && <><br /><span className="meta">Alerts still go here until an AAC staff member is assigned to {who}.</span></>}
              {resident.owner && staff.uid !== resident.owner.uid && (
                <><br /><span className="meta">Typed in before staff were chosen from the team. It changes to {formatCoordinatorName(resident.owner)}’s numbers when they save them in their account.</span></>
              )}
            </dd>
          </div>
        )}
        <div>
          <dt>Next-of-kin contact</dt>
          <dd>{family ? [family.name, family.relationship, phone(family.sms), family.email].filter(Boolean).join(' · ') : 'None recorded'}</dd>
        </div>
      </dl>
      {!canEdit && ownership === 'theirs' && <p className="meta">Only {formatCoordinatorName(resident.owner!)} or an admin can change {who}’s details.</p>}
      {!canEdit && ownership === 'unassigned' && <p className="meta">Assign yourself to {who} to change their details.</p>}
      {canEdit && ownership !== 'mine' && (
        <p className="meta">
          {ownership === 'theirs' ? `${formatCoordinatorName(resident.owner!)} is responsible for ${who}.` : `No staff member is assigned to ${who} yet.`}
          {' '}As an admin you can still change their details and contacts.
        </p>
      )}
    </section>
  );
}

function Responsibility({ resident, uid, onSaved }: { resident: Resident; uid?: string; onSaved: (r: Resident) => void }) {
  const { token } = useAuth();
  const { current } = useAccount();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ownership = resolveSeniorOwnership(resident, uid);
  const who = resident.name;

  const change = async (method: 'POST' | 'DELETE') => {
    setBusy(true);
    setError('');
    try {
      onSaved(await requestJson<Resident>(`/api/residents/${encodeURIComponent(resident.id)}/owner`, await token(), { method }));
      setConfirming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save that');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card stack" aria-labelledby="responsible-heading">
      <h2 id="responsible-heading">Responsible AAC staff member</h2>
      {ownership === 'mine' && (
        <>
          <p>
            You have been responsible for {who} since {date(resident.owner!.since)}. Only you can change who in their family can see their calls; you and the admins can change their details.
          </p>
          {!confirming && <p><button className="ghost" type="button" onClick={() => { setError(''); setConfirming(true); }}>Hand over</button></p>}
          {confirming && (
            <div className="stack confirm notice">
              <p>Hand {who} over? They will be unassigned until another staff member is assigned to them. Next-of-kin access stays as it is.</p>
              <div className="row">
                <button type="button" disabled={busy} onClick={() => void change('DELETE')}>{busy ? 'Handing over…' : `Hand ${who} over`}</button>
                <button className="ghost" type="button" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
              </div>
            </div>
          )}
        </>
      )}
      {ownership === 'theirs' && (
        <p>
          <strong>{formatCoordinatorName(resident.owner!)}</strong> has been responsible for {who} since {date(resident.owner!.since)}.
          Ask them to make changes, or to hand {who} over to you.
        </p>
      )}
      {ownership === 'unassigned' && (
        <div className="stack notice notice-warning">
          <p role="status"><strong>No staff member is assigned to {who} yet.</strong> Assign yourself to manage their details and next-of-kin access.</p>
          <p><button type="button" disabled={busy} onClick={() => void change('POST')}>{busy ? 'Saving…' : 'Assign to me'}</button></p>
        </div>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {hasOrgRoleAtLeast(current?.role, 'admin') && <AssignOwner resident={resident} onSaved={onSaved} />}
    </section>
  );
}

function AssignOwner({ resident, onSaved }: { resident: Resident; onSaved: (r: Resident) => void }) {
  const { token } = useAuth();
  const [open, setOpen] = useState(false);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const who = resident.name;

  const start = async () => {
    setOpen(true);
    setError('');
    try {
      const res = await requestJson<{ members: Member[] }>('/api/organization/members', await token());
      const active = res.members.filter((m) => m.status === 'active' && m.uid !== resident.owner?.uid);
      setMembers(active);
      setChoice(active.find((m) => m.canBeInCharge)?.uid ?? '');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the team');
    }
  };

  const assign = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSaved(await requestJson<Resident>(`/api/residents/${encodeURIComponent(resident.id)}/owner`, await token(), { method: 'PUT', body: JSON.stringify({ uid: choice }) }));
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not assign them');
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return <p><button type="button" className="subtle" onClick={() => void start()}>Assign a staff member</button></p>;
  }
  return (
    <form className="stack confirm notice" onSubmit={(e) => void assign(e)}>
      {!members && !error && <p className="meta">Loading the team…</p>}
      {members && members.length === 0 && <p>No other active staff members are available to assign.</p>}
      {members && members.length > 0 && (
        <label>
          Staff member for {who}
          <select value={choice} onChange={(e) => setChoice(e.target.value)}>
            {members.map((m) => (
              <option key={m.uid} value={m.uid} disabled={!m.canBeInCharge}>{formatMemberOption(m)}{m.canBeInCharge ? '' : ' (no phone number yet)'}</option>
            ))}
          </select>
        </label>
      )}
      {members && members.length > 0 && <p className="meta">The assigned staff member will receive alerts about {who} using the contact details on their account.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row">
        {members && members.length > 0 && <button type="submit" disabled={busy || !choice}>{busy ? 'Saving…' : 'Assign staff member'}</button>}
        <button type="button" className="ghost" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </form>
  );
}

function FamilyAccessCard({ resident, uid, onSaved }: { resident: Resident; uid?: string; onSaved: (access: FamilyAccess[]) => void }) {
  const { token } = useAuth();
  const field = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const access = resident.familyAccess ?? [];
  const canChange = resolveSeniorOwnership(resident, uid) === 'mine';
  const full = access.length >= FAMILY_ACCESS_MAX;
  const who = resident.name;
  const signInLink = `${window.location.origin}/family/login`;
  const contact = resident.family;

  const add = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setStatus('');
    const address = email.trim().toLowerCase();
    if (!field.current?.checkValidity() || !address) {
      setFieldError('Enter the email address the next-of-kin signs in with, like name@example.com.');
      field.current?.focus();
      return;
    }
    setAdding(true);
    try {
      const result = await requestJson<AccessResult>(`/api/residents/${encodeURIComponent(resident.id)}/family-access`, await token(), {
        method: 'POST',
        body: JSON.stringify({ email: address }),
      });
      onSaved(result.familyAccess);
      setEmail('');
      setStatus(result.outcome === 'added'
        ? `${address} can now see ${who}’s calls. Ask them to sign in at ${signInLink} with this address.`
        : `${address} already has access.`);
    } catch (err) {
      const reason = err instanceof ApiError ? (err.body as { reason?: string } | null)?.reason : undefined;
      const message = err instanceof Error ? err.message : 'Could not give access';
      if (reason && FIELD_REASONS.has(reason)) {
        setFieldError(message);
        field.current?.focus();
      } else {
        setError(message);
      }
    } finally {
      setAdding(false);
    }
  };

  const remove = async (address: string) => {
    setRemoveBusy(true);
    setError('');
    setStatus('');
    try {
      const result = await requestJson<AccessResult>(
        `/api/residents/${encodeURIComponent(resident.id)}/family-access/${encodeURIComponent(address)}`,
        await token(),
        { method: 'DELETE' },
      );
      onSaved(result.familyAccess);
      setRemoving(null);
      setStatus(`${address} can no longer see ${who}’s calls.`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onSaved(access.filter((a) => a.email !== address));
        setRemoving(null);
        setStatus(`${address} no longer had access.`);
      } else {
        setError(err instanceof Error ? err.message : 'Could not remove access');
      }
    } finally {
      setRemoveBusy(false);
    }
  };

  const copy = () => {
    void navigator.clipboard?.writeText(signInLink).then(() => setCopied(true), () => setCopied(false));
  };

  return (
    <section className="card stack" aria-labelledby="family-access-heading">
      <div>
        <h2 id="family-access-heading">Next-of-kin access</h2>
        <p className="meta">
          Next-of-kin sign in with the email address you add here and see {who}’s plain-language daily summaries and alerts. They never see recordings or transcripts.
        </p>
      </div>

      <dl className="person-context">
        <div>
          <dt>Primary next-of-kin <span className="badge state-active">Gets alerts</span></dt>
          <dd>
            {contact
              ? [contact.name, contact.relationship, contact.email, contact.sms && formatSgPhone(contact.sms)].filter(Boolean).join(' · ')
              : 'None recorded. Nobody is alerted besides the AAC care team.'}
          </dd>
        </div>
      </dl>

      <div className="stack">
        <h3 className="control-label">Can also see {who}’s calls ({access.length} of {FAMILY_ACCESS_MAX})</h3>
        {access.length === 0 && <p className="meta">Nobody else yet.</p>}
        {access.length > 0 && (
          <ul className="access-list">
            {access.map((a) => (
              <li key={a.email}>
                <div className="access-row">
                  <div>
                    <p className="access-email">{a.email}</p>
                    <p className="meta">Added {formatSgDateTime(a.addedAt)} SGT</p>
                  </div>
                  {canChange && removing !== a.email && (
                    <button className="ghost" type="button" disabled={removeBusy} aria-label={`Remove access for ${a.email}`} onClick={() => { setError(''); setRemoving(a.email); }}>
                      Remove
                    </button>
                  )}
                </div>
                {removing === a.email && (
                  <div className="stack confirm notice">
                    <p>Remove {a.email}? They will no longer be able to see {who}’s calls.</p>
                    <div className="row">
                      <button type="button" disabled={removeBusy} onClick={() => void remove(a.email)}>{removeBusy ? 'Removing…' : 'Remove access'}</button>
                      <button className="ghost" type="button" disabled={removeBusy} onClick={() => setRemoving(null)}>Cancel</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {canChange && !full && (
        <form className="stack" noValidate onSubmit={(e) => void add(e)}>
          <label>
            Next-of-kin email
            <span className="hint">The address they sign in to KopiChat with. They have to confirm it is theirs before they see anything.</span>
            <input
              ref={field}
              type="email"
              name="email"
              inputMode="email"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-required="true"
              maxLength={254}
              placeholder="name@example.com"
              value={email}
              aria-invalid={fieldError ? true : undefined}
              aria-describedby={fieldError ? 'family-email-error' : undefined}
              onChange={(e) => { setEmail(e.target.value); setFieldError(''); setStatus(''); }}
            />
          </label>
          {fieldError && <p id="family-email-error" className="field-error">{fieldError}</p>}
          <div className="row form-actions">
            <button type="submit" disabled={adding}>{adding ? 'Giving access…' : 'Give access'}</button>
          </div>
        </form>
      )}
      {canChange && full && <p className="meta">{FAMILY_ACCESS_MAX} next-of-kin accounts can have access. Remove one to add someone else.</p>}
      {!canChange && (
        <p className="meta">
          {resident.owner
            ? `Only ${formatCoordinatorName(resident.owner)} can change who has access.`
            : `Assign yourself to ${who} to manage next-of-kin access.`}
        </p>
      )}

      <p className="notice-success" role="status">{status}</p>
      {error && <p className="error" role="alert">{error}</p>}

      <div className="row">
        <span className="meta">Next-of-kin sign-in page: <a href={signInLink}>{signInLink}</a></span>
        {'clipboard' in navigator && (
          <button className="subtle" type="button" onClick={copy}>{copied ? 'Link copied' : 'Copy link'}</button>
        )}
      </div>
    </section>
  );
}
