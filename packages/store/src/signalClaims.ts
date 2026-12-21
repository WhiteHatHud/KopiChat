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
 * source labels) no part contains `|`, so the join is not ambiguous: two different tuples never give the
 * same string. A new id format that could contain `|` must encode its parts first. This says nothing about
 * hash collisions, which are negligible but not impossible.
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

/** At most this many open cases of a rule are read per status, in document-id byte order, in both stores. */
export const OPEN_CASE_CANDIDATES = 5;

/** Orders ids by their UTF-8 bytes, which is how Firestore orders documents by `__name__` (not locale collation). */
export const compareIds = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/**
 * Which open case a claim joins when a resident has more than one of a rule (the unkeyed race the ADR
 * tolerates): the one with the earliest first detection, then the lowest id, **among the first
 * `OPEN_CASE_CANDIDATES` candidates by id per status** (open before in progress). It is therefore the
 * oldest among those candidates, not necessarily the oldest open case. Both stores fetch the candidates
 * with equality filters only, whose result Firestore orders by the implicit `__name__` ascending
 * (google/firestore/v1/query.proto, `StructuredQuery.order_by`), and `MemoryStore` sorts the same way.
 */
export function chooseOpenCase(cases: StoredCase[]): StoredCase | null {
  const sorted = [...cases].sort((a, b) => compareIds(a.firstDetectedAt, b.firstDetectedAt) || compareIds(a.id, b.id));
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
