import type {
  AnalysisGap,
  AnswerClip,
  Case,
  CallConsent,
  CallSlot,
  CallSpeechSample,
  CallTag,
  ConsentWithdrawal,
  Contact,
  ContactRequest,
  DeliveryReport,
  DomainState,
  FollowUp,
  IntakeObservation,
  ItemAnswer,
  Locale,
  OutboxMessage,
  PainObservation,
  TriageLevel,
  Turn,
  VulnerabilityProfile,
  WellbeingDomain,
} from '@kopichat/core';

export type CallChannel = 'pstn' | 'whatsapp';

/** The illustrations staff can choose to show beside a resident's name; absent shows their initials. */
export const RESIDENT_PORTRAITS = [
  'grandmother-1', 'grandmother-2', 'grandmother-3', 'grandmother-4', 'grandmother-5',
  'grandfather-1', 'grandfather-2', 'grandfather-3', 'grandfather-4', 'grandfather-5',
] as const;
export type ResidentPortrait = (typeof RESIDENT_PORTRAITS)[number];
/** A photo staff uploaded instead of an illustration: a small, square image as a data URL. */
export type ResidentPhoto = `data:image/${'jpeg' | 'png' | 'webp'};base64,${string}`;

/**
 * The staff member in charge, who gets the alerts. Copied from the account of whoever is
 * responsible for the resident, so it is always someone on the team rather than a typed-in name.
 */
export interface StaffContact extends Contact {
  /** The account it was copied from. Absent on contacts typed in before staff were chosen from the team. */
  uid?: string;
  /** Phone number shown to family on the dashboard (FAM-04). */
  phone: string;
}

export interface FamilyContact extends Contact {
  relationship?: string;
}

/**
 * What the resident has agreed may be shared with their family. Recorded by staff from what the
 * resident said, because the resident is the one whose life it is: how they are in themselves is
 * not the family's to be told by default, however well meant.
 */
export interface ResidentConsent {
  /** Their mood and how alone they feel may be shared with the family contact. */
  shareMood: boolean;
  recordedAt: string;
  /** The staff member who heard the resident say it. */
  recordedBy: string;
  lastWithdrawal?: ConsentWithdrawal;
}

/** The staff account responsible for a resident: the only one who may change their record. */
export interface ResidentOwner {
  uid: string;
  /** Copied from the account when it took the resident on, so others can see who to ask. */
  email?: string;
  name?: string;
  since: string;
}

/**
 * A family account allowed to open the resident's dashboard, by the email it signs in with.
 * Viewing only: alerts still go to `family`, the one contact the resident named for them.
 */
export interface FamilyAccess {
  email: string;
  addedAt: string;
  addedBy: string;
}

export interface Resident {
  id: string;
  /** The organization whose staff look after this resident. Fixed at registration. */
  orgId: string;
  name: string;
  preferredName: string;
  phone: string;
  channel: CallChannel;
  /** Language KopiChat speaks with the senior (defaults to Singapore English). */
  language?: Locale;
  /** Daily call time, HH:mm in `timeZone` (Asia/Singapore). */
  callTime: string;
  timeZone: string;
  vulnerability: VulnerabilityProfile;
  householdNotes?: string;
  portrait?: ResidentPortrait | ResidentPhoto;
  staff: StaffContact;
  family?: FamilyContact;
  /** Absent means nothing has been agreed, which is treated as "no". */
  consent?: ResidentConsent;
  /** Initial approval for AI calls, including family mood/loneliness updates for new approvals. */
  callConsent?: CallConsent;
  /** Absent until a staff account takes the resident on. */
  owner?: ResidentOwner;
  familyAccess?: FamilyAccess[];
  /**
   * Normalized family phone/email used to authorize dashboard access (FAM-01): the `family`
   * contact plus every `familyAccess` email. Derived, never written on its own.
   */
  familyLookup: string[];
  serviceStartedAt: string;
  /** New enrollment saved before approval; anchor its baseline/rotation when approval arrives. */
  serviceStartPending?: boolean;
  active: boolean;
  /** Generated demo/evaluation data, not a real person (USR-04). */
  synthetic?: boolean;
  /** The call that holds this resident's line right now, if any (see `CallSlot`). */
  callSlot?: CallSlot;
  /** Latest manual call requested by AAC staff. */
  lastStaffCall?: { callId: string; at: string; requestedBy: string; consentRevision?: number };
  /** Progress through historical calls. A new import rewinds this scan in the same write. */
  mediaScan?: { importRevision: number; after?: CallMediaCursor };
  createdAt: string;
  updatedAt: string;
}

