import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useAccount } from '../account';
import { requestJson } from '../api';
import { useAuth } from '../auth';
import { ContactRequests } from '../components/ContactRequests';
import { QueueLanes } from '../components/QueueLanes';
import { QueueUnchecked, QueueUnreached } from '../components/QueueNotices';
import { SeniorAvatarSvg } from '../components/SeniorAvatarSvg';
import { SeniorFocusCard } from '../components/SeniorFocusCard';
import { SingaporeTriageMap } from '../components/SingaporeTriageMap';
import { LoadError, Loading } from '../components/States';
import { applyQueueFilters, groupQueueByUrgency, parseQueueFilters } from '../queue';
import { formatImpactRuleLabel, IMPACT_RULE_LABELS } from '../signals';
import { getUrgencyPalette, placeQueueItemsOnSingapore } from '../singaporeMap';
import { usePageTitle } from '../title';
import type { ImpactId, Queue, SpendNotice } from '../types';
import '../styles/queue.css';
import '../styles/map.css';

const IMPACT_OPTIONS = Object.entries(IMPACT_RULE_LABELS) as [ImpactId, string][];

const URGENCY_OPTIONS = [
  { value: 'emergency', label: 'Immediate action' },
  { value: 'urgent', label: 'Review today' },
  { value: 'action', label: 'Review soon' },
  { value: 'watch', label: 'Monitor' },
] as const;

