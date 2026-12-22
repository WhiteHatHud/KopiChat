export type ImpactId = 'I1' | 'I2' | 'I3' | 'I4' | 'I5';
export type RuleId = ImpactId;

export type BodyPainArea =
  | 'knee'
  | 'back'
  | 'shoulder'
  | 'neck'
  | 'joint'
  | 'leg'
  | 'hip'
  | 'foot'
  | 'arm'
  | 'general_body';

export type PainSeverity = 'none' | 'mild' | 'moderate' | 'severe';
export type PainGuidance = 'gentle_exercises' | 'connect_doctor';

export interface PainObservation {
  date: string;
  severity: PainSeverity;
  area?: BodyPainArea;
  limitsDailyActivity?: boolean;
  reportedPainDays?: number;
}

export interface CaseAssignment {
  uid: string;
  name: string;
  claimedAt: string;
}

export interface QueueItem {
  caseId: string;
  residentId: string;
  residentName: string;
  residentPortrait?: Portrait | null;
  rule: ImpactId | string;
  urgency: string;
  urgencyLabel: string;
  urgencyMeaning: string;
  summary: string;
  reason: string;
  score: number;
  detectedAt: string;
  status: string;
  statusLabel: string;
  assignment?: CaseAssignment | null;
  notifications: NotificationItem[];
  residentFacts?: string[];
  householdNotes?: string | null;
  synthetic?: boolean;
  /** I5 body pain metadata when present on the case. */
  painArea?: string | null;
  painDays?: number | null;
  painGuidance?: PainGuidance | null;
  painGuidanceLabel?: string | null;
  /** The senior's nine-indicator inputs. Missing from servers older than the indicator bar. */
  signals?: ResidentSignals;
}

/**
 * I3's latest reading of how the senior speaks against their usual range: `slight_change` is its
 * `watch`, `clear_change` its `action`, `no_baseline` while the usual range is still being collected
 * and `insufficient_recent` when too few recent calls were usable to compare.
 */
export type SpeechStatus = 'usual' | 'slight_change' | 'clear_change' | 'no_baseline' | 'insufficient_recent';

/** Whether check-in calls are getting through, for the "Last reached" chip and the Calls indicator. */
export interface ReachSummary {
  /** The latest call that connected and in which the senior spoke; null when none in the lookback. */
  lastReachedAt: string | null;
  /** Consecutive senior-local days, back from today, whose check-in was due and did not connect. */
  missedDays: number;
  /** The most recent missed check-in failed on KopiChat's side, so nothing is known about them. */
  ourFault: boolean;
}

/** Inputs for the nine indicators. Any missing field reads as "no data", never as good. */
export interface ResidentSignals {
  /** Start of the latest connected call `domains` comes from; null when no call connected in the lookback. */
  latestCallAt?: string | null;
  /** That call's six domains; null when it was analysed before tags existed. */
  domains?: DomainStates | null;
  speech?: SpeechStatus;
  reach?: ReachSummary;
  /** Calls in the incomplete-analyses window whose analysis did not finish, as `/api/incomplete-analyses` counts them. */
  unchecked?: number;
}

export interface UrgencyLegendItem {
  urgency: string;
  label: string;
  action: string;
  meaning?: string;
}

/** A senior nobody has spoken to. */
export interface UnreachedResident {
  residentId: string;
  residentName: string;
  localDate: string;
  reason: string;
  reasonLabel: string;
  meaning: string;
  attempts: number;
  at: string;
  ourFault: boolean;
  lastReachedAt: string | null;
  tried: string;
  /** As `ReachSummary.missedDays`. Missing from servers older than the no-call ladder. */
  missedDays?: number;
}

/**
 * A call whose analysis did not finish. Not a finding and not ranked: it says what has
 * not been checked, so it is never read as a call in which nothing was wrong.
 */
export interface IncompleteAnalysis {
  residentId: string;
  residentName: string;
  callId: string;
  startedAt: string;
  localDate: string;
  parts: ('review' | 'voice')[];
  reasons: string[];
  notChecked: string;
  checked: string;
  reanalysisRequested: boolean;
  mediaExpired?: true;
}

