import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { ApiError, requestJson } from '../api';
import { useAuth } from '../auth';
import {
  formatCallStatus,
  formatDurationSec,
  formatPainAreaLabel,
  formatPainGuidanceLabel,
  formatSgDateTime,
  formatSpeakerName,
} from '../format';
import {
  deriveCaseSignals,
  describePainGuidance,
  formatImpactRuleLabel,
  mapUrgencyToSeverity,
} from '../signals';
import { getUrgencyPalette, type PlacedSeniorMarker } from '../singaporeMap';
import type { CaseDetail } from '../types';
import { CaseDomainDots, formatCallDay } from './CaseCalls';
import { PhoneLink } from './PhoneLink';
import { expiredMediaLabel, isMediaExpired } from './RecordingPlayer';
import { SeniorAvatarSvg } from './SeniorAvatarSvg';
import { IndicatorBar, SeverityChip } from './Signals';
import { LoadError } from './States';

export interface SeniorFocusCardProps {
  marker: PlacedSeniorMarker;
  linkState: unknown;
  onClose: () => void;
  onCaseUpdated: () => void;
}

const MOBILITY_PAIN_AREAS = new Set(['knee', 'hip', 'leg', 'foot', 'back', 'joint']);

type CallRecord = CaseDetail['calls'][number];

function FocusCallTranscript({ call, resident }: { call: CallRecord; resident: Pick<CaseDetail['resident'], 'id' | 'name'> }) {
  const { token } = useAuth();
  const [fetched, setFetched] = useState<CallRecord['transcript']>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expired, setExpired] = useState(false);
  const turns = call.transcript ?? fetched;

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const path = `/api/residents/${encodeURIComponent(resident.id)}/calls/${encodeURIComponent(call.id)}/transcript`;
      const data = await requestJson<{ transcript: NonNullable<CallRecord['transcript']> }>(path, await token());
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
      className="sg-focus-transcript"
      onToggle={(event) => {
        if (event.currentTarget.open && !turns && !loading && !error && !expired) void load();
      }}
    >
      <summary>Transcript</summary>
      <div className="sg-focus-transcript-body transcript">
        {loading && <p className="meta" role="status">Loading transcript…</p>}
        {error && <LoadError compact message={error} onRetry={() => void load()} />}
        {expired && <p className="meta">{expiredMediaLabel()}</p>}
        {turns?.length === 0 && <p className="meta">No transcript available for this call.</p>}
        {turns?.map((turn, i) => (
          <p key={i} className={turn.speaker === 'agent' ? 'agent' : ''}>
            <strong>{formatSpeakerName(turn.speaker, resident.name)}: </strong>
            {turn.text}
          </p>
        ))}
      </div>
    </details>
  );
}

