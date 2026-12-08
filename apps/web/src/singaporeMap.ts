import type { QueueItem } from './types';

export interface GeoCoord {
  lat: number;
  lng: number;
}

export interface WorldPoint {
  x: number;
  y: number;
  z: number;
}

export interface HdbTown {
  id: string;
  name: string;
  region: 'Central' | 'East' | 'North-East' | 'North' | 'West';
  lat: number;
  lng: number;
}

export interface AacHub {
  id: string;
  name: string;
  townName: string;
  lat: number;
  lng: number;
}

export interface PlacedSeniorMarker {
  item: QueueItem;
  town: HdbTown;
  aacName: string;
  lat: number;
  lng: number;
  world: WorldPoint;
}

export interface CameraPose {
  position: [number, number, number];
  target: [number, number, number];
}

export interface UrgencyPalette {
  key: 'emergency' | 'urgent' | 'action' | 'watch';
  color: string;
  tint: string;
  ink: string;
  pulse: boolean;
  shortLabel: string;
}

/** Geographic center of Singapore (Central Catchment). */
export const SG_CENTER: GeoCoord = { lat: 1.3521, lng: 103.8198 };

/** World units per degree of latitude/longitude on the 3D map plane. */
export const SG_MAP_SCALE = 24.5;

/** Height of the extruded Singapore island top surface in 3D world units. */
export const ISLAND_SURFACE_Y = 0.28;

/** KopiChat map urgency palette aligned with warm editorial tokens. */
export const URGENCY_PALETTES: Record<string, UrgencyPalette> = {
  emergency: {
    key: 'emergency',
    color: '#C83E3B',
    tint: 'rgba(200, 62, 59, 0.14)',
    ink: '#8C1D1A',
    pulse: true,
    shortLabel: 'Immediate',
  },
  urgent: {
    key: 'urgent',
    color: '#D97724',
    tint: 'rgba(217, 119, 36, 0.15)',
    ink: '#8A450A',
    pulse: true,
    shortLabel: 'Review today',
  },
  action: {
    key: 'action',
    color: '#B5892E',
    tint: 'rgba(181, 137, 46, 0.16)',
    ink: '#6B4F11',
    pulse: false,
    shortLabel: 'Review soon',
  },
  watch: {
    key: 'watch',
    color: '#2D6A4F',
    tint: 'rgba(45, 106, 79, 0.14)',
    ink: '#1E4638',
    pulse: false,
    shortLabel: 'Monitor',
  },
};

export function getUrgencyPalette(urgency: string): UrgencyPalette {
  return URGENCY_PALETTES[urgency] ?? URGENCY_PALETTES.watch!;
}

/**
 * Main Singapore island coastline (Pulau Ujong) as [lng, lat] pairs in counter-clockwise order.
 * Covers Tuas, Jurong, HarbourFront, Marina Bay, East Coast, Changi, Pasir Ris, Punggol,
 * Seletar, Sembawang, Woodlands, Kranji, Sungei Buloh, and Lim Chu Kang.
 */
export const SINGAPORE_MAIN_ISLAND: readonly [number, number][] = [
  [103.618, 1.325], // Tuas West
  [103.635, 1.298], // Tuas South
  [103.658, 1.288], // Tuas Basin
  [103.688, 1.305], // Gul / Pioneer
  [103.715, 1.309], // Jurong Port
  [103.745, 1.301], // Pandan / West Coast
  [103.776, 1.283], // Pasir Panjang
  [103.806, 1.266], // Labrador / Telok Blangah
  [103.822, 1.264], // HarbourFront
  [103.845, 1.271], // Tanjong Pagar
  [103.860, 1.279], // Marina South / Marina Bay
  [103.884, 1.296], // Tanjong Rhu / Katong
  [103.918, 1.305], // Marine Parade / East Coast Park
  [103.956, 1.315], // Bedok South / Tanah Merah
  [103.992, 1.326], // Changi South
  [104.019, 1.347], // Changi Airport East
  [104.028, 1.372], // Changi Beach
  [104.002, 1.392], // Changi Point
  [103.972, 1.387], // Loyang
  [103.950, 1.383], // Pasir Ris Coast
  [103.924, 1.398], // Punggol East
  [103.908, 1.416], // Punggol Point
  [103.884, 1.414], // Seletar
  [103.860, 1.434], // Yishun / Simpang
  [103.838, 1.464], // Sembawang
  [103.810, 1.469], // Admiralty North
  [103.782, 1.456], // Woodlands Waterfront
  [103.764, 1.447], // Woodlands Causeway
  [103.744, 1.441], // Kranji
  [103.724, 1.446], // Sungei Buloh
  [103.702, 1.439], // Lim Chu Kang North
  [103.684, 1.415], // Sarimbun
  [103.666, 1.389], // Murai / Tengah West
  [103.648, 1.362], // Western Water Catchment
  [103.628, 1.345], // Tuas North
];