export interface IncompleteAnalyses {
  items: IncompleteAnalysis[];
  note: string | null;
}

export interface Queue {
  items: QueueItem[];
  legend: UrgencyLegendItem[];
  summary?: { needsAttention: number; monitor: number; residents: number };
  unreached?: { items: UnreachedResident[]; note: string | null };
  incomplete?: IncompleteAnalyses;
}

/** Sent only while the AI budget has stopped check-in calls; null otherwise. */
export interface SpendNotice {
  month: string;
  paused: true;
  note: string;
}

export interface NotificationItem {
  recipient: string;
  channel: string;
  sentAt: string;
  delivery?: { status: string; errorCode?: string; at: string };
}

export interface DomainStatus {
  domain: string;
  label: string;
  answered: number;
  of: number;
  flagged: number;
  /** Numbered functional-check items KopiChat cannot ask by phone (such as item 12, BMI). */
  missing: number[];
  /** Flagged items the domain's criterion needs. Zero means the domain has no separate threshold. */
  criterion?: number;
  /** Null when the answers cannot settle the domain's criterion either way. */
  meets: boolean | null;
}

export interface InstrumentScore {
  instrument: string;
  score: number;
  answered: number;
  of: number;
  /** How many of the instrument's items can be asked by telephone. Fewer than `of` keeps it unread. */
  askable?: number;
  /** The instrument's published threshold. */
  cutoff?: number;
  positive: boolean | null;
}

/** What the functional check-in questions add up to. */
export interface Screening {
  asOf: string;
  domains: DomainStatus[];
  overall: { answered: number; of: number; flagged: number; meets: boolean | null };
  instruments: InstrumentScore[];
  loneliness: { status: string; summary: string };
  shareMood: boolean;
}

/** A text the senior asked for by phone, held until AAC staff or next-of-kin agree to it. */
export interface ContactRequest {
  id: string;
  residentId: string;
  residentName: string;
  requestedFor: string;
  number: string;
  body: string;
  requestedAt: string;
}

export interface CallMedia {
  expired: boolean;
  expiresAt: string | null;
}

export interface Evidence {
  callId: string;
  quote: string;
  startMs?: number;
  endMs?: number;
  audioUrl?: string | null;
  recordingAvailable?: boolean;
  media?: CallMedia;
}

export interface CaseDetail {
  case: {
    id: string;
    rule: ImpactId | string;
    ruleName: string;
    urgency: string;
    urgencyLabel: string;
    urgencyMeaning: string;
    autoUrgency: string;
    staffUrgency: string | null;
    staffScoreOffset: number;
    status: string;
    statusLabel: string;
    assignment?: CaseAssignment | null;
    reason: string;
    score: number;
    firstDetectedAt: string;
    updatedAt: string;
    notifications: (NotificationItem & { address: string })[];
    outcome: { anomalyConfirmed: boolean; note?: string } | null;
    painArea?: string | null;
    painDays?: number | null;
    painGuidance?: PainGuidance | null;
    painGuidanceLabel?: string | null;
  };
  /** The senior's other open cases, most urgent first. */
  otherOpenCases?: {
    id: string;
    rule?: ImpactId | string;
    ruleName: string;
    urgency: string;
    urgencyLabel: string;
    urgencyMeaning: string;
    summary: string;
    statusLabel: string;
    firstDetectedAt: string;
    painArea?: string | null;
    painDays?: number | null;
    painGuidance?: PainGuidance | null;
    painGuidanceLabel?: string | null;
  }[];
  resident: {
    id: string;
    name: string;
    preferredName: string;
    portrait?: Portrait | null;
    phone: string;
    vulnerability: { livesAlone: boolean; hasCloseSupporter: boolean; needsCare: boolean; chronicConditions: string[] };
    householdNotes: string | null;
    facts?: string[];
    staff?: { name: string; phone: string; email: string | null };
    synthetic: boolean;
    callable?: boolean;
    signals?: ResidentSignals;
  };
  detections: {
    summary: string;
    detectedAt: string;
    evidence: Evidence[];
    noResponse?: 'silent_after_greeting' | 'stopped_responding';
    painArea?: string;
    painDays?: number;
    painGuidance?: PainGuidance;
    painGuidanceLabel?: string;
  }[];
  calls: {
    id: string;
    startedAt: string;
    status: string;
    reach?: 'reached' | 'missed' | 'service_fault' | 'pending';
    trigger?: 'staff' | null;
    requestedBy?: string | null;
    durationSec: number | null;
    summary: { health: string; meals: string; topics: string[] } | null;
    pain?: PainObservation | null;
    wellbeing?: StaffWellbeing | null;
    hasTranscript?: boolean;
    recordingAvailable?: boolean;
    media?: CallMedia;
    transcript?: { speaker: 'resident' | 'agent'; text: string; startMs: number; endMs: number }[];
  }[];
  speechTrend: SpeechPoint[];
  speechBaseline?: SpeechBaseline | null;
  /** I3 cases only; null for other impact areas. */
  speechComparison?: SpeechComparison | null;
  screening?: Screening;
  followUps?: FollowUpItem[];
  followUpOptions?: { id: string; label: string }[];
  followUpState?: 'available' | 'open' | 'closed' | 'emergency' | 'disabled';
  events: { at: string; actorUid: string; type: string; reason?: string; from?: string | number | null; to?: string | number | null }[];
  statusOptions: { value: string; label: string }[];
  urgencyOptions: { value: string; label: string; meaning: string }[];
}

