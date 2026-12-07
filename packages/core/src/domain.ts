import type { PainGuidance } from './bodyPain.js';
import type { SilencePattern } from './silenceSignal.js';
import type { SpeechMetricShift } from './speechBaseline.js';
import type { TriageLevel } from './triageLevel.js';

/**
 * KopiChat's five daily check-in impact areas:
 * - I1: Acute symptoms (immediate action / 995 & live bridge)
 * - I2: Nutrition & hydration tracking
 * - I3: Personalised speech & cognitive baseline
 * - I4: Silence as a signal
 * - I5: Body pain & aches (gentle exercises or doctor / polyclinic referral)
 */
export const IMPACT_IDS = ['I1', 'I2', 'I3', 'I4', 'I5'] as const;
export type ImpactId = (typeof IMPACT_IDS)[number];

/** MVP operates in Singapore English (with Singlish comprehension). */
export type Locale = 'en';

export interface Evidence {
  callId: string;
  quote: string;
  /** Offset of the utterance within the call recording. */
  startMs?: number;
  endMs?: number;
}

export interface Detection {
  residentId: string;
  rule: ImpactId;
  urgency: TriageLevel;
  /** 0..1 */
  confidence: number;
  summary: string;
  evidence: Evidence[];
  detectedAt: string;
  /** I2: consecutive days with poor food intake. */
  poorIntakeDays?: number;
  /** I3: composite change magnitude (adverse z-score). */
  changeMagnitude?: number;
  trend?: Trend;
  /**
   * I3: call where the speech shift was measured, contributing metrics, and recent call IDs
   * (oldest first) averaged to detect the shift.
   */
  speechChange?: { callId: string; contributors: SpeechMetricShift[]; recentCallIds?: string[] };
  /** I4: which silence pattern occurred during the call. */
  noResponse?: SilencePattern;
  /** I5: number of recent days reporting body pain or aches. */
  painDays?: number;
  /** I5: reported body region (e.g. knee, lower back, shoulder). */
  painArea?: string;
  /** I5: non-diagnostic care path — gentle mobility exercises vs connecting with a GP/polyclinic. */
  painGuidance?: PainGuidance;
}

export type Trend = 'improving' | 'stable' | 'worsening';

export interface VulnerabilityProfile {
  livesAlone: boolean;
  hasCloseSupporter: boolean;
  needsCare: boolean;
  chronicConditions: string[];
}

export type CaseStatus = 'open' | 'in_progress' | 'closed';

/**
 * Carrier or telephony status reported after accepting an SMS or voice alert.
 */
export type DeliveryStatus =
  | 'queued'
  | 'sending'
  | 'sent'
  | 'ringing'
  | 'delivered'
  | 'answered'
  | 'undelivered'
  | 'failed'
  | 'no_answer'
  | 'busy'
  | 'canceled';

export interface DeliveryReport {
  status: DeliveryStatus;
  /** Provider error code, e.g. Twilio 30007. */
  errorCode?: string;
  at: string;
}

export interface NotificationRecord {
  recipient: 'staff' | 'family';
  channel: ContactChannel;
  address: string;
  sentAt: string;
  /** Absent for channels without delivery callbacks (email, push) and prior to first callback. */
  delivery?: DeliveryReport;
}

export interface Case {
  id: string;
  residentId: string;
  rule: ImpactId;
  /** Latest triage level computed automatically from detections. */
  autoUrgency: TriageLevel;
  /** Manual override set by AAC care staff; cleared if a newer signal escalates above it. */
  staffUrgency?: TriageLevel;
  status: CaseStatus;
  detections: Detection[];
  firstDetectedAt: string;
  updatedAt: string;
  notifications: NotificationRecord[];
}

export type ContactChannel = 'sms' | 'email' | 'push' | 'voice';

export interface Contact {
  name: string;
  sms?: string;
  email?: string;
  /** FCM registration tokens. */
  pushTokens?: string[];
  /** Phone number for automated voice alerts. */
  voice?: string;
}