export type CallStatus = 'scheduled' | 'in_progress' | 'completed' | 'no_answer' | 'failed';

export interface CallMediaCursor {
  id: string;
  startedAt: string;
}

export interface CallSummary {
  health: string;
  meals: string;
  topics: string[];
}

/** Why KopiChat rang. Absent on routine daily check-ins. */
export type CallTrigger = 'staff';

export interface CallRecord {
  id: string;
  residentId: string;
  source: 'live' | 'imported';
  /** 'staff': an AAC staff member requested an immediate check-in outside the daily schedule. */
  trigger?: CallTrigger;
  /** uid of the staff member who asked, for `trigger: 'staff'`. */
  requestedBy?: string;
  /** Generated demo/evaluation data, not a real call (USR-04). */
  synthetic?: boolean;
  status: CallStatus;
  channel: CallChannel;
  startedAt: string;
  endedAt?: string;
  durationSec?: number;
  /** gs:// URI of the recording (CNV-06). */
  audioUri?: string;
  transcript?: Turn[];
  /** Staff-facing summary (QUE-02). */
  summary?: CallSummary;
  /** Plain-language summary for family (FAM-03). */
  familySummary?: CallSummary;
  /** Wellbeing tags from the model review; absent on calls analysed before tags existed or without the model. */
  wellbeing?: CallWellbeing;
  speech?: CallSpeechSample;
  analysisPending: boolean;
  createdAt: string;
  /**
   * 0 for the scheduled call; incremented for each retry after a technical failure. Absent on
   * staff-requested calls, which are never retried: staff can ask again.
   */
  attempt?: number;
  /** Twilio Call SID. */
  providerCallId?: string;
  /** Resident-local date the call belongs to (YYYY-MM-DD). */
  localDate?: string;
  /** The withdrawal revision on the task that authorized this check-in. */
  consentRevision?: number;
  failure?: { code?: string; message: string; retryable: boolean };
  /** Held while a worker is dialing, so a redelivered task does not dial the same call twice. */
  dialLease?: { token: string; at: string };
  /** Random per-call secret passed to the Voice Gateway through TwiML; authenticates the media stream. */
  streamToken?: string;
  /** Number of media streams opened for this call (a dropped stream is reconnected a limited number of times). */
  streams?: number;
  /**
   * Connection attempts (ADR 0008). Telephony reserves one before it renders each `<Connect>`, so
   * attempts that never reach the gateway still count. Exactly one is current.
   */
  connection?: {
    /** Reservations made; counted against `MAX_STREAMS` at reservation. */
    attempts: number;
    /** The one attempt allowed to act. */
    currentId: string;
    /** The attempt the gateway admitted. At most one admission per attempt. */
    admittedId?: string;
    /** The attempt `currentId` was reserved to follow, so a repeated request for it gets the same answer. */
    successorOf?: string;
    reservedAt: string;
    /**
     * A fingerprint (`at|endedBy`) of the ending on the record when this attempt was reserved. An ending
     * from a gateway that does not stamp attempts is this attempt's only if it differs from it, which
     * does not depend on the two services' clocks agreeing.
     */
    priorEnding?: string;
  };
  /** Set by the Voice Gateway when the conversation ends; tells Twilio what to do next. */
  conversation?: {
    endedBy: ConversationEnd;
    at: string;
    /**
     * The media stream (the slot number in `streams`) this ending belongs to. A later stream's ending
     * is never replaced by an earlier stream's finishing late.
     */
    stream?: number;
    /** The connection attempt (ADR 0008) whose ending this is. Decisions match on this, not on `stream`. */
    attemptId?: string;
    /** The attempt that holds the right to raise the no-response alert, set in the write that records its ending. */
    silenceAlertAttemptId?: string;
    /** Issue #10: how often the checks kept the call open when the model asked to hang up. */
    endChecks?: EndChecks;
    /** Configured no-response prompts were exhausted: escalate as I1 rather than I4. */
    noResponseEscalated?: boolean;
    /** Immediate I1 escalation succeeded; post-call review must not duplicate it. */
    noResponseCaseId?: string;
  };
  /** Recordings of additional media streams after a reconnect. */
  extraAudioUris?: string[];
  /** Durable expiry marker; associated case and call metadata remain intact. */
  mediaExpiredAt?: string;
  /** Present until recording versions and stored extracts have been purged. */
  mediaPurgeDueAt?: string;
  /** I1 raised during the call; the senior is bridged to next-of-kin and AAC staff. */
  emergency?: EmergencyState;
  /** Set by the analysis worker after the call. */
  analysis?: CallAnalysis;
  /** An analysis worker holds the call until this time. */
  analysisLease?: string;
  /** The last time staff asked for this call to be analysed again, and who asked. */
  reanalysis?: { requestedAt: string; requestedBy: string };
}

