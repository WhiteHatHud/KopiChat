import type { CSSProperties } from 'react';

export type SeniorGender = 'female' | 'male';
export type SeniorHeritage = 'chinese' | 'malay' | 'indian';

export interface SeniorPersona {
  gender: SeniorGender;
  heritage: SeniorHeritage;
  hasSpectacles: boolean;
  hasBun: boolean;
  hasTudung: boolean;
  hasMoustache: boolean;
  skinFill: string;
  skinShadow: string;
  hairFill: string;
  hairHighlight: string;
  topFill: string;
  topAccent: string;
  backdropFill: string;
}

export interface SeniorAvatarSvgProps {
  name: string;
  gender?: SeniorGender;
  ethnicity?: SeniorHeritage;
  urgencyLevel?: string;
  withCane?: boolean;
  isSeated?: boolean;
  size?: number;
  className?: string;
  style?: CSSProperties;
}

const FEMALE_TOKENS = /\b(mdm\.?|madam|mrs\.?|ms\.?|auntie|makcik|siti|aminah|halimah|kavitha|devi|meera|siew|mei|sok|swee|ah moi|bee choo|aishah|nurul|priya)\b/i;
const MALE_TOKENS = /\b(mr\.?|uncle|pakcik|rajendran|ismail|yusof|muthu|krishnan|kwee|boon|teck|heng|faizal|jian|marcus|darren)\b/i;
const MALAY_TOKENS = /\b(siti|aminah|halimah|ahmad|ismail|yusof|makcik|pakcik|nurul|huda|faizal|rahman|aishah|salleh|binte|bin)\b/i;
const INDIAN_TOKENS = /\b(rajendran|pillai|kavitha|devi|muthu|krishnan|priya|nair|meera|subramaniam|menon|kumar|lakshmi|sharma|raj)\b/i;

function nameHash(name: string): number {
  let h = 5381;
  for (let i = 0; i < name.length; i++) {
    h = (Math.imul(h, 33) ^ name.charCodeAt(i)) >>> 0;
  }
  return h;
}

const TOP_SWATCHES: readonly { fill: string; accent: string; bg: string }[] = [
  { fill: '#5B8A72', accent: '#E9DFC8', bg: '#F4EFE4' }, // Sage batik
  { fill: '#C87D55', accent: '#F7E7CE', bg: '#F8EFE6' }, // Warm terracotta linen
  { fill: '#5E7C94', accent: '#DCE8F0', bg: '#EEF2F4' }, // Peranakan slate blue
  { fill: '#9C6B7E', accent: '#F2DCE5', bg: '#F5ECF0' }, // Dusty orchid pastel
  { fill: '#8B7B4B', accent: '#F2E8C9', bg: '#F5F0E2' }, // Warm ochre woven
  { fill: '#4A7368', accent: '#D5E8E1', bg: '#ECF3F0' }, // Kopi jade pastel
];

/** Derives a respectful, culturally authentic Singaporean senior portrait recipe from profile cues. */
export function inferSeniorPersona(
  name: string,
  overrides?: { gender?: SeniorGender; ethnicity?: SeniorHeritage },
): SeniorPersona {
  const hash = nameHash(name.trim() || 'Senior');
  const gender: SeniorGender =
    overrides?.gender ??
    (FEMALE_TOKENS.test(name) ? 'female' : MALE_TOKENS.test(name) ? 'male' : hash % 2 === 0 ? 'female' : 'male');

  const heritage: SeniorHeritage =
    overrides?.ethnicity ??
    (MALAY_TOKENS.test(name) ? 'malay' : INDIAN_TOKENS.test(name) ? 'indian' : 'chinese');

  const swatch = TOP_SWATCHES[hash % TOP_SWATCHES.length]!;

  const skin =
    heritage === 'indian'
      ? { fill: '#B67B56', shadow: '#9B6342' }
      : heritage === 'malay'
        ? { fill: '#D5A27C', shadow: '#BC8863' }
        : { fill: '#ECC4A6', shadow: '#D8A989' };

  const hair =
    hash % 3 === 0
      ? { fill: '#D6D4CF', highlight: '#ECEBE7' }
      : { fill: '#8E8E92', highlight: '#C9C8C4' };

  // Classic Singapore senior styling: neat bun for Chinese/Indian ladies, graceful tudung for Malay ladies,
  // parted silver hair & gentle spectacles for gentlemen like Mr Heng Kwee Chuan.
  const hasTudung = gender === 'female' && heritage === 'malay';
  const hasBun = gender === 'female' && !hasTudung;
  const hasSpectacles = name.toLowerCase().includes('heng') || name.toLowerCase().includes('rajendran') || hash % 2 === 0;
  const hasMoustache = gender === 'male' && (heritage === 'indian' || heritage === 'malay' || hash % 3 === 1);

  return {
    gender,
    heritage,
    hasSpectacles,
    hasBun,
    hasTudung,
    hasMoustache,
    skinFill: skin.fill,
    skinShadow: skin.shadow,
    hairFill: hair.fill,
    hairHighlight: hair.highlight,
    topFill: swatch.fill,
    topAccent: swatch.accent,
    backdropFill: swatch.bg,
  };
}

