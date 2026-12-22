import { useId, useState } from 'react';
import { ApiError, requestJson } from '../api';
import { useAuth } from '../auth';
import {
  formatCallStatus,
  formatCallTopics,
  formatDurationSec,
  formatPainAreaLabel,
  formatSpeakerName,
} from '../format';
import { formatStaffTagMeta, WELLBEING_DOMAINS } from '../glance';
import { DEFAULT_TIME_ZONE, getDateLocale } from '../i18n';
import { resolveDomainLevel, type Severity } from '../signals';
import type { CaseDetail, DomainState } from '../types';
import { IndicatorMark, SeverityChip, SignalsLegend } from './Signals';
import { LoadError } from './States';
import { expiredMediaLabel, isMediaExpired, RecordingPlayer } from './RecordingPlayer';

type Call = CaseDetail['calls'][number];
type Resident = Pick<CaseDetail['resident'], 'id' | 'name'>;

/** A week of calls is enough to compare with; the rest are a click away. */
const SHOWN = 7;

const CALL_SEVERITY: Record<string, Severity> = { completed: 'good', no_answer: 'soon', failed: 'system' };

/** The colors a life area can take, for the legend under the calls. */
const DOMAIN_LEVELS: readonly Severity[] = ['good', 'soon', 'today', 'none'];

const localDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIME_ZONE }).format(d);

export function formatCallDay(iso: string, now: Date): string {
  const at = new Date(iso);
  const day = localDay(at);
  if (day === localDay(now)) return 'Today';
  if (day === localDay(new Date(now.getTime() - 86_400_000))) return 'Yesterday';
  return new Intl.DateTimeFormat(getDateLocale(), { timeZone: DEFAULT_TIME_ZONE, day: 'numeric', month: 'short' }).format(at);
}

const callTime = (iso: string) =>
  new Intl.DateTimeFormat(getDateLocale(), { timeZone: DEFAULT_TIME_ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

/** Tags first: the same words call after call, so rows can be compared down the list. */
function oneLine(c: Call): string {
  const tags = c.wellbeing?.tags ?? [];
  if (tags.length) {
    return [...tags.filter((tag) => tag.polarity === 'concern'), ...tags.filter((tag) => tag.polarity !== 'concern')]
      .map((tag) => tag.label)
      .join(' · ');
  }
  if (c.pain && c.pain.severity !== 'none') {
    const area = formatPainAreaLabel(c.pain.area);
    const days = c.pain.reportedPainDays && c.pain.reportedPainDays >= 2 ? ` (${c.pain.reportedPainDays} days)` : '';
    return `${area} (${c.pain.severity})${days}`;
  }
  if (c.wellbeing?.headline) return c.wellbeing.headline;
  if (c.summary) return c.summary.meals || c.summary.health;
  return c.status === 'completed' ? 'No notes for this call.' : '';
}

/** The six life areas for one call, drawn and ordered as in the indicator bar. */
export function CaseDomainDots({ domains }: { domains: Record<string, DomainState> | undefined }) {
  const marks = WELLBEING_DOMAINS.map((d) => {
    const state = domains && Object.hasOwn(domains, d.key) ? domains[d.key] : undefined;
    return { ...d, level: resolveDomainLevel(state) };
  });
  return (
    <span className="case-dots" role="img" aria-label={marks.map((m) => `${m.label}: ${m.level.word}`).join(', ')}>
      {marks.map((m) => <IndicatorMark key={m.key} name={m.key} severity={m.level.severity} title={`${m.label}: ${m.level.word}`} />)}
    </span>
  );
}

function CallTranscript({ call, resident }: { call: Call; resident: Resident }) {
  const { token } = useAuth();
  const [fetched, setFetched] = useState<Call['transcript']>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const turns = call.transcript ?? fetched;

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const path = `/api/residents/${encodeURIComponent(resident.id)}/calls/${encodeURIComponent(call.id)}/transcript`;
      const data = await requestJson<{ transcript: NonNullable<Call['transcript']> }>(path, await token());
      setFetched(data.transcript);
    } catch (err) {
      if (err instanceof ApiError && err.reason === 'media_expired') setExpired(true);
      else setError(err instanceof Error ? err.message : 'Could not load the transcript');
    } finally {
      setLoading(false);
    }
  };

  return (
    <details
      className="disclosure case-transcript"
      onToggle={(event) => {
        if (event.currentTarget.open && !turns && !loading && !error && !expired) void load();
      }}
    >
      <summary>Full transcript</summary>
      <div className="disclosure-body transcript">
        {loading && <p className="meta" role="status">Loading transcript…</p>}
        {error && <LoadError compact message={error} onRetry={() => void load()} />}
        {expired && <p className="meta" role="status">{expiredMediaLabel()}</p>}
        {turns?.length === 0 && <p className="meta">No transcript is available for this call.</p>}
        {turns?.map((turn, i) => (
          <p key={i} className={turn.speaker === 'agent' ? 'agent' : ''}>
            <strong>{formatSpeakerName(turn.speaker, resident.name)}: </strong>{turn.text}
          </p>
        ))}
      </div>
    </details>
  );
}