export interface CallWellbeing {
  /** Checked against the transcript: known ids, resident turns, enough confidence. */
  tags: CallTag[];
  domains: Record<WellbeingDomain, DomainState>;
  /** One plain sentence for family; absent when the model's sentence did not pass the checks. */
  headline?: string;
}

/** CNV-07: what the resident talked about, used to open later calls (CNV-08). */
export interface CallMemory {
  topics: string[];
  plans: string[];
  likes: string[];
}

export interface CallAnalysis {
  at: string;
  /** Model that produced the summaries; absent when only the rule-based checks ran. */
  model?: string;
  /** Transcript turns covered; turns added later by a reconnected stream need another pass. */
  turns: number;
  intake: IntakeObservation;
  /** I5: body pain and soreness observation from the call, if reported. */
  pain?: PainObservation;
  memory: CallMemory;
  /** The call's set screening questions that the resident actually answered. */
  answers?: ItemAnswer[];
  /** F02: where each answer sits in the recording, so staff can hear it. Absent without a recording. */
  clips?: AnswerClip[];
  /** The resident asked for someone to ring them (kept whether or not a message could be sent). */
  contactRequest?: ContactRequest;
  /**
   * The parts that could not be done, and why, as categories. Present means the call was NOT fully
   * checked: staff must see it as such, never as a call in which nothing was found.
   */
  incomplete?: AnalysisGap[];
  /** Why the model could not be used, if it was not. Raw provider text: logs and this record only. */
  error?: string;
  /** Why speech could not be measured from the recording, if it was not. Same as `error`. */
  voiceError?: string;
}

/**
 * Issue #10: how often the model asked to hang up and the gateway kept the call open — no request
 * from the resident (`refused`), no goodbye actually said (`noFarewell`), or the resident talking
 * again during it (`reopened`). Kept so it can be counted how often the model jumps the gun.
 */
export interface EndChecks {
  refused: number;
  noFarewell: number;
  reopened: number;
}

/**
 * Why the conversation stopped. Silence has two names because they mean different things: someone
 * who answers and never speaks at all may be unable to, while someone who answers, talks and then
 * goes quiet has most likely just walked away. Collapsing both into "the call completed" would lose
 * the first one, which is the more serious of the two.
 *
 * `stream_dropped` is a media stream that closed with no `stop` from Twilio and no ending the
 * gateway chose itself. It says nothing about the senior (ADR 0006).
 */
export type ConversationEnd =
  | 'agent'
  | 'resident'
  | 'time_limit'
  | 'emergency'
  | 'gateway_error'
  | 'silent_after_greeting'
  | 'stopped_responding'
  | 'stream_dropped';

/**
 * What Twilio last reported about an alert call to family or staff, as far as it has reported it.
 * Only ever moves forward: `accepted` (Twilio returned a call id), `ringing`, `answered`, then one
 * final state. `completed` is a call that was answered and has ended. The rest never connected.
 * The outcomes are recorded for staff to see; nothing in the emergency transfer waits on them, and
 * a callback that never arrives leaves the leg where it was (best effort, ADR 0006).
 */
export type EmergencyLegOutcome = 'accepted' | 'ringing' | 'answered' | 'completed' | 'no_answer' | 'busy' | 'failed' | 'canceled';

export const TERMINAL_LEG_OUTCOMES: ReadonlySet<EmergencyLegOutcome> = new Set(['completed', 'no_answer', 'busy', 'failed', 'canceled']);

export interface EmergencyLeg {
  recipient: 'staff' | 'family';
  to: string;
  providerCallId?: string;
  error?: string;
  /** The error may clear up, so a retried transfer rings this leg again; otherwise it never does. */
  retryable?: boolean;
  /**
   * A transfer took this leg to dial it at this time. A second delivery of the same task leaves a
   * recent claim alone, and takes over one old enough that its owner is likely to have gone.
   */
  claimedAt?: string;
  /**
   * Names the dial attempt that owns this leg. It travels in the status callback URL, so a callback
   * or a write belonging to an earlier attempt, whose claim has since been taken over, is ignored.
   */
  attemptId?: string;
  /** The latest outcome Twilio reported for the alert call (see `EmergencyLegOutcome`). */
  outcome?: EmergencyLegOutcome;
  /** When `outcome` last changed. */
  outcomeAt?: string;
  acceptedAt?: string;
  ringingAt?: string;
  /** Twilio reported the call connected. This says a phone was picked up, not that a person acted. */
  answeredAt?: string;
  /** The final state was reported at this time. */
  endedAt?: string;
  /** Twilio's error code, when it gave one with a `failed` outcome. */
  errorCode?: string;
  /** The person on the alert call pressed 1. Kept apart from `answeredAt`, which a voicemail also sets. */
  acknowledgedAt?: string;
}