export function QueuePage() {
  usePageTitle('Triage queue');
  const { token } = useAuth();
  const { current } = useAccount();
  const [params, setParams] = useSearchParams();
  const filters = parseQueueFilters(params);
  const viewMode = params.get('view') === 'list' ? 'list' : 'island';

  const changeFilter = (name: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next, { replace: name === 'q' });
  };

  const setViewMode = (mode: 'island' | 'list') => {
    const next = new URLSearchParams(params);
    if (mode === 'list') next.set('view', 'list');
    else next.delete('view');
    setParams(next);
    if (mode === 'list') setSelectedCaseId(null);
  };

  const clearFilters = () => {
    const next = new URLSearchParams(params);
    for (const key of ['q', 'urgency', 'rule', 'includeClosed']) next.delete(key);
    setParams(next);
  };

  const [queue, setQueue] = useState<Queue | null>(null);
  const [spend, setSpend] = useState<SpendNotice | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);

  const filtered = Boolean(filters.urgency || filters.rule || filters.query.trim() || filters.includeClosed);

  const refreshQueue = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const tok = await token();
        const [data, money] = await Promise.all([
          requestJson<Queue>(`/api/queue${filters.includeClosed ? '?includeClosed=true' : ''}`, tok),
          requestJson<SpendNotice | null>('/api/spend', tok),
        ]);
        if (!stop) {
          setQueue(data);
          setSpend(money);
          setError('');
        }
      } catch (err) {
        if (!stop) setError(err instanceof Error ? err.message : 'Could not load the queue');
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [token, filters.includeClosed, attempt]);

  const retry = () => {
    setError('');
    setAttempt((n) => n + 1);
  };

  const now = new Date();
  const baseItems = useMemo(
    () => (queue ? applyQueueFilters(queue.items, { ...filters, urgency: '' }) : []),
    [queue, filters],
  );
  const visible = useMemo(
    () => (queue ? applyQueueFilters(queue.items, filters) : []),
    [queue, filters],
  );

  // Place markers across Singapore's HDB towns based on the active AAC & triage list
  const placedMarkers = useMemo(
    () => placeQueueItemsOnSingapore(visible, current?.orgName, current?.orgId),
    [visible, current?.orgName, current?.orgId],
  );

  const selectedMarker = useMemo(
    () => placedMarkers.find((m) => m.item.caseId === selectedCaseId) ?? null,
    [placedMarkers, selectedCaseId],
  );

  const urgencyCounts = useMemo(() => {
    const counts: Record<string, number> = {
      '': baseItems.length,
      emergency: 0,
      urgent: 0,
      action: 0,
      watch: 0,
    };
    for (const item of baseItems) {
      if (Object.hasOwn(counts, item.urgency)) {
        counts[item.urgency] = (counts[item.urgency] ?? 0) + 1;
      }
    }
    return counts;
  }, [baseItems]);

  const lanes = groupQueueByUrgency(visible);
  const needsToday = lanes.filter((lane) => lane.urgency === 'emergency' || lane.urgency === 'urgent');
  const later = lanes.filter((lane) => !needsToday.includes(lane));
  const linkState = { queueSearch: params.toString() };
  const unreached = queue?.unreached?.items.length ? queue.unreached : null;
  const incomplete = queue?.incomplete?.items.length ? queue.incomplete : null;

  return (
    <div className={`stack page queue-page${viewMode === 'island' ? ' is-island-view' : ''}`}>
      <header className="page-header queue-header-bar">
        <div>
          <h1>Triage queue</h1>
          {current?.orgName && (
            <p className="queue-header-subtitle">
              {current.orgName} · {visible.length} {visible.length === 1 ? 'active senior' : 'active seniors'}
            </p>
          )}
        </div>
        <div className="sg-view-switcher" role="group" aria-label="Triage queue view">
          <button type="button" aria-pressed={viewMode === 'island'} onClick={() => setViewMode('island')}>
            Island View
          </button>
          <button type="button" aria-pressed={viewMode === 'list'} onClick={() => setViewMode('list')}>
            List View
          </button>
        </div>
      </header>

      {error && <LoadError message={error} onRetry={retry} />}
      {queue === null && !error && <Loading layout="queue" label="Loading the queue…" />}
      {spend?.paused && (
        <p className="card card-emergency">
          <strong>{spend.note}</strong>
        </p>
      )}

      {queue && (
        <>
          {/* Standardized search bar & filter dropdowns shared by Island View and List View */}
          <div className="sg-toolbar" role="search" aria-label="Search and filter triage cases">
            <div className="sg-toolbar-search">
              <svg className="sg-toolbar-search-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <circle cx="9" cy="9" r="6" stroke="currentColor" strokeWidth="1.8" />
                <path d="M13.6 13.6L17.5 17.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
              <input
                type="search"
                aria-label="Search seniors or cases"
                placeholder="Search senior, reason, or pain area…"
                value={filters.query}
                maxLength={200}
                autoComplete="off"
                onChange={(event) => changeFilter('q', event.target.value)}
              />
              {filters.query && (
                <button
                  type="button"
                  className="sg-toolbar-clear-input"
                  aria-label="Clear search"
                  onClick={() => changeFilter('q', '')}
                >
                  ✕
                </button>
              )}
            </div>

            <div className="sg-toolbar-selects">
              <select
                aria-label="Filter by urgency"
                value={filters.urgency}
                onChange={(event) => changeFilter('urgency', event.target.value)}
              >
                <option value="">All urgencies ({urgencyCounts[''] ?? 0})</option>
                {URGENCY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label} ({urgencyCounts[opt.value] ?? 0})
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter by impact area"
                value={filters.rule}
                onChange={(event) => changeFilter('rule', event.target.value)}
              >
                <option value="">All impact areas</option>
                {IMPACT_OPTIONS.map(([id, label]) => (
                  <option key={id} value={id}>
                    {id} · {label}
                  </option>
                ))}
              </select>

              <label className="sg-toolbar-closed">
                <input
                  type="checkbox"
                  checked={filters.includeClosed}
                  onChange={(event) => changeFilter('includeClosed', event.target.checked ? 'true' : '')}
                />
                <span>Closed</span>
              </label>

              {filtered && (
                <button type="button" className="subtle sg-toolbar-reset" onClick={clearFilters}>
                  Clear
                </button>
              )}
            </div>
          </div>

          {viewMode === 'island' ? (
            <>
              <SingaporeTriageMap
                markers={placedMarkers}
                selectedCaseId={selectedMarker?.item.caseId ?? null}
                orgName={current?.orgName}
                orgId={current?.orgId}
                resetSignal={resetSignal}
                onSelectMarker={(marker) => setSelectedCaseId(marker.item.caseId)}
              >
                <div className="sg-hud-top-right">
                  <button
                    type="button"
                    className="sg-reset-camera-btn"
                    onClick={() => {
                      setSelectedCaseId(null);
                      setResetSignal((n) => n + 1);
                    }}
                  >
                    Reset Camera
                  </button>
                </div>

                {visible.length === 0 && (
                  <div className="sg-map-empty-banner" role="status">
                    <span>{filtered ? 'No seniors match these filters.' : 'No open triage cases across Singapore.'}</span>
                    {filtered && (
                      <button type="button" className="ghost" onClick={clearFilters}>
                        Show all
                      </button>
                    )}
                  </div>
                )}
              </SingaporeTriageMap>

              {/* Quick-pick senior cards directly beneath the half-height map */}
              {placedMarkers.length > 0 && (
                <section className="sg-quick-section" aria-label="Active triage seniors">
                  <ol className="sg-quick-grid">
                    {placedMarkers.map((marker) => {
                      const { item, town } = marker;
                      const palette = getUrgencyPalette(item.urgency);
                      const isSelected = selectedMarker?.item.caseId === item.caseId;
                      return (
                        <li key={item.caseId}>
                          <button
                            type="button"
                            className={`sg-quick-card${isSelected ? ' is-selected' : ''}`}
                            style={{ '--quick-accent': palette.color, '--quick-tint': palette.tint } as React.CSSProperties}
                            onClick={() => setSelectedCaseId(item.caseId)}
                          >
                            <span className="sg-quick-avatar">
                              <SeniorAvatarSvg name={item.residentName} urgencyLevel={item.urgency} size={42} />
                            </span>
                            <span className="sg-quick-body">
                              <span className="sg-quick-top">
                                <strong className="sg-quick-name">{item.residentName}</strong>
                                <span className="sg-quick-urgency">
                                  <span className="sg-quick-dot" aria-hidden="true" />
                                  {item.urgencyLabel}
                                </span>
                              </span>
                              <span className="sg-quick-meta">
                                {town.name} HDB · {item.rule} · {formatImpactRuleLabel(String(item.rule))}
                              </span>
                              <span className="sg-quick-summary">{item.summary || item.reason}</span>
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              )}
            </>
          ) : (
            <>
              <QueueLanes lanes={needsToday} linkState={linkState} />
              {visible.length === 0 && (
                <div className="card stack empty">
                  <h2>{filtered ? 'No cases match these filters' : 'No open cases'}</h2>
                  {filtered && (
                    <button type="button" className="ghost" onClick={clearFilters}>
                      Show all open cases
                    </button>
                  )}
                </div>
              )}
              <QueueLanes lanes={later} linkState={linkState} revealFolded={filtered} />
            </>
          )}

          {unreached && <QueueUnreached unreached={unreached} now={now} />}
          {incomplete && <QueueUnchecked incomplete={incomplete} />}
        </>
      )}

      {(queue || error) && <ContactRequests />}

      {/* Stage 2 & Stage 3: Full-viewport frosted-glass backdrop + Elevated Senior Triage Card */}
      {selectedMarker && (
        <SeniorFocusCard
          marker={selectedMarker}
          linkState={linkState}
          onClose={() => setSelectedCaseId(null)}
          onCaseUpdated={refreshQueue}
        />
      )}
    </div>
  );
}
