import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { inferSeniorPersona, SeniorAvatarSvg } from '../src/components/SeniorAvatarSvg';
import { SeniorMapMarker } from '../src/components/SeniorMapMarker';
import {
  computeFocusCameraPose,
  DEFAULT_CAMERA_POSE,
  easeOutCubic,
  geoToShapePoint,
  geoToWorld,
  getUrgencyPalette,
  ISLAND_SURFACE_Y,
  JURONG_ISLAND,
  lerpCameraPose,
  placeQueueItemsOnSingapore,
  resolveAacHub,
  SENTOSA_ISLAND,
  SINGAPORE_MAIN_ISLAND,
} from '../src/singaporeMap';
import type { QueueItem } from '../src/types';

const now = '2026-10-13T06:00:00.000Z';

const makeItem = (overrides: Partial<QueueItem>): QueueItem => ({
  caseId: 'case-1',
  residentId: 'res-1',
  residentName: 'Mdm Teo Sok Hoon',
  rule: 'I2',
  urgency: 'urgent',
  urgencyLabel: 'Review today',
  urgencyMeaning: 'Needs checking today.',
  summary: 'Very little to eat for two days.',
  reason: 'Low food intake across two daily check-ins.',
  score: 5,
  detectedAt: now,
  status: 'open',
  statusLabel: 'Not started',
  notifications: [],
  ...overrides,
});

describe('Singapore 3D map geometry & projection math', () => {
  it('defines closed polygons for main island, Sentosa, and Jurong Island', () => {
    expect(SINGAPORE_MAIN_ISLAND.length).toBeGreaterThanOrEqual(25);
    expect(SENTOSA_ISLAND.length).toBeGreaterThanOrEqual(5);
    expect(JURONG_ISLAND.length).toBeGreaterThanOrEqual(5);

    // North (Woodlands) maps to negative Z; South (Sentosa) maps to positive Z; East (Changi) maps to positive X.
    const woodlands = geoToWorld(1.438, 103.789);
    const sentosa = geoToWorld(1.249, 103.83);
    const changi = geoToWorld(1.364, 103.991);
    const jurong = geoToWorld(1.333, 103.743);

    expect(woodlands.z).toBeLessThan(sentosa.z);
    expect(changi.x).toBeGreaterThan(jurong.x);
    expect(woodlands.y).toBe(ISLAND_SURFACE_Y);

    // Shape coordinates match geoToWorld after rotation.x = -PI/2 (z = -shapeY)
    const [sx, sy] = geoToShapePoint(103.827, 1.2862);
    const w = geoToWorld(1.2862, 103.827);
    expect(sx).toBeCloseTo(w.x, 6);
    expect(-sy).toBeCloseTo(w.z, 6);
  });

  it('resolves the active Singapore AAC hub for the crimson Little Red Dot beacon', () => {
    expect(resolveAacHub('Tiong Bahru Community Care AAC').townName).toBe('Tiong Bahru');
    expect(resolveAacHub('Toa Payoh Active Ageing Centre').townName).toBe('Toa Payoh');
    expect(resolveAacHub('Tampines Silver Care AAC').townName).toBe('Tampines');
  });

  it('places queue items across distinct Singapore HDB towns without stacking', () => {
    const items = [
      makeItem({ caseId: 'c1', residentName: 'Mdm Teo Sok Hoon' }),
      makeItem({ caseId: 'c2', residentName: 'Mr Heng Kwee Chuan', rule: 'I3', urgency: 'action' }),
      makeItem({ caseId: 'c3', residentName: 'Mdm Halimah Ahmad', rule: 'I5', urgency: 'watch' }),
      makeItem({ caseId: 'c4', residentName: 'Mr Muthu Krishnan', householdNotes: 'Lives in Bedok HDB flat.' }),
    ];

    const placed = placeQueueItemsOnSingapore(items, 'Tiong Bahru Community Care AAC', 'demo-aac-tiongbahru');
    expect(placed).toHaveLength(4);
    expect(placed[0]!.town.name).toBe('Tiong Bahru');
    expect(placed[3]!.town.name).toBe('Bedok');

    // Verify all placed markers have unique world positions
    const uniqueCoords = new Set(placed.map((p) => `${p.world.x.toFixed(3)},${p.world.z.toFixed(3)}`));
    expect(uniqueCoords.size).toBe(4);
  });

  it('uses an isometric ~42° camera pitch and smooth cubic ease-out camera lerp', () => {
    const dx = DEFAULT_CAMERA_POSE.position[0] - DEFAULT_CAMERA_POSE.target[0];
    const dy = DEFAULT_CAMERA_POSE.position[1] - DEFAULT_CAMERA_POSE.target[1];
    const dz = DEFAULT_CAMERA_POSE.position[2] - DEFAULT_CAMERA_POSE.target[2];
    const horiz = Math.hypot(dx, dz);
    const pitchDeg = (Math.atan2(dy, horiz) * 180) / Math.PI;
    expect(pitchDeg).toBeGreaterThan(38);
    expect(pitchDeg).toBeLessThan(46);

    const target = geoToWorld(1.2862, 103.827);
    const focusPose = computeFocusCameraPose(target);
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5);
    expect(easeOutCubic(1)).toBe(1);

    const mid = lerpCameraPose(DEFAULT_CAMERA_POSE, focusPose, 0.5);
    expect(mid.position[1]).toBeLessThan(DEFAULT_CAMERA_POSE.position[1]);
    expect(mid.position[1]).toBeGreaterThan(focusPose.position[1]);
  });

  it('maps KopiChat urgency levels to the warm editorial color palette', () => {
    expect(getUrgencyPalette('emergency')).toMatchObject({ color: '#C83E3B', pulse: true });
    expect(getUrgencyPalette('urgent')).toMatchObject({ color: '#D97724', pulse: true });
    expect(getUrgencyPalette('action')).toMatchObject({ color: '#B5892E', pulse: false });
    expect(getUrgencyPalette('watch')).toMatchObject({ color: '#2D6A4F', pulse: false });
  });
});

