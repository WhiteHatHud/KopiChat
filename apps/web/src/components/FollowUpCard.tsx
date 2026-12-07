import { useId, useState } from 'react';
import { requestJson } from '../api';
import { useAuth } from '../auth';
import { formatSgDateTime } from '../format';
import {
  computeClipLeadStartMs,
  formatFollowUpError,
  hasPendingFollowUpApproval,
  MAX_FOLLOW_UP_TOPICS,
  toggleFollowUpTopic,
} from '../followUp';
import type { CaseDetail, FollowUpItem } from '../types';
import { expiredMediaLabel, isMediaExpired, RecordingPlayer } from './RecordingPlayer';
import '../styles/followup.css';

type Props = {
  caseId: string;
  residentId: string;
  followUps: FollowUpItem[];
  options: { id: string; label: string }[];
  state: NonNullable<CaseDetail['followUpState']>;
  /** Reloads the case, which is where the new state comes from. */
  onChanged: () => Promise<void>;
};

const DEFAULT_FOLLOW_UP_OPTIONS: { id: string; label: string }[] = [
  { id: 'sleep', label: 'Sleep' },
  { id: 'meals', label: 'Meals and drinks' },
  { id: 'today_condition', label: 'How they feel today' },
  { id: 'body_pain', label: 'Body aches and mobility' },
  { id: 'recent_events', label: 'Recent events' },
  { id: 'going_out', label: 'Going out' },
  { id: 'hearing_line', label: 'Hearing on the phone' },
];

const WHY_NOT: Partial<Record<Props['state'], string>> = {
  open: 'Settle or discard the question above to ask a new one.',
  closed: 'This case is closed, so no new question can be asked.',
  emergency: 'Not available for an emergency case. Contact the senior directly or call 995.',
  disabled: 'Drafting questions is not available on this server.',
};

/**
 * Staff only: choose what KopiChat should check on the senior's next scheduled call, read the
 * question Gemini drafted, approve that exact wording, and see the answer once it has been asked.
 * Nothing is asked until a staff member has approved it.
 */