export type FollowUpStatus = 'proposed' | 'approved' | 'asked' | 'answered' | 'unconfirmed' | 'discarded';

/** Staff only: a question KopiChat is asked to weave into the senior's next daily call. */
export interface FollowUpItem {
  id: string;
  topics: { id: string; label: string }[];
  question: string;
  summary: string;
  status: FollowUpStatus;
  statusLabel: string;
  createdAt: string;
  createdBy: string;
  approvedAt: string | null;
  approvedBy: string | null;
  attemptsLeft: number;
  discardable: boolean;
  askedAt: string | null;
  result: {
    at: string;
    outcome: 'answered' | 'no_answer' | 'not_reached' | 'not_reviewed';
    text: string;
    quote: string | null;
    callId: string | null;
    startMs: number | null;
    endMs: number | null;
    callAt: string | null;
    recordingAvailable: boolean;
    media: CallMedia;
  } | null;
}

export interface StaffTag extends TagLabel {
  audience: 'family' | 'family_with_consent' | 'staff';
  turn: number;
  basis: 'said' | 'inferred';
  confidence: number;
  /** The senior's words in the cited turn. */
  quote: string | null;
}

export interface StaffWellbeing {
  headline: string | null;
  domains: Record<string, DomainState>;
  tags: StaffTag[];
}

export interface SpeechPoint {
  callId: string;
  at: string;
  features: Record<string, number | null>;
  usable?: boolean;
  exclusionReasons?: string[];
  measuredFrom?: 'audio' | 'transcript' | 'text_only';
}

export interface UsualRange {
  mean: number;
  low: number;
  high: number;
  n: number;
}

export interface SpeechBaseline {
  from: string;
  to: string;
  callCount: number;
  ranges: Record<string, { audio?: UsualRange; transcript?: UsualRange } | undefined>;
}

/** One answer to a set check-in question, with its offset in the recording. */
export interface ComparedAnswer {
  callId: string;
  at: string;
  answer: string;
  quote: string;
  startMs: number;
  endMs: number;
  /** How long the senior took to start answering once KopiChat finished; null if they began earlier. */
  responseMs?: number | null;
  repairs?: { kind: 'filler' | 'repetition' | 'false_start' | 'correction'; quote: string }[];
}

export interface SpeechComparison {
  callId: string | null;
  at: string | null;
  changes: { feature: string; label: string; baselineMean: number; recentMean: number }[];
  averagedOver: number | null;
  recentCalls: number;
  recentRecordings: number;
  usualCalls: number;
  usualRecordings: number;
  questions: { itemId: string; question: string; usual: ComparedAnswer; usualFromBaseline: boolean; recent: ComparedAnswer }[];
  message: string | null;
}

