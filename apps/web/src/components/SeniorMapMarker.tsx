import type { CSSProperties } from 'react';
import { formatImpactRuleLabel } from '../signals';
import { getUrgencyPalette, type PlacedSeniorMarker } from '../singaporeMap';
import { SeniorAvatarSvg } from './SeniorAvatarSvg';

export interface SeniorMapMarkerProps {
  marker: PlacedSeniorMarker;
  selected: boolean;
  dimmed: boolean;
  onSelect: (marker: PlacedSeniorMarker) => void;
  style?: CSSProperties;
}

const MOBILITY_PAIN_AREAS = new Set(['knee', 'hip', 'leg', 'foot', 'back', 'joint']);

function shortRuleBadge(rule: string): string {
  const full = formatImpactRuleLabel(rule);
  if (!full || full === rule) return rule;
  const first = full.split('&')[0]!.split('/')[0]!.trim();
  return `${rule} • ${first}`;
}

export function SeniorMapMarker({ marker, selected, dimmed, onSelect, style }: SeniorMapMarkerProps) {
  const { item, town } = marker;
  const palette = getUrgencyPalette(item.urgency);
  const withCane = Boolean(item.painArea && MOBILITY_PAIN_AREAS.has(item.painArea));
  const previewText = item.summary || item.reason || item.urgencyMeaning;

  const markerStyle: CSSProperties = {
    ...style,
    '--marker-accent': palette.color,
    '--marker-tint': palette.tint,
    '--marker-ink': palette.ink,
  } as CSSProperties;

  return (
    <div
      className={`sg-marker${selected ? ' is-selected' : ''}${dimmed ? ' is-dimmed' : ''}${palette.pulse ? ' is-pulsing' : ''}`}
      style={markerStyle}
      data-case-id={item.caseId}
      data-urgency={item.urgency}
    >
      <button
        type="button"
        className="sg-marker-btn"
        onClick={() => onSelect(marker)}
        aria-label={`Inspect ${item.residentName} in ${town.name}, ${item.urgencyLabel}, ${item.rule}`}
        aria-pressed={selected}
      >
        {/* Hover tooltip preview */}
        <span className="sg-marker-tooltip" role="tooltip">
          <span className="sg-marker-tooltip-estate">{town.name} HDB</span>
          <span className="sg-marker-tooltip-text">“{previewText}”</span>
        </span>

        {/* Medallion + radar pulse ring */}
        <span className="sg-marker-medallion-wrap">
          {palette.pulse && <span className="sg-marker-pulse" aria-hidden="true" />}
          {item.urgency === 'emergency' && <span className="sg-marker-pulse sg-marker-pulse-outer" aria-hidden="true" />}
          <span className="sg-marker-medallion">
            <SeniorAvatarSvg
              name={item.residentName}
              urgencyLevel={item.urgency}
              withCane={withCane}
              size={48}
            />
          </span>
        </span>

        {/* Tapered pin stem anchoring medallion to the 3D Singapore surface */}
        <span className="sg-marker-stem" aria-hidden="true" />
        <span className="sg-marker-anchor-dot" aria-hidden="true" />

        {/* Floating compact pill label underneath */}
        <span className="sg-marker-label">
          <strong className="sg-marker-name">{item.residentName}</strong>
          <span className="sg-marker-badge">{shortRuleBadge(String(item.rule))}</span>
        </span>
      </button>
    </div>
  );
}