/** Sentosa island silhouette [lng, lat]. */
export const SENTOSA_ISLAND: readonly [number, number][] = [
  [103.809, 1.255],
  [103.822, 1.246],
  [103.841, 1.243],
  [103.848, 1.249],
  [103.839, 1.256],
  [103.824, 1.258],
];

/** Jurong Island silhouette [lng, lat]. */
export const JURONG_ISLAND: readonly [number, number][] = [
  [103.666, 1.269],
  [103.686, 1.253],
  [103.714, 1.256],
  [103.732, 1.273],
  [103.721, 1.289],
  [103.694, 1.288],
  [103.672, 1.281],
];

/** Pulau Ubin silhouette [lng, lat] in the northeast Straits of Johor. */
export const PULAU_UBIN_ISLAND: readonly [number, number][] = [
  [103.930, 1.409],
  [103.956, 1.404],
  [103.992, 1.408],
  [103.996, 1.415],
  [103.970, 1.421],
  [103.942, 1.418],
];

/** Singapore HDB towns & residential estates positioned across the island. */
export const SINGAPORE_TOWNS: readonly HdbTown[] = [
  { id: 'tiong-bahru', name: 'Tiong Bahru', region: 'Central', lat: 1.2862, lng: 103.8270 },
  { id: 'toa-payoh', name: 'Toa Payoh', region: 'Central', lat: 1.3343, lng: 103.8563 },
  { id: 'bedok', name: 'Bedok', region: 'East', lat: 1.3236, lng: 103.9273 },
  { id: 'tampines', name: 'Tampines', region: 'East', lat: 1.3496, lng: 103.9568 },
  { id: 'ang-mo-kio', name: 'Ang Mo Kio', region: 'North-East', lat: 1.3691, lng: 103.8454 },
  { id: 'jurong-east', name: 'Jurong East', region: 'West', lat: 1.3329, lng: 103.7436 },
  { id: 'bukit-merah', name: 'Bukit Merah', region: 'Central', lat: 1.2819, lng: 103.8165 },
  { id: 'yishun', name: 'Yishun', region: 'North', lat: 1.4240, lng: 103.8354 },
  { id: 'queenstown', name: 'Queenstown', region: 'Central', lat: 1.2980, lng: 103.7960 },
  { id: 'clementi', name: 'Clementi', region: 'West', lat: 1.3162, lng: 103.7649 },
  { id: 'bishan', name: 'Bishan', region: 'Central', lat: 1.3526, lng: 103.8485 },
  { id: 'pasir-ris', name: 'Pasir Ris', region: 'East', lat: 1.3721, lng: 103.9474 },
  { id: 'punggol', name: 'Punggol', region: 'North-East', lat: 1.4015, lng: 103.9045 },
  { id: 'woodlands', name: 'Woodlands', region: 'North', lat: 1.4340, lng: 103.7890 },
  { id: 'bukit-batok', name: 'Bukit Batok', region: 'West', lat: 1.3590, lng: 103.7530 },
  { id: 'serangoon', name: 'Serangoon', region: 'North-East', lat: 1.3554, lng: 103.8760 },
];

export const AAC_HUBS: readonly AacHub[] = [
  {
    id: 'toapayoh',
    name: 'Toa Payoh Active Ageing Centre',
    townName: 'Toa Payoh',
    lat: 1.3343,
    lng: 103.8563,
  },
  {
    id: 'tampines',
    name: 'Tampines Silver Care AAC',
    townName: 'Tampines',
    lat: 1.3496,
    lng: 103.9568,
  },
  {
    id: 'tiongbahru',
    name: 'Tiong Bahru Community Care AAC',
    townName: 'Tiong Bahru',
    lat: 1.2862,
    lng: 103.8270,
  },
];

/** Converts WGS84 (lat, lng) into 3D scene coordinates on the horizontal XZ plane (North = -Z, East = +X). */
export function geoToWorld(lat: number, lng: number, elevation = ISLAND_SURFACE_Y): WorldPoint {
  const cosLat = Math.cos((SG_CENTER.lat * Math.PI) / 180);
  return {
    x: (lng - SG_CENTER.lng) * SG_MAP_SCALE * cosLat,
    y: elevation,
    z: -(lat - SG_CENTER.lat) * SG_MAP_SCALE,
  };
}

/** Converts a [lng, lat] vertex into 2D THREE.Shape coordinates that map onto geoToWorld after rotation.x = -PI/2. */
export function geoToShapePoint(lng: number, lat: number): [number, number] {
  const world = geoToWorld(lat, lng, 0);
  return [world.x, -world.z];
}

/** Resolves the active AAC hub for the "Little Red Dot" crimson beacon on the map. */
export function resolveAacHub(orgName?: string | null, orgId?: string | null): AacHub {
  const needle = `${orgName ?? ''} ${orgId ?? ''}`.toLowerCase();
  if (needle.includes('tiong') || needle.includes('bahru')) return AAC_HUBS[2]!;
  if (needle.includes('tampines')) return AAC_HUBS[1]!;
  if (needle.includes('toa') || needle.includes('payoh')) return AAC_HUBS[0]!;
  return {
    id: orgId ?? 'kopichat-aac',
    name: orgName?.trim() || 'Toa Payoh Active Ageing Centre',
    townName: 'Toa Payoh',
    lat: 1.3343,
    lng: 103.8563,
  };
}

function stableHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Preferred spread order per AAC so that seniors fan out visibly across Singapore's
 * iconic HDB towns (starting near the AAC's primary estate and never colliding).
 */
const TOWN_SPREAD_BY_HUB: Record<string, readonly string[]> = {
  tiongbahru: [
    'tiong-bahru',
    'toa-payoh',
    'bedok',
    'jurong-east',
    'ang-mo-kio',
    'tampines',
    'yishun',
    'bukit-merah',
    'queenstown',
    'clementi',
    'punggol',
    'woodlands',
  ],
  toapayoh: [
    'toa-payoh',
    'ang-mo-kio',
    'tiong-bahru',
    'bedok',
    'jurong-east',
    'yishun',
    'tampines',
    'bishan',
    'clementi',
    'bukit-merah',
    'punggol',
    'pasir-ris',
  ],
  tampines: [
    'tampines',
    'bedok',
    'pasir-ris',
    'toa-payoh',
    'punggol',
    'tiong-bahru',
    'ang-mo-kio',
    'jurong-east',
    'yishun',
    'serangoon',
    'clementi',
    'bukit-batok',
  ],
};

/**
 * Deterministically maps triage queue cases onto distinct HDB towns on Singapore's 3D island.
 * Guarantees non-overlapping world positions even when multiple cases exist in the same town.
 */
export function placeQueueItemsOnSingapore(
  items: readonly QueueItem[],
  orgName?: string | null,
  orgId?: string | null,
): PlacedSeniorMarker[] {
  const hub = resolveAacHub(orgName, orgId);
  const aacLabel = orgName?.trim() || hub.name;
  const townMap = new Map(SINGAPORE_TOWNS.map((t) => [t.id, t]));
  const preferredOrder = (TOWN_SPREAD_BY_HUB[hub.id] ?? SINGAPORE_TOWNS.map((t) => t.id))
    .map((id) => townMap.get(id))
    .filter((t): t is HdbTown => Boolean(t));
  const fullOrder: HdbTown[] = [
    ...preferredOrder,
    ...SINGAPORE_TOWNS.filter((t) => !preferredOrder.some((p) => p.id === t.id)),
  ];

  // Track occupancy per town so overflows spiral gently around the estate without overlapping.
  const townCounts = new Map<string, number>();

  return items.map((item, index) => {
    // Check if householdNotes already mentions a known Singapore HDB town.
    const notesLower = (item.householdNotes ?? '').toLowerCase();
    const matchedTown = SINGAPORE_TOWNS.find((t) => notesLower.includes(t.name.toLowerCase()));
    const town = matchedTown ?? fullOrder[index % fullOrder.length]!;
    const slot = townCounts.get(town.id) ?? 0;
    townCounts.set(town.id, slot + 1);

    let lat = town.lat;
    let lng = town.lng;
    if (slot > 0) {
      const angle = (slot * 2.39996 + (stableHash(item.caseId) % 360) * (Math.PI / 180));
      const radiusDeg = 0.012 + Math.floor((slot - 1) / 4) * 0.008;
      lat += Math.sin(angle) * radiusDeg * 0.72;
      lng += Math.cos(angle) * radiusDeg;
    }

    return {
      item,
      town,
      aacName: aacLabel,
      lat,
      lng,
      world: geoToWorld(lat, lng, ISLAND_SURFACE_Y),
    };
  });
}

/** Default isometric-inspired perspective camera (~41° pitch) framing all of Singapore cleanly in a half-height canvas. */
export const DEFAULT_CAMERA_POSE: CameraPose = {
  position: [0.3, 8.3, 9.5],
  target: [0.05, 0.12, 0.08],
};

/** Computes a close neighborhood fly-in pose centered on a selected senior's world anchor. */
export function computeFocusCameraPose(world: WorldPoint): CameraPose {
  return {
    position: [world.x + 0.55, world.y + 2.35, world.z + 2.85],
    target: [world.x, world.y + 0.18, world.z],
  };
}

/** Cubic ease-out curve for smooth 0–650ms camera fly-in & reset transitions. */
export function easeOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return 1 - (1 - clamped) ** 3;
}

export function lerpCameraPose(from: CameraPose, to: CameraPose, t: number): CameraPose {
  const k = easeOutCubic(t);
  return {
    position: [
      from.position[0] + (to.position[0] - from.position[0]) * k,
      from.position[1] + (to.position[1] - from.position[1]) * k,
      from.position[2] + (to.position[2] - from.position[2]) * k,
    ],
    target: [
      from.target[0] + (to.target[0] - from.target[0]) * k,
      from.target[1] + (to.target[1] - from.target[1]) * k,
      from.target[2] + (to.target[2] - from.target[2]) * k,
    ],
  };
}