export type DomainState = 'good' | 'mixed' | 'concern' | 'unmentioned';
export type LifeDomain = 'body' | 'food' | 'sleep' | 'mood' | 'social' | 'activity';
export type DomainStates = Record<LifeDomain, DomainState>;

export interface TagLabel {
  id: string;
  label: string;
  domain: string;
  polarity: 'positive' | 'concern';
}

export interface TagTrend extends TagLabel {
  last: number;
  previous: number;
  lastCalls: number;
  previousCalls: number;
  direction: 'more' | 'less' | 'same' | null;
}

export interface FamilyGlance {
  shareMood?: boolean;
  latest: { startedAt: string; headline: string | null; domains: DomainStates | null } | null;
  /** Oldest first, one per senior-local day; `domains` is null when no call connected that day. */
  days: { date: string; tagged: boolean; domains: DomainStates | null }[];
  trends: TagTrend[];
}

export interface FamilyDashboard {
  resident: { id: string; name: string; portrait?: Portrait | null };
  timeZone?: string;
  today?: {
    status: 'talked' | 'before_call' | 'waiting' | 'calling' | 'missed' | 'interrupted' | 'no_reply' | 'paused';
    at: string | null;
  };
  nextCallAt: string | null;
  glance?: FamilyGlance;
  calls: {
    startedAt: string;
    connected: boolean;
    noReply?: true;
    notesPending?: boolean;
    durationSec: number | null;
    summary: { health: string; meals: string; topics: string[] } | null;
    headline?: string | null;
    domains?: DomainStates | null;
    tags?: TagLabel[];
  }[];
  alerts: {
    sentAt: string;
    channels: string[];
    deliveries?: { channel: string; status: string | null; errorCode: string | null }[];
    caseStatus: string;
    caseStatusLabel: string;
  }[];
  staff: { name: string; phone: string; email: string | null };
  receivesAlerts?: boolean;
}

/** An illustration staff can choose (`PORTRAITS`). */
export type Illustration =
  | 'grandmother-1' | 'grandmother-2' | 'grandmother-3' | 'grandmother-4' | 'grandmother-5'
  | 'grandfather-1' | 'grandfather-2' | 'grandfather-3' | 'grandfather-4' | 'grandfather-5';
/** An uploaded photo, as a data URL. */
export type Photo = `data:image/${string}`;
/** The picture beside a senior's name; without one their initials are shown. */
export type Portrait = Illustration | Photo;

export interface Resident {
  id: string;
  name: string;
  preferredName: string;
  phone: string;
  callTime: string;
  timeZone: string;
  /** KopiChat operates in Singapore English. */
  language?: 'en';
  active: boolean;
  /** Fictional demo records cannot receive real calls. */
  synthetic?: boolean;
  portrait?: Portrait;
  vulnerability?: { livesAlone: boolean; hasCloseSupporter: boolean; needsCare: boolean; chronicConditions: string[] };
  householdNotes?: string;
  /** The AAC staff member in charge, who gets alerts: copied from the responsible staff member's account. */
  staff?: { uid?: string; name: string; phone: string; sms?: string; email?: string };
  /** Absent until staff record what the senior agreed to, which counts as "no". */
  consent?: { shareMood?: boolean; recordedAt?: string; recordedBy?: string; lastWithdrawal?: import('./privacy').ConsentWithdrawal };
  callConsent?: import('./privacy').CallConsent;
  /** The call holding this senior's line, if any; stale once `until` has passed. */
  callSlot?: { callId: string; at: string; until: string };
  /** The next-of-kin contact, who receives alerts. */
  family?: { name: string; relationship?: string; sms?: string; email?: string };
  /** The staff member responsible for this senior and their next-of-kin access. */
  owner?: ResidentOwner;
  /** Additional next-of-kin accounts allowed to open the family dashboard. */
  familyAccess?: FamilyAccess[];
  signals?: ResidentSignals;
}

export interface ResidentOwner {
  uid: string;
  email?: string;
  name?: string;
  since: string;
}

export interface FamilyAccess {
  email: string;
  addedAt: string;
  addedBy: string;
}
