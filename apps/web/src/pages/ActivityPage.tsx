import { useCallback, useEffect, useState } from 'react';
import { useAccount } from '../account';
import { requestJson } from '../api';
import { useAuth } from '../auth';
import { LoadError, Loading } from '../components/States';
import { TeamNav } from '../components/TeamNav';
import { formatSgDateTime } from '../format';
import { formatAuditActor, formatAuditEntry, hasOrgRoleAtLeast, type AuditEntry } from '../orgs';
import { usePageTitle } from '../title';

type Page = { entries: AuditEntry[]; next: string | null };

/** Who did what in this Active Ageing Centre / organization, newest first. For admins. */
export function ActivityPage() {
  usePageTitle('Activity');
  const { token } = useAuth();
  const { current } = useAccount();
  const allowed = hasOrgRoleAtLeast(current?.role, 'admin');
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(
    async (before?: string) => {
      setBusy(true);
      try {
        const page = await requestJson<Page>(`/api/organization/audit?limit=50${before ? `&before=${encodeURIComponent(before)}` : ''}`, await token());
        setEntries((prev) => (before && prev ? [...prev, ...page.entries] : page.entries));
        setNext(page.next);
        setError('');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not load the activity');
      } finally {
        setBusy(false);
      }
    },
    [token],
  );

  useEffect(() => {
    if (allowed) void load();
  }, [allowed, load]);

  return (
    <div className="stack page">
      <header className="page-header">
        <div>
          <h1>Activity</h1>
          <p className="meta">
            Changes to members, settings, seniors and cases in {current?.orgName ?? 'this organization'}.
          </p>
        </div>
      </header>
      <TeamNav />
      {!allowed && <p className="card">Only admins can see the activity log.</p>}
      {allowed && error && <LoadError message={error} onRetry={() => void load()} />}
      {allowed && !entries && !error && <Loading label="Loading activity…" />}
      {entries && (
        <section className="card stack" aria-label="Activity">
          {entries.length === 0 ? (
            <p className="meta">Nothing yet.</p>
          ) : (
            <ol className="activity-list">
              {entries.map((e) => (
                <li key={e.id}>
                  <span>{formatAuditEntry(e)}</span>
                  <span className="meta">{formatAuditActor(e.actor)} · {formatSgDateTime(e.at)} SGT</span>
                </li>
              ))}
            </ol>
          )}
          {next && (
            <p>
              <button type="button" className="ghost" disabled={busy} onClick={() => void load(next)}>
                {busy ? 'Loading…' : 'Show older'}
              </button>
            </p>
          )}
        </section>
      )}
    </div>
  );
}