export function FollowUpCard({ caseId, residentId, followUps, options, state, onChanged }: Props) {
  const { token } = useAuth();
  const legendId = useId();
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const topicOptions = options.length > 0 ? options : DEFAULT_FOLLOW_UP_OPTIONS;

  const base = `/api/cases/${encodeURIComponent(caseId)}/follow-ups`;
  const run = async (key: string, path: string, body?: unknown) => {
    setBusy(key);
    setError('');
    try {
      await requestJson(`${base}${path}`, await token(), { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
      if (key === 'draft') setPicked([]);
    } catch (err) {
      setError(formatFollowUpError(err));
    }
    try {
      await onChanged();
    } catch {
      // The next action or a refresh of the page will show it.
    }
    setBusy('');
  };

  return (
    <div className="stack follow-up">
      <p className="meta">
        Choose what KopiChat should check on the next scheduled call. Gemini drafts one friendly question, you approve the exact wording, and KopiChat asks it once.
        The answer, in the senior’s own words, is added here. If it is not answered, it stays marked Not confirmed.
      </p>

      {state === 'available' && (
        <fieldset className="follow-up-topics" aria-labelledby={legendId} disabled={busy !== ''}>
          <legend id={legendId}>What should KopiChat check? Choose up to {MAX_FOLLOW_UP_TOPICS}.</legend>
          {topicOptions.map((o) => {
            const on = picked.includes(o.id);
            return (
              <label key={o.id} className="follow-up-topic">
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!on && picked.length >= MAX_FOLLOW_UP_TOPICS}
                  onChange={() => setPicked((p) => toggleFollowUpTopic(p, o.id))}
                />
                <span>{o.label}</span>
              </label>
            );
          })}
          <div className="row">
            <button type="button" disabled={picked.length === 0 || busy !== ''} onClick={() => void run('draft', '', { topics: picked })}>
              {busy === 'draft' ? 'Drafting…' : 'Draft a question'}
            </button>
          </div>
        </fieldset>
      )}
      {state !== 'available' && WHY_NOT[state] && (followUps.length > 0 || state === 'disabled') && <p className="meta">{WHY_NOT[state]}</p>}
      {error && <p className="error" role="alert">{error}</p>}

      {followUps.length > 0 && (
        <ul className="follow-up-list">
          {followUps.map((f) => (
            <li key={f.id} className={`follow-up-item follow-up-${f.status}`}>
              <FollowUpEntry residentId={residentId} f={f} busy={busy} run={run} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function FollowUpEntry({ residentId, f, busy, run }: { residentId: string; f: FollowUpItem; busy: string; run: (key: string, path: string, body?: unknown) => Promise<void> }) {
  const working = busy !== '';
  const r = f.result;
  return (
    <div className="stack stack-s">
      <p>
        <strong>{f.statusLabel}</strong>{' '}
        <span className="meta">
          {f.topics.map((topic) => topic.label).join(' · ')} · drafted {formatSgDateTime(f.createdAt)} SGT by {f.createdBy}
        </span>
      </p>
      <blockquote className="quote">
        <p className="meta">KopiChat will say</p>
        <p>“{f.question}”</p>
      </blockquote>
      {f.summary && <p className="meta">What it is for: {f.summary}</p>}

      {f.status === 'proposed' && (
        <div className="row">
          <button type="button" disabled={working} onClick={() => void run(`approve-${f.id}`, `/${f.id}/approve`, { question: f.question })}>
            {busy === `approve-${f.id}` ? 'Approving…' : 'Approve this wording'}
          </button>
          <button className="ghost" type="button" disabled={working} onClick={() => void run(`again-${f.id}`, `/${f.id}/regenerate`)}>
            {busy === `again-${f.id}` ? 'Drafting…' : 'Draft another'}
          </button>
          <button className="ghost" type="button" disabled={working} onClick={() => void run(`discard-${f.id}`, `/${f.id}/discard`)}>Discard</button>
        </div>
      )}

      {f.status === 'approved' && (
        <>
          <p className="meta">
            Approved by {f.approvedBy}{f.approvedAt ? ` · ${formatSgDateTime(f.approvedAt)} SGT` : ''}. KopiChat asks it once on the next scheduled call
            ({f.attemptsLeft === 1 ? 'one more call' : `up to ${f.attemptsLeft} calls`} if it is not reached).
          </p>
          <div className="row">
            <button className="ghost" type="button" disabled={working} onClick={() => void run(`discard-${f.id}`, `/${f.id}/discard`)}>Discard</button>
          </div>
        </>
      )}

      {f.status === 'asked' && (
        <>
          <p className="meta" role="status">
            KopiChat put this question{f.askedAt ? ` on the call of ${formatSgDateTime(f.askedAt)} SGT` : ''}. The answer appears here once that call has been reviewed.
            {f.discardable && ' That has taken over a day, so it looks like the review missed it; you can discard it to ask something new.'}
          </p>
          {f.discardable && (
            <div className="row">
              <button className="ghost" type="button" disabled={working} onClick={() => void run(`discard-${f.id}`, `/${f.id}/discard`)}>Discard</button>
            </div>
          )}
        </>
      )}

      {r && (
        <div className="quote follow-up-result" role="status">
          <p className="meta">{r.outcome === 'answered' ? 'Answer' : 'Not confirmed'}{r.callAt ? ` · call of ${formatSgDateTime(r.callAt)} SGT` : ''}</p>
          <p>{r.text}</p>
          {r.quote && <p className="line-clamp">“{r.quote}”</p>}
          {r.media.expired || isMediaExpired(r.media, new Date()) ? (
            r.callId && <p className="meta">{expiredMediaLabel()}</p>
          ) : (
            r.recordingAvailable && r.callId && <RecordingPlayer residentId={residentId} callId={r.callId} startMs={computeClipLeadStartMs(r.startMs)} />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The case page's section for this card. Open by default only while a drafted question waits for
 * approval; after that it stays as the staff member left it.
 */
export function FollowUpSection({ detail, onChanged }: { detail: CaseDetail; onChanged: () => Promise<void> }) {
  const [opened, setOpened] = useState<boolean | null>(null);
  const followUps = detail.followUps ?? [];
  if (followUps.length === 0 && detail.followUpState !== 'available') return null;
  const waiting = hasPendingFollowUpApproval(followUps);
  return (
    <details className="disclosure case-section" open={opened ?? waiting} onToggle={(e) => setOpened(e.currentTarget.open)}>
      <summary>Check on the next call{waiting && <span className="disclosure-peek">Needs your approval</span>}</summary>
      <div className="disclosure-body">
        <FollowUpCard
          caseId={detail.case.id}
          residentId={detail.resident.id}
          followUps={followUps}
          options={detail.followUpOptions ?? []}
          state={detail.followUpState ?? 'disabled'}
          onChanged={onChanged}
        />
      </div>
    </details>
  );
}