export function SeniorAvatarSvg({
  name,
  gender,
  ethnicity,
  urgencyLevel,
  withCane = false,
  isSeated = false,
  size = 48,
  className,
  style,
}: SeniorAvatarSvgProps) {
  const persona = inferSeniorPersona(name, {
    ...(gender ? { gender } : {}),
    ...(ethnicity ? { ethnicity } : {}),
  });
  const clipId = `sg-avatar-clip-${nameHash(`${name}-${size}`)}`;
  const concerned = urgencyLevel === 'emergency' || urgencyLevel === 'urgent';
  const shoulderY = isSeated ? 51 : 49;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      style={style}
      role="img"
      aria-label={`Portrait of ${name}`}
    >
      <defs>
        <clipPath id={clipId}>
          <circle cx="32" cy="32" r="31" />
        </clipPath>
      </defs>

      <g clipPath={`url(#${clipId})`}>
        {/* Warm editorial portrait backdrop */}
        <circle cx="32" cy="32" r="32" fill={persona.backdropFill} />
        <circle cx="32" cy="56" r="26" fill={persona.topAccent} opacity="0.45" />

        {/* Back hair / neat bun behind head */}
        {persona.hasBun && (
          <>
            <circle cx="32" cy="11.5" r="7.5" fill={persona.hairFill} />
            <path d="M26.5 11.5C28 9.2 36 9.2 37.5 11.5" stroke={persona.hairHighlight} strokeWidth="1.4" strokeLinecap="round" />
            {/* Hairpin accent */}
            <circle cx="37.2" cy="12.5" r="1.4" fill="#D97724" />
          </>
        )}

        {/* Tudung / headscarf back drape for Malay female seniors */}
        {persona.hasTudung && (
          <path
            d="M14 34C14 19.5 21.5 12 32 12C42.5 12 50 19.5 50 34L52 58H12L14 34Z"
            fill={persona.topFill}
          />
        )}

        {/* Shoulders & HDB pastel/batik top */}
        <path
          d={`M11 64C12.5 ${shoulderY} 21 44 32 44C43 44 51.5 ${shoulderY} 53 64Z`}
          fill={persona.topFill}
        />

        {/* Subtle batik / floral collar trim */}
        <path
          d="M23 45.2C26.5 49.5 37.5 49.5 41 45.2"
          stroke={persona.topAccent}
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        <circle cx="26.5" cy="53" r="1.4" fill={persona.topAccent} opacity="0.8" />
        <circle cx="32" cy="55.5" r="1.5" fill={persona.topAccent} opacity="0.85" />
        <circle cx="37.5" cy="53" r="1.4" fill={persona.topAccent} opacity="0.8" />
        {persona.gender === 'male' && (
          <path d="M32 48V59" stroke={persona.topAccent} strokeWidth="1.4" strokeLinecap="round" opacity="0.8" />
        )}

        {/* Neck */}
        <rect x="27.5" y="37" width="9" height="9" rx="4.5" fill={persona.skinShadow} />

        {/* Ears (hidden if wearing tudung) */}
        {!persona.hasTudung && (
          <>
            <circle cx="19.5" cy="30" r="3.1" fill={persona.skinShadow} />
            <circle cx="44.5" cy="30" r="3.1" fill={persona.skinShadow} />
          </>
        )}

        {/* Face */}
        <path
          d="M20.5 28.5C20.5 21 25.2 16.5 32 16.5C38.8 16.5 43.5 21 43.5 28.5C43.5 36.2 38.4 42.2 32 42.2C25.6 42.2 20.5 36.2 20.5 28.5Z"
          fill={persona.skinFill}
        />

        {/* Gentle warm cheeks */}
        <ellipse cx="24.8" cy="33.2" rx="2.7" ry="1.6" fill="#D97B6C" opacity="0.28" />
        <ellipse cx="39.2" cy="33.2" rx="2.7" ry="1.6" fill="#D97B6C" opacity="0.28" />

        {/* Front hair styling */}
        {persona.hasTudung ? (
          <>
            <path
              d="M19.2 30C19.2 20.5 24.4 14.5 32 14.5C39.6 14.5 44.8 20.5 44.8 30C44.8 24 40 19.2 32 19.2C24 19.2 19.2 24 19.2 30Z"
              fill={persona.topAccent}
            />
            <path
              d="M19.5 32.5C21.8 41.5 27.5 46 32 46C36.5 46 42.2 41.5 44.5 32.5"
              stroke={persona.topAccent}
              strokeWidth="2.2"
              strokeLinecap="round"
            />
          </>
        ) : persona.gender === 'female' ? (
          <>
            <path
              d="M19.2 29.5C19.2 20 24.5 14.2 32 14.2C39.5 14.2 44.8 20 44.8 29.5C44 23.2 39.2 20.2 32 20.2C24.8 20.2 20 23.2 19.2 29.5Z"
              fill={persona.hairFill}
            />
            <path d="M23.5 19.2C27.5 17 34.5 17 39.5 19.5" stroke={persona.hairHighlight} strokeWidth="1.5" strokeLinecap="round" />
          </>
        ) : (
          <>
            {/* Parted silver hair for gentlemen */}
            <path
              d="M19.6 28C19.6 19.8 24.6 14.6 32 14.6C39.4 14.6 44.4 19.8 44.4 28C43.2 22.8 39.5 19.6 34.2 19.6C30 19.6 27.8 21.8 25.5 22.2C22.8 22.7 20.6 25 19.6 28Z"
              fill={persona.hairFill}
            />
            <path d="M24.5 18.8C28.8 16.8 35.5 17 39.8 19.5" stroke={persona.hairHighlight} strokeWidth="1.5" strokeLinecap="round" />
          </>
        )}

        {/* Delicate pottu / bindi accent for Indian aunties */}
        {persona.gender === 'female' && persona.heritage === 'indian' && (
          <circle cx="32" cy="24.5" r="1.2" fill="#B63A36" />
        )}

        {/* Soft brows */}
        <path d="M24.6 26.2C25.8 25.3 27.6 25.2 29 25.9" stroke="#625C54" strokeWidth="1.25" strokeLinecap="round" />
        <path d="M35 25.9C36.4 25.2 38.2 25.3 39.4 26.2" stroke="#625C54" strokeWidth="1.25" strokeLinecap="round" />

        {/* Expressive gentle eyes */}
        <circle cx="27" cy="29.4" r="1.45" fill="#2A2622" />
        <circle cx="37" cy="29.4" r="1.45" fill="#2A2622" />
        <circle cx="27.5" cy="28.9" r="0.45" fill="#FFFFFF" />
        <circle cx="37.5" cy="28.9" r="0.45" fill="#FFFFFF" />

        {/* Rounded spectacles */}
        {persona.hasSpectacles && (
          <g stroke="#5C4E3E" strokeWidth="1.25">
            <circle cx="26.8" cy="29.6" r="3.9" fill="#FFFFFF" fillOpacity="0.16" />
            <circle cx="37.2" cy="29.6" r="3.9" fill="#FFFFFF" fillOpacity="0.16" />
            <path d="M30.7 29.5H33.3" strokeLinecap="round" />
            <path d="M20.6 28.9L22.9 29.4" strokeLinecap="round" />
            <path d="M41.1 29.4L43.4 28.9" strokeLinecap="round" />
          </g>
        )}

        {/* Gentle nose */}
        <path d="M32 30.2V33.1C32 33.6 31.4 34 30.8 33.9" stroke={persona.skinShadow} strokeWidth="1.2" strokeLinecap="round" />

        {/* Silver moustache for gentlemen */}
        {persona.hasMoustache && (
          <path
            d="M27.6 35.6C29.4 34.4 31 34.8 32 35.4C33 34.8 34.6 34.4 36.4 35.6"
            stroke={persona.hairFill}
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        )}

        {/* Gentle expression: warm calm smile or attentive thoughtful mouth for urgent alerts */}
        {concerned ? (
          <path d="M29.2 37.4C30.8 36.8 33.2 36.8 34.8 37.4" stroke="#7A4C3E" strokeWidth="1.4" strokeLinecap="round" />
        ) : (
          <path d="M28.5 36.6C30.2 38.4 33.8 38.4 35.5 36.6" stroke="#7A4C3E" strokeWidth="1.45" strokeLinecap="round" />
        )}

        {/* Optional walking cane detail for mobility / I5 leg-knee cases */}
        {withCane && (
          <g transform="translate(46, 42)">
            <path
              d="M4 18V5C4 2.5 8 2.5 8 5"
              stroke="#5A3E2B"
              strokeWidth="2.2"
              strokeLinecap="round"
              fill="none"
            />
          </g>
        )}
      </g>
    </svg>
  );
}