describe('SeniorAvatarSvg & SeniorMapMarker', () => {
  it('infers culturally authentic Singaporean senior personas from names', () => {
    const teo = inferSeniorPersona('Mdm Teo Sok Hoon');
    expect(teo.gender).toBe('female');
    expect(teo.heritage).toBe('chinese');
    expect(teo.hasBun).toBe(true);

    const heng = inferSeniorPersona('Mr Heng Kwee Chuan');
    expect(heng.gender).toBe('male');
    expect(heng.hasSpectacles).toBe(true);

    const siti = inferSeniorPersona('Mdm Siti Aminah');
    expect(siti.gender).toBe('female');
    expect(siti.heritage).toBe('malay');
    expect(siti.hasTudung).toBe(true);

    const raj = inferSeniorPersona('Mr Rajendran Pillai');
    expect(raj.gender).toBe('male');
    expect(raj.heritage).toBe('indian');
    expect(raj.hasMoustache).toBe(true);
  });

  it('renders SVG portraits and map markers with urgency rings, pulse, pill labels, and tooltips', () => {
    const svgHtml = renderToStaticMarkup(
      createElement(SeniorAvatarSvg, { name: 'Mdm Teo Sok Hoon', urgencyLevel: 'urgent', withCane: true, size: 48 }),
    );
    expect(svgHtml).toContain('aria-label="Portrait of Mdm Teo Sok Hoon"');
    expect(svgHtml).toContain('<svg');

    const [placed] = placeQueueItemsOnSingapore(
      [makeItem({ residentName: 'Mdm Teo Sok Hoon', rule: 'I2', urgency: 'urgent', summary: 'Very little to eat for two days' })],
      'Tiong Bahru Community Care AAC',
    );
    const markerHtml = renderToStaticMarkup(
      createElement(SeniorMapMarker, {
        marker: placed!,
        selected: false,
        dimmed: false,
        onSelect: () => undefined,
      }),
    );
    expect(markerHtml).toContain('is-pulsing');
    expect(markerHtml).toContain('Mdm Teo Sok Hoon');
    expect(markerHtml).toContain('I2 • Nutrition');
    expect(markerHtml).toContain('Very little to eat for two days');
    expect(markerHtml).toContain('Tiong Bahru HDB');
  });
});
