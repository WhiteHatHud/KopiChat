import '../styles/signals.css';
import '../styles/family.css';
import {
  buildLatestDomainTiles,
  CELL_STATES,
  evaluateTrendDirection,
  formatLatestCallHeading,
  formatTrendDelta,
  formatTrendFrequency,
  isSingleOccurrence,
  type CellState,
} from '../glance';
import type { FamilyGlance, TagLabel, TagTrend } from '../types';

export function FamilyCell({ state, label, tall = false }: { state: CellState; label?: string; tall?: boolean }) {
  const s = CELL_STATES[state];
  return (
    <span className={`family-cell sev-${s.sev} tone-${s.tone}${tall ? ' is-tall' : ''}`} title={label ?? s.word}>
      <span aria-hidden="true">{s.symbol}</span>
      <span className="sr-only">{label ?? s.word}</span>
    </span>
  );
}

/** The latest call's six areas of life, each a colour, a symbol and a word. */
export function LatestCall({ latest, now, shareMood, notesPending, timeZone }: {
  latest: FamilyGlance['latest']; now: Date; shareMood: boolean; notesPending: boolean; timeZone?: string | undefined;
}) {
  return (
    <section className="card family-latest" aria-labelledby="family-latest-heading">
      <h2 id="family-latest-heading">{latest ? formatLatestCallHeading(latest.startedAt, now, timeZone) : 'Latest call'}</h2>
      {latest ? (
        <ul className="family-areas" aria-label="The latest call, by area of life">
          {buildLatestDomainTiles(latest, shareMood, notesPending).map((a) => {
            const s = CELL_STATES[a.state];
            return (
              <li key={a.key} className={`family-area sev-${s.sev} tone-${s.tone}`}>
                <span className={`family-cell sev-${s.sev} tone-${s.tone}`} aria-hidden="true">{s.symbol}</span>
                <span className="family-area-name">{a.label}</span>
                <span className="family-area-word">{s.word}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="meta">No call has connected in the last two weeks.</p>
      )}
    </section>
  );
}

export function FamilyLegend({ states }: { states: readonly CellState[] }) {
  return (
    <ul className="family-legend" aria-label="Key">
      {states.map((s) => (
        <li key={s}>
          <FamilyCell state={s} />
          <span aria-hidden="true">{CELL_STATES[s].word}</span>
        </li>
      ))}
    </ul>
  );
}

function Trend({ trend }: { trend: TagTrend }) {
  const change = formatTrendDelta(trend);
  const turn = evaluateTrendDirection(trend);
  const tone = trend.polarity === 'positive' ? 'good' : 'concern';
  return (
    <li className={isSingleOccurrence(trend) ? 'is-muted' : undefined}>
      <span className="family-trend-name">
        <FamilyCell state={tone} label={trend.polarity === 'positive' ? 'Good sign' : 'Concern'} />
        {trend.label}
      </span>
      <span className="family-trend-detail">
        <span className={`family-bars ${tone}`} aria-hidden="true">
          {Array.from({ length: trend.lastCalls }, (_, i) => <span key={i} className={i < trend.last ? 'on' : undefined} />)}
        </span>
        <span className="meta">
          {turn && (
            <span className={`family-turn sev-${turn === 'worse' ? 'today' : 'good'}`}>
              <span aria-hidden="true">{trend.direction === 'more' ? '↑' : '↓'}</span>
              <span className="sr-only">{turn === 'worse' ? 'Worse: ' : 'Better: '}</span>
            </span>
          )}
          {formatTrendFrequency(trend)}
          {change && ` · ${change}`}
        </span>
      </span>
    </li>
  );
}

export function TagTrends({ trends }: { trends: TagTrend[] }) {
  return (
    <section className="card stack family-trends-card" aria-labelledby="family-trends-heading">
      <h2 id="family-trends-heading">What keeps coming up</h2>
      {trends.length === 0 ? (
        <p className="meta">Nothing yet. Topics appear here after a few calls.</p>
      ) : (
        <ul className="family-trends">
          {trends.map((trend) => <Trend key={trend.id} trend={trend} />)}
        </ul>
      )}
    </section>
  );
}

export function TagList({ tags, label }: { tags: TagLabel[]; label: string }) {
  if (!tags.length) return null;
  return (
    <ul className="tag-list" aria-label={label}>
      {tags.map((tag) => (
        <li key={tag.id} className={`tag ${tag.polarity}`}>
          <span aria-hidden="true">{tag.polarity === 'positive' ? '✓ ' : '! '}</span>
          {tag.label}
        </li>
      ))}
    </ul>
  );
}
