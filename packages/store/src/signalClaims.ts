import { createHash } from 'node:crypto';
import { mergeSignalsIntoCases, type CaseChange, type Detection } from '@kopichat/core';
import type { OutboxEntry, SignalClaim, StoredCase } from './model.js';

/** What identifies one signal: where it came from and which call attempt it is about. */
export interface SignalClaimParts {
  source: string;
  callId: string;
  attemptId: string;
}

/**
 * The id of a signal's claim: a full SHA-256 over the organization, resident, source, call and attempt,
 * joined with `|`. For the id formats in use (store ids, `YYYY-MM-DD-n` call ids, `[\w.-]` attempt ids, fixed
 * source labels) no part contains `|`, so two different signals do not collide; a new id format that
 * could contain `|` must encode its parts first.
 */
export function buildSignalClaimId(p: SignalClaimParts & { orgId: string; residentId: string }): string {
  return createHash('sha256').update([p.orgId, p.residentId, p.source, p.callId, p.attemptId].join('|')).digest('hex');
}

/**
 * The claim for a no-response alert, used by the Voice Gateway and the analyzer's backstop alike so that
 * they cannot disagree: the attempt, else the stream for a call from before attempts, else `legacy`.
 */
export function silenceClaimFor(i: { callId: string; attemptId?: string; stream?: number }): SignalClaimParts {
  return { source: 'silence', callId: i.callId, attemptId: i.attemptId ?? (i.stream !== undefined ? `s${i.stream}` : 'legacy') };
}

/** Equality-only reads return at most this many open cases of a rule, in document-id order, in both stores. */
export const OPEN_CASE_CANDIDATES = 5;

/**
 * Which open case a claim joins when a resident has more than one of a rule (the unkeyed race the ADR
 * tolerates): the earliest first detection, then the lowest id. Both stores fetch the first
 * `OPEN_CASE_CANDIDATES` by id with equality filters only and choose with this, so they agree.
 */
export function chooseOpenCase(cases: StoredCase[]): StoredCase | null {
  const sorted = [...cases].sort((a, b) => a.firstDetectedAt.localeCompare(b.firstDetectedAt) || a.id.localeCompare(b.id));
  return sorted[0] ?? null;
}

export interface KeyedSignalInput extends SignalClaimParts {
  claimId: string;
  orgId: string;
  residentId: string;
  detection: Detection;
  /** Used only if no open case of the rule exists; the same on every run. */
  newCaseId: string;
  /** Pure: runs inside the store's transaction, possibly more than once. Entry ids are `hashOutboxKey(idempotencyKey)`. */
  compose: (change: CaseChange) => OutboxEntry[];
  now: string;
}

export interface KeyedSignalResult {
  caseId: string;
  change: CaseChange;
  replayed: boolean;
  /** The claim's outbox entries as they are stored now. */
  outbox: OutboxEntry[];
}

/** What a first application writes. Pure, so a store may run it again. */
export function planKeyedSignal(
  open: StoredCase | null,
  i: KeyedSignalInput,
): { next: StoredCase; isNew: boolean; change: CaseChange; entries: OutboxEntry[]; claim: SignalClaim } {
  const { cases, changes } = mergeSignalsIntoCases(open ? [open] : [], [i.detection], () => i.newCaseId);
  const change = changes[0]!;
  const merged = cases[0]!;
  const next: StoredCase = open ? { ...open, ...merged } : { ...merged, orgId: i.orgId };
  if (open && !merged.staffUrgency) delete next.staffUrgency;
  const entries = i.compose(change);
  const claim: SignalClaim = {
    id: i.claimId,
    orgId: i.orgId,
    residentId: i.residentId,
    source: i.source,
    callId: i.callId,
    attemptId: i.attemptId,
    caseId: next.id,
    change: { type: change.type, from: change.from, to: change.to },
    outboxIds: entries.map((e) => e.id),
    createdAt: i.now,
  };
  return { next, isNew: !open, change, entries, claim };
}

/** The change a claim recorded, with the caller's detection attached. */
export function changeFromClaim(c: SignalClaim, detection: Detection): CaseChange {
  return { type: c.change.type, caseId: c.caseId, from: c.change.from, to: c.change.to, detection };
}