export function SeniorFocusCard({ marker, linkState, onClose, onCaseUpdated }: SeniorFocusCardProps) {
  const { token } = useAuth();
  const { item, town, aacName } = marker;
  const casePath = `/api/cases/${encodeURIComponent(item.caseId)}`;

  const [detail, setDetail] = useState<CaseDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Quick triage controls state
  const [status, setStatus] = useState(item.status);
  const [urgency, setUrgency] = useState(item.urgency);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [saveError, setSaveError] = useState('');

  // Claim action state
  const [claiming, setClaiming] = useState(false);
  const [claimError, setClaimError] = useState('');

  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const loadCase = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setLoadError('');
    try {
      const data = await requestJson<CaseDetail>(casePath, await token(), signal ? { signal } : {});
      setDetail(data);
      setStatus(data.case.status);
      setUrgency(data.case.urgency);
    } catch (err) {
      if (!signal?.aborted) {
        setLoadError(err instanceof Error ? err.message : 'Could not load case details');
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [casePath, token]);

  useEffect(() => {
    const abort = new AbortController();
    void loadCase(abort.signal);
    return () => abort.abort();
  }, [loadCase]);

  // Esc key closes modal and smoothly glides camera back out
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeBtnRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);

  const handleTakeCase = async () => {
    setClaiming(true);
    setClaimError('');
    setSaveMessage('');
    try {
      const saved = await requestJson<Pick<CaseDetail['case'], 'status' | 'statusLabel' | 'assignment'>>(
        `${casePath}/claim`,
        await token(),
        { method: 'POST' },
      );
      setDetail((current) => current && { ...current, case: { ...current.case, ...saved } });
      setStatus(saved.status);
      setSaveMessage('You have taken this case. Status updated to In progress.');
      onCaseUpdated();
      void loadCase().catch(() => undefined);
    } catch (err) {
      setClaimError(err instanceof Error ? err.message : 'Could not take this case');
      if (err instanceof ApiError && err.status === 409) void loadCase().catch(() => undefined);
    } finally {
      setClaiming(false);
    }
  };

  const handleSaveChanges = async (event: FormEvent) => {
    event.preventDefault();
    setSaveError('');
    setSaveMessage('');
    const currentStatus = detail?.case.status ?? item.status;
    const currentUrgency = detail?.case.urgency ?? item.urgency;
    const body: Record<string, unknown> = {};
    if (status !== currentStatus) body.status = status;
    if (urgency !== currentUrgency) body.urgency = urgency;
    if (reason.trim()) body.reason = reason.trim();
    if (status === 'closed') body.outcome = { anomalyConfirmed: true };

    if (!body.status && !body.urgency) {
      setSaveError('Choose a different status or urgency level before saving.');
      return;
    }
    if (body.urgency && !body.reason) {
      setSaveError('Add a brief reason when changing urgency.');
      return;
    }

    setSaving(true);
    try {
      await requestJson(casePath, await token(), { method: 'PATCH', body: JSON.stringify(body) });
      setReason('');
      setSaveMessage('Changes saved.');
      onCaseUpdated();
      await loadCase();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Could not save changes');
    } finally {
      setSaving(false);
    }
  };

  const now = new Date();
  const c = detail?.case;
  const resident = detail?.resident;
  const activeUrgency = c?.urgency ?? item.urgency;
  const activeUrgencyLabel = c?.urgencyLabel ?? item.urgencyLabel;
  const activeRule = String(c?.rule ?? item.rule);
  const ruleLabel = formatImpactRuleLabel(activeRule);
  const palette = getUrgencyPalette(activeUrgency);
  const severity = mapUrgencyToSeverity(activeUrgency);

  const latestDetection = detail
    ? [...detail.detections].sort((a, b) => b.detectedAt.localeCompare(a.detectedAt))[0]
    : undefined;
  const latestEvidence = latestDetection?.evidence.find(
    (e) => !isMediaExpired(e.media, now) && e.quote.trim().length > 0,
  );
  const clinicalSummary = latestDetection?.summary || item.summary || item.reason;
  const canClaim = (c?.status ?? item.status) !== 'closed' && !(c?.assignment ?? item.assignment);
  const currentAssignment = c?.assignment ?? item.assignment;

  const painArea = c?.painArea ?? item.painArea;
  const painDays = c?.painDays ?? item.painDays;
  const painGuidance = c?.painGuidance ?? item.painGuidance;
  const painGuidanceLabel = c?.painGuidanceLabel ?? item.painGuidanceLabel;
  const painGuide = describePainGuidance(painGuidance, painGuidanceLabel);
  const hasPain = activeRule === 'I5' || Boolean(painArea || painDays || painGuide);
  const withCane = Boolean(painArea && MOBILITY_PAIN_AREAS.has(painArea));

  const statusOptions = detail?.statusOptions ?? [
    { value: 'open', label: 'Not started' },
    { value: 'in_progress', label: 'In progress' },
    { value: 'closed', label: 'Done' },
  ];
  const urgencyOptions = detail?.urgencyOptions ?? [
    { value: 'emergency', label: 'Immediate action', meaning: 'Act immediately.' },
    { value: 'urgent', label: 'Review today', meaning: 'Check in today.' },
    { value: 'action', label: 'Review soon', meaning: 'Follow up within a few days.' },
    { value: 'watch', label: 'Monitor', meaning: 'Keep an eye on daily calls.' },
  ];

  const recentCalls = detail
    ? [...detail.calls].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 7)
    : [];
  const signals = detail ? deriveCaseSignals(detail, now) : item.signals;
  const urgencyChanged = urgency !== (c?.urgency ?? item.urgency);

  const modalContent = (
    <div
      className="sg-focus-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="sg-focus-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sg-focus-name"
        style={{ '--focus-accent': palette.color, '--focus-tint': palette.tint } as React.CSSProperties}
      >
        {/* Header */}
        <header className="sg-focus-header">
          <div className="sg-focus-identity">
            <span className="sg-focus-avatar-ring">
              <SeniorAvatarSvg
                name={resident?.name ?? item.residentName}
                urgencyLevel={activeUrgency}
                withCane={withCane}
                size={68}
              />
            </span>
            <div className="sg-focus-title-block">
              <div className="sg-focus-badges">
                <span className="sg-focus-urgency-pill">
                  <span className="sg-focus-urgency-dot" aria-hidden="true" />
                  {activeUrgencyLabel}
                </span>
                <span className="sg-focus-rule-pill">
                  {activeRule} • {ruleLabel || activeRule}
                </span>
              </div>
              <h2 id="sg-focus-name" className="sg-focus-name">
                {resident?.name ?? item.residentName}
              </h2>
              <p className="sg-focus-location">
                {town.name} HDB · {aacName}
              </p>
            </div>
          </div>

          <div className="sg-focus-header-actions">
            {canClaim ? (
              <button
                type="button"
                className="sg-focus-primary-btn"
                disabled={claiming}
                onClick={() => void handleTakeCase()}
              >
                {claiming ? 'Taking case…' : 'Take this case'}
              </button>
            ) : currentAssignment ? (
              <span className="sg-focus-assigned-chip">
                Assigned: <strong>{currentAssignment.name}</strong>
              </span>
            ) : null}
            <button
              ref={closeBtnRef}
              type="button"
              className="sg-focus-close-btn"
              onClick={onClose}
              aria-label="Close and return to Singapore map"
              title="Close (Esc)"
            >
              ✕
            </button>
          </div>
        </header>

        {claimError && (
          <p className="error" role="alert">
            {claimError}
          </p>
        )}

        {/* Body (scrollable) */}
        <div className="sg-focus-body">
          {/* Why KopiChat Flagged This */}
          <section className="sg-focus-callout" aria-labelledby="sg-focus-why">
            <div className="sg-focus-callout-head">
              <h3 id="sg-focus-why">Why KopiChat Flagged This</h3>
              <SeverityChip spoken={false} severity={severity} label={activeUrgencyLabel} />
            </div>
            <p className="sg-focus-summary">{clinicalSummary}</p>
            {latestEvidence?.quote.trim() && (
              <blockquote className="sg-focus-quote">
                <span className="sg-focus-quote-label">Verbatim from daily check-in</span>
                <p>“{latestEvidence.quote}”</p>
              </blockquote>
            )}
            {hasPain && (
              <div className="sg-focus-pain-note">
                <strong>I5 · Body pain &amp; aches:</strong> {formatPainAreaLabel(painArea)}
                {painDays ? ` (${painDays} ${painDays === 1 ? 'day' : 'days'})` : ''}
                {painGuide && (
                  <>
                    {' · '}
                    <span>{formatPainGuidanceLabel(painGuidance, painGuidanceLabel)}</span>
                  </>
                )}
              </div>
            )}
          </section>

          {/* Quick Triage Controls */}
          <form className="sg-focus-triage" onSubmit={(e) => void handleSaveChanges(e)}>
            <div className="sg-focus-triage-row">
              <fieldset className="sg-focus-seg-group">
                <legend className="control-label">Case status</legend>
                <div className="sg-focus-seg" role="radiogroup" aria-label="Case status">
                  {statusOptions.map((opt) => (
                    <label key={opt.value} className="sg-focus-seg-option">
                      <input
                        type="radio"
                        name="sg-focus-status"
                        value={opt.value}
                        checked={status === opt.value}
                        onChange={() => {
                          setStatus(opt.value);
                          setSaveMessage('');
                        }}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <label className="sg-focus-urgency-select">
                <span className="control-label">Urgency</span>
                <select
                  value={urgency}
                  onChange={(e) => {
                    setUrgency(e.target.value);
                    setSaveMessage('');
                  }}
                >
                  {urgencyOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="sg-focus-save-wrap">
                <button type="submit" className="sg-focus-primary-btn" disabled={saving}>
                  {saving ? 'Saving…' : 'Save changes'}
                </button>
              </div>
            </div>

            {urgencyChanged && (
              <label className="sg-focus-reason-field">
                <span className="control-label">Reason for urgency change</span>
                <input
                  type="text"
                  placeholder="Briefly note why urgency is being adjusted"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
            )}

            {saveError && (
              <p className="error" role="alert">
                {saveError}
              </p>
            )}
            {saveMessage && (
              <p className="notice-success" role="status">
                {saveMessage}
              </p>
            )}
          </form>

          {/* 7-Day Call & Indicator Strip */}
          <section className="sg-focus-strip" aria-labelledby="sg-focus-calls-heading">
            <div className="sg-focus-strip-head">
              <h3 id="sg-focus-calls-heading">7-Day Call &amp; Indicator Strip</h3>
              <Link className="sg-focus-full-link" to={`/staff/cases/${item.caseId}`} state={linkState}>
                Open full case file →
              </Link>
            </div>

            {signals && (
              <div className="sg-focus-indicators">
                <IndicatorBar signals={signals} now={now} label="Senior wellbeing indicators" />
              </div>
            )}

            {loading && !detail && <p className="meta">Loading recent calls and transcripts…</p>}
            {loadError && <LoadError compact message={loadError} onRetry={() => void loadCase()} />}

            {recentCalls.length > 0 && resident && (
              <ol className="sg-focus-call-list">
                {recentCalls.map((call) => {
                  const expired = isMediaExpired(call.media, now);
                  const hasTranscript = call.hasTranscript ?? (call.status === 'completed' || Boolean(call.transcript?.length));
                  return (
                    <li key={call.id} className="sg-focus-call-row">
                      <div className="sg-focus-call-top">
                        <span className="sg-focus-call-day">{formatCallDay(call.startedAt, now)}</span>
                        <span className={`sg-focus-call-status status-${call.status}`}>
                          {formatCallStatus(call.status)}
                        </span>
                        {call.wellbeing ? (
                          <CaseDomainDots domains={call.wellbeing.domains} />
                        ) : (
                          <span className="meta">No domain notes</span>
                        )}
                        <span className="sg-focus-call-duration">{formatDurationSec(call.durationSec) || '—'}</span>
                      </div>
                      {call.wellbeing?.headline && (
                        <p className="sg-focus-call-headline">{call.wellbeing.headline}</p>
                      )}
                      {!expired && hasTranscript && <FocusCallTranscript call={call} resident={resident} />}
                    </li>
                  );
                })}
              </ol>
            )}

            {detail && recentCalls.length === 0 && <p className="meta">No recent check-in calls recorded yet.</p>}
          </section>

          {/* Senior Context Footer */}
          <footer className="sg-focus-context">
            <dl className="sg-focus-context-grid">
              <div>
                <dt>Household</dt>
                <dd>
                  {resident
                    ? `${resident.vulnerability.livesAlone ? 'Lives alone' : 'Lives with others'}${
                        resident.householdNotes ? ` • ${resident.householdNotes}` : ''
                      }`
                    : item.householdNotes || 'Loading household details…'}
                </dd>
              </div>
              <div>
                <dt>Close supporter</dt>
                <dd>
                  {resident
                    ? resident.vulnerability.hasCloseSupporter
                      ? 'Has a close supporter'
                      : 'No close supporter recorded'
                    : '—'}
                </dd>
              </div>
              <div>
                <dt>Assigned AAC staff</dt>
                <dd>
                  {resident?.staff ? (
                    <>
                      {resident.staff.name} • <PhoneLink phone={resident.staff.phone} />
                    </>
                  ) : currentAssignment ? (
                    <>
                      {currentAssignment.name} • Taken {formatSgDateTime(currentAssignment.claimedAt)} SGT
                    </>
                  ) : (
                    'Unassigned'
                  )}
                </dd>
              </div>
            </dl>
          </footer>
        </div>

        {/* Modal Footer Action Bar */}
        <div className="sg-focus-footer-bar">
          <button type="button" className="ghost sg-focus-back-btn" onClick={onClose}>
            ← Back to Singapore Map
          </button>
          {resident?.phone && (
            <PhoneLink className="sg-focus-phone-cta" phone={resident.phone}>
              Call {resident.preferredName || resident.name}
            </PhoneLink>
          )}
        </div>
      </section>
    </div>
  );

  if (typeof document === 'undefined') return modalContent;
  return createPortal(modalContent, document.body);
}