function CallRow({ call, now, quoted, resident }: { call: Call; now: Date; quoted: boolean; resident: Resident }) {
  const severity = CALL_SEVERITY[call.status] ?? 'none';
  const line = oneLine(call);
  const tags = call.wellbeing?.tags ?? [];
  const expired = isMediaExpired(call.media, now);
  const hasTranscript = call.hasTranscript ?? (call.status === 'completed' || Boolean(call.transcript?.length));
  const hasPain = Boolean(call.pain && call.pain.severity !== 'none');

  return (
    <details className="case-call">
      <summary>
        <span className="case-call-when">
          <strong>{formatCallDay(call.startedAt, now)}</strong> <span className="meta">{callTime(call.startedAt)}</span>
        </span>
        <SeverityChip spoken={false} severity={severity} label={formatCallStatus(call.status)} />
        {call.wellbeing ? <CaseDomainDots domains={call.wellbeing.domains} /> : <span className="case-dots" aria-hidden="true" />}
        <span className="case-call-line">
          {expired && <span className="case-call-flag">Media expired · </span>}
          {quoted && !expired && <span className="case-call-flag">Quoted · </span>}
          {call.trigger === 'staff' && <span className="case-call-flag">Staff call · </span>}
          {line}
        </span>
        <span className="case-call-length meta">{formatDurationSec(call.durationSec)}</span>
      </summary>
      <div className="case-call-body">
        {call.trigger === 'staff' && (
          <p className="meta">
            Called at staff request{call.requestedBy ? ` by ${call.requestedBy}` : ''}.
          </p>
        )}
        {call.wellbeing?.headline && tags.length > 0 && <p>{call.wellbeing.headline}</p>}
        {tags.length > 0 && (
          <ul className="tag-list" aria-label="What came up, with the turn each came from">
            {tags.map((tag) => (
              <li
                key={tag.id}
                className={`tag ${tag.polarity} ${tag.basis}`}
                title={tag.quote && !expired ? `${formatStaffTagMeta(tag)}: “${tag.quote}”` : formatStaffTagMeta(tag)}
              >
                {tag.label}
                {tag.basis === 'inferred' && <span className="sr-only"> (inferred)</span>}
              </li>
            ))}
          </ul>
        )}
        {(call.summary || hasPain) && (
          <dl className="case-call-notes">
            {call.summary && (
              <>
                <div><dt>Health</dt><dd>{call.summary.health}</dd></div>
                <div><dt>Meals</dt><dd>{call.summary.meals}</dd></div>
                {call.summary.topics.length > 0 && <div><dt>Topics</dt><dd>{formatCallTopics(call.summary.topics)}</dd></div>}
              </>
            )}
            {hasPain && call.pain && (
              <div>
                <dt>Body aches</dt>
                <dd>
                  {formatPainAreaLabel(call.pain.area)} ({call.pain.severity})
                  {call.pain.reportedPainDays ? ` · ${call.pain.reportedPainDays} ${call.pain.reportedPainDays === 1 ? 'day' : 'days'} reported` : ''}
                  {call.pain.limitsDailyActivity ? ' · affects daily activities' : ''}
                </dd>
              </div>
            )}
          </dl>
        )}
        {!call.summary && !tags.length && !hasPain && (
          <p className="meta">
            {call.status === 'completed'
              ? 'No notes for this call.'
              : `${formatCallStatus(call.status)}: nothing was said.`}
          </p>
        )}
        {expired && <p className="meta">{expiredMediaLabel()}</p>}
        {!expired && hasTranscript && <CallTranscript call={call} resident={resident} />}
        {!expired && call.recordingAvailable && <RecordingPlayer residentId={resident.id} callId={call.id} />}
      </div>
    </details>
  );
}

/** One line per call, newest first: when, whether it got through, the six areas and what came up. */
export function CaseCalls({ calls, now, quotedCallIds, resident }: { calls: Call[]; now: Date; quotedCallIds: ReadonlySet<string>; resident: Resident }) {
  const headingId = useId();
  const [all, setAll] = useState(false);
  const sorted = [...calls].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const shown = all ? sorted : sorted.slice(0, SHOWN);
  const talked = calls.filter((c) => c.reach ? c.reach === 'reached' : c.status === 'completed').length;

  return (
    <section className="card stack case-calls" aria-labelledby={headingId}>
      <div className="cluster case-card-head">
        <h2 id={headingId}>Calls</h2>
        <span className="meta">
          Talked in {talked} of {calls.length}
        </span>
      </div>
      {calls.length === 0 ? (
        <p className="meta">No calls yet.</p>
      ) : (
        <>
          <details className="disclosure">
            <summary>What the colors and icons mean</summary>
            <div className="disclosure-body"><SignalsLegend levels={DOMAIN_LEVELS} /></div>
          </details>
          <ol className="case-call-list">
            {shown.map((c) => (
              <li key={c.id}>
                <CallRow call={c} now={now} quoted={quotedCallIds.has(c.id)} resident={resident} />
              </li>
            ))}
          </ol>
          {sorted.length > SHOWN && (
            <p>
              <button type="button" className="subtle" aria-expanded={all} onClick={() => setAll(!all)}>
                {all ? `Show the latest ${SHOWN} only` : `Show all ${sorted.length} calls`}
              </button>
            </p>
          )}
        </>
      )}
    </section>
  );
}
