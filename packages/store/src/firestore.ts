import { createHealthyBreaker, initMonthlyBudget, type GatewayBreaker, type SpendLedger } from '@kopichat/core';
import { FieldPath, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { buildMembershipKey, sortMembersByJoinDate, type AuditEntry, type Invitation, type Membership, type Organization } from './accounts.js';
import type { CallMediaCursor, CallRecord, CaseEvent, OutboxEntry, OutboxStatus, Resident, SignalClaim, StoredCase } from './model.js';
import { changeFromClaim, chooseOpenCase, OPEN_CASE_CANDIDATES, planKeyedSignal, type KeyedSignalInput, type KeyedSignalResult } from './signalClaims.js';
import { NotFoundError, type AccountStore, type CaseMutation, type ListCallsOptions, type Roster, type Store } from './types.js';

const BATCH_LIMIT = 400;
/** gRPC status code returned by `create()` when the document exists. */
const ALREADY_EXISTS = 6;

/**
 * Layout:
 *   residents/{id}
 *   residents/{id}/calls/{callId}
 *   cases/{id}
 *   cases/{id}/events/{eventId}
 *   outbox/{sha256(idempotencyKey)}
 *   spend/{YYYY-MM}
 *   service/gateway
 *   organizations/{orgId}
 *   organizations/{orgId}/audit/{auditId}
 *   memberships/{orgId}_{uid}
 *   invitations/{id}
 * The composite indexes the queries need are in firestore.indexes.json.
 * The Firestore instance must be created with `ignoreUndefinedProperties: true`.
 */
export class FirestoreStore implements Store, AccountStore {
  constructor(private readonly db: Firestore) {}

  private residentsCol() {
    return this.db.collection('residents');
  }

  private callsCol(residentId: string) {
    return this.residentsCol().doc(residentId).collection('calls');
  }

  private casesCol() {
    return this.db.collection('cases');
  }

  async createResident(r: Resident): Promise<void> {
    await this.residentsCol().doc(r.id).create(r);
  }

  async getResident(id: string): Promise<Resident | null> {
    const snap = await this.residentsCol().doc(id).get();
    return snap.exists ? (snap.data() as Resident) : null;
  }

  async updateResident(id: string, fn: (r: Resident) => Resident): Promise<Resident> {
    const ref = this.residentsCol().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Resident');
      const next = fn(snap.data() as Resident);
      tx.set(ref, next);
      return next;
    });
  }

  // Sorted here rather than by the query, so it needs no composite index.
  async listResidents(orgId: string): Promise<Resident[]> {
    const snap = await this.residentsCol().where('orgId', '==', orgId).get();
    return snap.docs.map((d) => d.data() as Resident).sort((a, b) => a.name.localeCompare(b.name));
  }

  async listActiveResidents(): Promise<Resident[]> {
    const snap = await this.residentsCol().where('active', '==', true).get();
    return snap.docs.map((d) => d.data() as Resident);
  }

  async createCallIfAbsent(call: CallRecord): Promise<boolean> {
    try {
      await this.callsCol(call.residentId).doc(call.id).create(call);
      return true;
    } catch (err) {
      if ((err as { code?: number }).code === ALREADY_EXISTS) return false;
      throw err;
    }
  }

  async getCall(residentId: string, callId: string): Promise<CallRecord | null> {
    const snap = await this.callsCol(residentId).doc(callId).get();
    return snap.exists ? (snap.data() as CallRecord) : null;
  }

  async updateCall(residentId: string, callId: string, fn: (c: CallRecord) => CallRecord | null): Promise<CallRecord> {
    const ref = this.callsCol(residentId).doc(callId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Call');
      const current = snap.data() as CallRecord;
      const next = fn(current);
      if (!next) return current;
      tx.set(ref, next);
      return next;
    });
  }

  async findResidentsByFamilyContact(contact: string): Promise<Resident[]> {
    const snap = await this.residentsCol().where('familyLookup', 'array-contains', contact).get();
    return snap.docs.map((d) => d.data() as Resident);
  }

  async addCalls(calls: CallRecord[]): Promise<void> {
    if (calls.some((c) => c.source === 'imported')) {
      // A backdated import can fall behind the cleanup cursor. Rewind it atomically with the
      // import, and change its revision so a sweep already running cannot restore the old cursor.
      for (let i = 0; i < calls.length; i += BATCH_LIMIT / 2) {
        const chunk = calls.slice(i, i + BATCH_LIMIT / 2);
        const refs = [...new Set(chunk.filter((c) => c.source === 'imported').map((c) => c.residentId))].map((id) => this.residentsCol().doc(id));
        await this.db.runTransaction(async (tx) => {
          const residents = refs.length ? await tx.getAll(...refs) : [];
          for (const snap of residents) {
            if (!snap.exists) continue;
            const resident = snap.data() as Resident;
            tx.update(snap.ref, { mediaScan: { importRevision: (resident.mediaScan?.importRevision ?? 0) + 1 } });
          }
          for (const c of chunk) tx.set(this.callsCol(c.residentId).doc(c.id), c);
        });
      }
      return;
    }
    for (let i = 0; i < calls.length; i += BATCH_LIMIT) {
      const batch = this.db.batch();
      for (const c of calls.slice(i, i + BATCH_LIMIT)) batch.set(this.callsCol(c.residentId).doc(c.id), c);
      await batch.commit();
    }
  }

  async listCalls(residentId: string, opts: ListCallsOptions = {}): Promise<CallRecord[]> {
    let q = this.callsCol(residentId).orderBy('startedAt', 'desc');
    if (opts.since) q = q.where('startedAt', '>=', opts.since);
    if (opts.until) q = q.where('startedAt', '<', opts.until);
    if (opts.limit) q = q.limit(opts.limit);
    const snap = await q.get();
    return snap.docs.map((d) => d.data() as CallRecord);
  }

  async listCallsForMediaExpiry(residentId: string, through: string, after: CallMediaCursor | undefined, limit: number): Promise<CallMediaCursor[]> {
    let q = this.callsCol(residentId).where('startedAt', '<=', through).orderBy('startedAt').orderBy(FieldPath.documentId());
    if (after) q = q.startAfter(after.startedAt, after.id);
    const snap = await q.select('startedAt').limit(limit).get();
    return snap.docs.map((doc) => ({ id: doc.id, startedAt: doc.get('startedAt') as string }));
  }

  async listDueMediaPurges(residentId: string, through: string, limit: number): Promise<CallRecord[]> {
    const snap = await this.callsCol(residentId).where('mediaPurgeDueAt', '<=', through).orderBy('mediaPurgeDueAt').limit(limit).get();
    return snap.docs.map((d) => d.data() as CallRecord);
  }

  async listOrganizationsWithMediaRetention(): Promise<Organization[]> {
    const snap = await this.db.collection('organizations').where('callMediaRetention.days', '>=', 1).get();
    return snap.docs.map((d) => d.data() as Organization);
  }

  async getCase(id: string): Promise<StoredCase | null> {
    const snap = await this.casesCol().doc(id).get();
    return snap.exists ? (snap.data() as StoredCase) : null;
  }

  async putCase(c: StoredCase): Promise<void> {
    await this.casesCol().doc(c.id).set(c);
  }

  /**
   * One transaction, every read before any write: the claim; if absent, the resident's open case of the
   * rule (equality filters only, `open` before `in_progress`, so no composite index is needed); the
   * composed entries' documents. A case closing meanwhile is a contention on a document read here, which
   * retries the whole callback.
   */
  async applyKeyedSignal(i: KeyedSignalInput): Promise<KeyedSignalResult> {
    const claimRef = this.db.collection('signalClaims').doc(i.claimId);
    return this.db.runTransaction(async (tx) => {
      const claimSnap = await tx.get(claimRef);
      if (claimSnap.exists) {
        const claim = claimSnap.data() as SignalClaim;
        const refs = claim.outboxIds.map((id) => this.db.collection('outbox').doc(id));
        const snaps = refs.length ? await tx.getAll(...refs) : [];
        return {
          caseId: claim.caseId,
          change: changeFromClaim(claim, i.detection),
          replayed: true,
          outbox: snaps.filter((s) => s.exists).map((s) => s.data() as OutboxEntry),
        };
      }
      const byStatus = async (status: 'open' | 'in_progress') =>
        chooseOpenCase(
          (
            await tx.get(
              this.casesCol().where('residentId', '==', i.residentId).where('rule', '==', i.detection.rule).where('status', '==', status).limit(OPEN_CASE_CANDIDATES),
            )
          ).docs.map((d) => d.data() as StoredCase),
        );
      const found = (await byStatus('open')) ?? (await byStatus('in_progress'));
      const open = found;
      const plan = planKeyedSignal(open, i);
      const caseRef = this.casesCol().doc(plan.next.id);
      if (plan.isNew && (await tx.get(caseRef)).exists) throw new Error(`Case ${plan.next.id} already exists`);
      const outboxRefs = plan.entries.map((e) => this.db.collection('outbox').doc(e.id));
      const outboxSnaps = outboxRefs.length ? await tx.getAll(...outboxRefs) : [];
      // Writes. `create` on an existing document aborts the transaction, so only the missing entries are created.
      if (plan.isNew) tx.create(caseRef, plan.next);
      else tx.set(caseRef, plan.next);
      tx.create(claimRef, plan.claim);
      const stored = plan.entries.map((e, n) => {
        const snap = outboxSnaps[n]!;
        if (snap.exists) return snap.data() as OutboxEntry;
        tx.create(outboxRefs[n]!, e);
        return e;
      });
      return { caseId: plan.next.id, change: plan.change, replayed: false, outbox: stored };
    });
  }

  async getSignalClaim(id: string): Promise<SignalClaim | null> {
    const snap = await this.db.collection('signalClaims').doc(id).get();
    return snap.exists ? (snap.data() as SignalClaim) : null;
  }

  async listOpenCases(orgId: string): Promise<StoredCase[]> {
    const snap = await this.casesCol().where('orgId', '==', orgId).where('status', 'in', ['open', 'in_progress']).get();
    return snap.docs.map((d) => d.data() as StoredCase);
  }

  async listCasesByResident(residentId: string): Promise<StoredCase[]> {
    const snap = await this.casesCol().where('residentId', '==', residentId).get();
    return snap.docs.map((d) => d.data() as StoredCase);
  }

  async mutateCase(id: string, fn: (c: StoredCase) => CaseMutation): Promise<StoredCase> {
    const ref = this.casesCol().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Case');
      const { case: next, events } = fn(snap.data() as StoredCase);
      tx.set(ref, next);
      for (const e of events) tx.set(ref.collection('events').doc(e.id), e);
      return next;
    });
  }

  async listCaseEvents(caseId: string): Promise<CaseEvent[]> {
    const snap = await this.casesCol().doc(caseId).collection('events').orderBy('at').get();
    return snap.docs.map((d) => d.data() as CaseEvent);
  }

  async enqueueOutbox(entries: OutboxEntry[]): Promise<OutboxEntry[]> {
    const results = await Promise.all(
      entries.map(async (e) => {
        try {
          await this.db.collection('outbox').doc(e.id).create(e);
          return e;
        } catch (err) {
          if ((err as { code?: number }).code === ALREADY_EXISTS) return null;
          throw err;
        }
      }),
    );
    return results.filter((e): e is OutboxEntry => e !== null);
  }

  async listOutboxByCase(caseId: string): Promise<OutboxEntry[]> {
    const snap = await this.db.collection('outbox').where('caseId', '==', caseId).get();
    return snap.docs.map((d) => d.data() as OutboxEntry);
  }

  async getOutbox(id: string): Promise<OutboxEntry | null> {
    const snap = await this.db.collection('outbox').doc(id).get();
    return snap.exists ? (snap.data() as OutboxEntry) : null;
  }

  async updateOutbox(id: string, fn: (e: OutboxEntry) => OutboxEntry | null): Promise<OutboxEntry> {
    const ref = this.db.collection('outbox').doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Outbox entry');
      const current = snap.data() as OutboxEntry;
      const next = fn(current);
      if (!next) return current;
      tx.set(ref, next);
      return next;
    });
  }

  async listPendingOutbox(limit: number): Promise<OutboxEntry[]> {
    return this.outboxByStatus('pending', limit);
  }

  async listFailedOutbox(limit: number): Promise<OutboxEntry[]> {
    return this.outboxByStatus('failed', limit);
  }

  async listOutboxAwaitingApproval(orgId: string, limit: number): Promise<OutboxEntry[]> {
    return this.outboxByStatus('awaiting_approval', limit, orgId);
  }

  private async outboxByStatus(status: OutboxStatus, limit: number, orgId?: string): Promise<OutboxEntry[]> {
    let q = this.db.collection('outbox').where('status', '==', status);
    if (orgId !== undefined) q = q.where('orgId', '==', orgId);
    const snap = await q.limit(limit).get();
    return snap.docs.map((d) => d.data() as OutboxEntry);
  }

  async getSpendLedger(month: string): Promise<SpendLedger | null> {
    const snap = await this.db.collection('spend').doc(month).get();
    return snap.exists ? (snap.data() as SpendLedger) : null;
  }

  /**
   * One document per month, so the read that decides whether a call may be placed and the write
   * that reserves its cost are the same transaction. Two workers dialing at once therefore cannot
   * both see room for the last call.
   */
  async mutateSpendLedger(month: string, fn: (l: SpendLedger) => SpendLedger | null): Promise<SpendLedger | null> {
    const ref = this.db.collection('spend').doc(month);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? (snap.data() as SpendLedger) : initMonthlyBudget(month, new Date(0).toISOString());
      const next = fn(current);
      if (!next) return null;
      tx.set(ref, next);
      return next;
    });
  }

  private gatewayDoc() {
    return this.db.collection('service').doc('gateway');
  }

  async getGatewayBreaker(): Promise<GatewayBreaker | null> {
    const snap = await this.gatewayDoc().get();
    return snap.exists ? (snap.data() as GatewayBreaker) : null;
  }

  /**
   * One document for the whole service, so the read that decides whether a phone may ring and the
   * write that claims the single trial call a cooldown allows are the same transaction. Two
   * workers dialing at once would otherwise both see the cooldown expire and both ring somebody.
   */
  async mutateGatewayBreaker(fn: (b: GatewayBreaker) => GatewayBreaker | null): Promise<GatewayBreaker | null> {
    const ref = this.gatewayDoc();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const next = fn(snap.exists ? (snap.data() as GatewayBreaker) : createHealthyBreaker(new Date(0).toISOString()));
      if (!next) return null;
      tx.set(ref, next);
      return next;
    });
  }

  // ---- Accounts ----

  private orgsCol() {
    return this.db.collection('organizations');
  }

  private membershipsCol() {
    return this.db.collection('memberships');
  }

  private invitationsCol() {
    return this.db.collection('invitations');
  }

  async createOrganization(org: Organization, owner: Membership): Promise<void> {
    const batch = this.db.batch();
    batch.create(this.orgsCol().doc(org.id), org);
    batch.create(this.membershipsCol().doc(buildMembershipKey(owner.orgId, owner.uid)), owner);
    await batch.commit();
  }

  async getOrganization(id: string): Promise<Organization | null> {
    const snap = await this.orgsCol().doc(id).get();
    return snap.exists ? (snap.data() as Organization) : null;
  }

  async updateOrganization(id: string, fn: (o: Organization) => Organization): Promise<Organization> {
    const ref = this.orgsCol().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Organization');
      const next = fn(snap.data() as Organization);
      tx.set(ref, next);
      return next;
    });
  }

  async getMembership(orgId: string, uid: string): Promise<Membership | null> {
    const snap = await this.membershipsCol().doc(buildMembershipKey(orgId, uid)).get();
    return snap.exists ? (snap.data() as Membership) : null;
  }

  async listMembers(orgId: string): Promise<Membership[]> {
    const snap = await this.membershipsCol().where('orgId', '==', orgId).get();
    return snap.docs.map((d) => d.data() as Membership).sort(sortMembersByJoinDate);
  }

  async listMembershipsByUser(uid: string): Promise<Membership[]> {
    const snap = await this.membershipsCol().where('uid', '==', uid).get();
    return snap.docs.map((d) => d.data() as Membership).sort(sortMembersByJoinDate);
  }

  private async rosterIn(tx: Transaction, orgId: string): Promise<Roster> {
    const [members, pending] = await Promise.all([
      tx.get(this.membershipsCol().where('orgId', '==', orgId)),
      tx.get(this.invitationsCol().where('orgId', '==', orgId).where('status', '==', 'pending')),
    ]);
    return { members: members.docs.map((d) => d.data() as Membership).sort(sortMembersByJoinDate), pending: pending.docs.map((d) => d.data() as Invitation) };
  }

  async mutateMembership(orgId: string, uid: string, fn: (m: Membership, roster: Roster) => Membership | null): Promise<Membership | null> {
    const ref = this.membershipsCol().doc(buildMembershipKey(orgId, uid));
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Member');
      const next = fn(snap.data() as Membership, await this.rosterIn(tx, orgId));
      if (next) tx.set(ref, next);
      else tx.delete(ref);
      return next;
    });
  }

  async updateMembershipsOfUser(uid: string, fn: (m: Membership) => Membership): Promise<Membership[]> {
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(this.membershipsCol().where('uid', '==', uid));
      const next = snap.docs.map((d) => fn(d.data() as Membership));
      snap.docs.forEach((d, i) => tx.set(d.ref, next[i]!));
      return next;
    });
  }

  async createInvitation(inv: Invitation, guard: (roster: Roster) => void): Promise<void> {
    await this.db.runTransaction(async (tx) => {
      guard(await this.rosterIn(tx, inv.orgId));
      tx.create(this.invitationsCol().doc(inv.id), inv);
    });
  }

  async getInvitation(id: string): Promise<Invitation | null> {
    const snap = await this.invitationsCol().doc(id).get();
    return snap.exists ? (snap.data() as Invitation) : null;
  }

  async listPendingInvitations(orgId: string): Promise<Invitation[]> {
    const snap = await this.invitationsCol().where('orgId', '==', orgId).where('status', '==', 'pending').get();
    return snap.docs.map((d) => d.data() as Invitation);
  }

  async listPendingInvitationsByEmail(email: string): Promise<Invitation[]> {
    const snap = await this.invitationsCol().where('email', '==', email).where('status', '==', 'pending').get();
    return snap.docs.map((d) => d.data() as Invitation);
  }

  async updateInvitation(id: string, fn: (i: Invitation) => Invitation): Promise<Invitation> {
    const ref = this.invitationsCol().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Invitation');
      const next = fn(snap.data() as Invitation);
      tx.set(ref, next);
      return next;
    });
  }

  async acceptInvitation(
    id: string,
    uid: string,
    fn: (inv: Invitation, existing: Membership | null, members: Membership[]) => { invitation: Invitation; membership: Membership },
  ): Promise<Membership> {
    const ref = this.invitationsCol().doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new NotFoundError('Invitation');
      const inv = snap.data() as Invitation;
      const members = (await tx.get(this.membershipsCol().where('orgId', '==', inv.orgId))).docs.map((d) => d.data() as Membership);
      const { invitation, membership } = fn(inv, members.find((m) => m.uid === uid) ?? null, members);
      if (membership.orgId !== inv.orgId || membership.uid !== uid) throw new Error('An invitation only makes its own invitee a member of its own organization');
      tx.set(ref, invitation);
      tx.set(this.membershipsCol().doc(buildMembershipKey(membership.orgId, membership.uid)), membership);
      return membership;
    });
  }

  private auditCol(orgId: string) {
    return this.orgsCol().doc(orgId).collection('audit');
  }

  async appendAudit(entry: AuditEntry): Promise<void> {
    await this.auditCol(entry.orgId).doc(entry.id).create(entry);
  }

  async listAudit(orgId: string, opts: { limit: number; before?: string }): Promise<AuditEntry[]> {
    let q = this.auditCol(orgId).orderBy('id', 'desc');
    if (opts.before) q = q.where('id', '<', opts.before);
    const snap = await q.limit(opts.limit).get();
    return snap.docs.map((d) => d.data() as AuditEntry);
  }
}