export interface EmergencyState {
  at: string;
  caseId: string;
  quote?: string;
  /** Outbound alert calls to family and staff who are offered to join the resident's call. */
  legs?: EmergencyLeg[];
  /** The transfer has finished and rang nobody, so the hold message must not say help is being reached. */
  nobodyRung?: boolean;
}

/**
 * `skipped`: the channel is not configured or the address is not allowed, so it was never sent.
 * `awaiting_approval`: waiting for a person to agree to it; the delivery worker only ever claims
 * `pending`, so an entry in this state cannot leave by accident.
 * `rejected`: a person read it and said no.
 */
export type OutboxStatus = 'pending' | 'sent' | 'failed' | 'skipped' | 'awaiting_approval' | 'rejected';

/** Who released a held message, kept so the decision has a name against it. */
export interface OutboxApproval {
  by: 'staff' | 'family';
  uid: string;
  at: string;
  decision: 'approved' | 'rejected';
}

export interface DeliveryFailure {
  code?: string;
  message: string;
  retryable: boolean;
}

/** Notification delivered by the notification worker. */
export interface OutboxEntry extends OutboxMessage {
  /** SHA-256 of the idempotency key. */
  id: string;
  residentId: string;
  /** Copied from the resident, so one organization's held messages can be listed on their own. */
  orgId: string;
  status: OutboxStatus;
  attempts: number;
  /** The withdrawal revision when a family update was prepared. */
  familySharingRevision?: number;
  familyAlertLocale?: import('@kopichat/core').Locale;
  createdAt: string;
  updatedAt?: string;
  /** A worker is sending until this time; after it, another worker may take over. */
  leaseUntil?: string;
  sentAt?: string;
  providerId?: string;
  lastError?: DeliveryFailure;
  /** Twilio's status callback after `sent`; only set for SMS and voice alerts. */
  delivery?: DeliveryReport;
  /** The decision that released or stopped a held message. */
  approval?: OutboxApproval;
  /** Shown to whoever approves it: the person the resident named, in their own words. */
  requestedFor?: string;
}

export interface CaseOutcome {
  anomalyConfirmed: boolean;
  note?: string;
}

export interface CaseAssignment {
  uid: string;
  name: string;
  claimedAt: string;
}

export interface StoredCase extends Case {
  /** Copied from the resident, so one organization's queue can be listed on its own. */
  orgId: string;
  /** QUE-03: staff adjustment added to the computed priority score. */
  staffScoreOffset?: number;
  /** The staff member handling this case, independent of who is in charge of the resident. */
  assignment?: CaseAssignment;
  outcome?: CaseOutcome;
  closedAt?: string;
  /** Follow-up questions AAC staff asked KopiChat to weave into a later call, newest last. */
  followUps?: FollowUp[];
}

/**
 * The authoritative record that a signal was applied (ADR 0008, round 8): it names the case that owns
 * the signal and the alert entries composed for it, and is written in the same transaction as both.
 * Server-only (`signalClaims/{id}`).
 */
export interface SignalClaim {
  id: string;
  orgId: string;
  residentId: string;
  source: string;
  callId: string;
  attemptId: string;
  caseId: string;
  /** The transition as first applied; a replay returns it as it was. */
  change: { type: 'created' | 'escalated' | 'updated'; from: TriageLevel | null; to: TriageLevel };
  /** Every entry composed for it, whether or not it existed already. */
  outboxIds: string[];
  createdAt: string;
}

export type CaseEventType =
  | 'status_changed'
  | 'urgency_changed'
  | 'rank_changed'
  | 'closed'
  | 'claimed'
  | 'follow_up_approved'
  | 'follow_up_discarded'
  | 'follow_up_answered'
  | 'follow_up_unconfirmed';

/** Recorded against cases for what the system itself did, such as settling a follow-up after a call. */
export const SYSTEM_ACTOR = 'system';

/** PRI-06: every staff correction is kept with the automatic value at that time. */
export interface CaseEvent {
  id: string;
  caseId: string;
  at: string;
  actorUid: string;
  type: CaseEventType;
  from?: string | number | null;
  to?: string | number | null;
  autoUrgency: TriageLevel;
  reason?: string;
  outcome?: CaseOutcome;
}
