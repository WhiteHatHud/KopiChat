import { buildManualDialTask, type TaskQueue } from '@kopichat/cloud';
import {
  acquireLineLock,
  buildManualCallId,
  CASE_STATUS_LABELS,
  checkVoiceAvailability,
  consentWithdrawalCount,
  currentBudgetMonth,
  evaluateMonthlyBudget,
  formatZonedCalendarDate,
  hasRecordedConsent,
  initMonthlyBudget,
  isCallConsentValid,
  isLineOccupied,
  nextManualCallNumber,
  PDPA_PRIVACY_NOTICE,
  redactPhonesInObject,
  remainingManualCallWaitMs,
  STAFF_REQUEST_HOLD_MS,
  type CallMediaRetention,
  type GatewayPolicy,
  type Locale,
  type SpendSettings,
} from '@kopichat/core';
import {
  checkCallMediaExpiry,
  fetchSeniorSpeechHistory,
  isOrgVerifiedForOutreach,
  isSandboxOrg,
  isTargetAddressPermitted,
  NotFoundError,
  purgeExpiredTranscriptText,
  resolveCallbackApproval,
  type AccountStore,
  type CallRecord,
  type Organization,
  type Resident,
  type StaffRef,
  type Store,
} from '@kopichat/store';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { composeAuditRecord, enforceOrgRole, hasMinimumRole, toStaffActorRef, type AuditInput } from './accounts.js';
import { mountAccountEndpoints } from './accountRoutes.js';
import {
  buildCallerIdentity,
  extractNokContacts,
  type AuthAdmin,
  type FamilyPrincipal,
  type StaffPrincipal,
  type TokenVerifier,
} from './auth.js';
import { applyCaseReviewUpdate } from './caseUpdate.js';
import { formatHeldCallbacks } from './contactRequests.js';
import { expandSandboxDestinations, presentSandboxDestinations, verifySandboxNumbers } from './demoDestinations.js';
import { HttpError } from './errors.js';
import { mountFollowUpEndpoints } from './followUps.js';
import { extractWavClip, type MediaReader } from './gcs.js';
import type { QuestionWriter } from './questionWriter.js';
import { assertSignedIn, assertVerifiedStaffEmail, ID, ORG_HEADER, validatePayload } from './request.js';
import {
  addNokViewer,
  createImportedCallRecords,
  createSeniorProfile,
  FAMILY_ACCESS_MAX,
  hasStaffPhone,
  isResidentCoordinator,
  matchesPrimaryNok,
  reassignSeniorOwner,
  registerNokPushToken,
  removeNokViewer,
  takeSeniorOwnership,
  unassignSeniorOwner,
  updateSeniorProfile,
  type GrantOutcome,
  type ResponsibleStaff,
  type RevokeOutcome,
  type StaffActor,
} from './residents.js';
import {
  callImportSchema,
  caseUpdateSchema,
  contactDecisionSchema,
  familyAccessSchema,
  ownerAssignSchema,
  pushTokenSchema,
  queueQuerySchema,
  recordingPartSchema,
  residentInputSchema,
  residentPatchSchema,
} from './schemas.js';
import {
  buildTriageLegend,
  extractReviewGaps,
  FAMILY_WINDOW_DAYS,
  INCOMPLETE_DAYS,
  presentBudgetNotice,
  presentCaseDetail,
  presentIncompleteReviews,
  presentManualCallStatus,
  presentMissedCheckIns,
  presentNokDashboard,
  presentTriageQueue,
  UNREACHED_LOOKBACK_DAYS,
} from './views.js';

export interface AppDeps {
  store: Store & AccountStore;
  verifier: TokenVerifier;
  /** Display names and "sign out everywhere" in Firebase itself; without it only KopiChat's own records change. */
  authAdmin?: AuthAdmin;
  recordings?: MediaReader;
  now?: () => Date;
  newId?: () => string;
  logger?: boolean;
  /** Browser origins allowed to call this API. Empty means same-origin only. */
  corsOrigins?: string[];
  /** Without it the spend route reports nothing, which is what local development wants. */
  spend?: SpendSettings;
  /** Lets "Call now" refuse up front when the voice gateway is known to be unavailable. */
  gateway?: GatewayPolicy;
  /**
   * Staff asking KopiChat to call now: the telephony service's dial queue. Without it the
   * route answers 503, which is what local development wants.
   */
  calls?: { queue: TaskQueue; cooldownMs: number };
  /**
   * Drafts follow-up questions staff ask for. Without it the routes answer 503 and the case
   * page does not offer the question, which is what local development wants.
   */
  followUps?: { writer: QuestionWriter };
}

export { HttpError, ORG_HEADER };

function requireFamily(req: FastifyRequest): FamilyPrincipal {
  const id = assertSignedIn(req);
  const contacts = extractNokContacts(id);
  if (contacts.length === 0) throw new HttpError(403, 'Sign in with a verified phone number or email');
  return { kind: 'family', uid: id.uid, contacts };
}

/** A senior, case or held message of another organization is answered exactly like a missing one. */
function assertSameOrg(orgId: string | undefined, staff: StaffPrincipal, what: string): void {
  if (orgId !== staff.orgId) throw new NotFoundError(what);
}

/**
 * Changing a senior's record, and who in their family can read about them, is for the staff
 * member responsible for them. Checked inside the store's transaction.
 */
function assertOwner(r: Resident, staffUid: string): void {
  if (isResidentCoordinator(r, staffUid)) return;
  if (!r.owner) throw new HttpError(403, 'Nobody is responsible for this senior yet. Take them on first.', 'unassigned');
  const who = r.owner.name ?? r.owner.email ?? 'another member of staff';
  throw new HttpError(403, `Only the staff member responsible for ${r.name} (${who}) can change this.`, 'not_owner');
}

/** Whoever is responsible is in charge and gets alerts, so they need a phone number on their account first. */
function inChargeOrRefuse(staff: StaffActor, self: boolean): ResponsibleStaff {
  if (hasStaffPhone(staff)) return staff;
  throw new HttpError(
    409,
    self
      ? 'Add your phone number in Your account first. Alerts about the seniors you are responsible for go to it.'
      : `${staff.name ?? staff.email ?? 'That member of staff'} has not added a phone number to their account yet, so alerts could not reach them.`,
    'staff_phone_missing',
  );
}

/** Admins can correct any senior's record, whoever is responsible; family access stays with the owner. */
function assertMayEdit(r: Resident, staff: StaffPrincipal): void {
  if (hasMinimumRole(staff.role, 'admin')) return;
  assertOwner(r, staff.uid);
}

function resolveLocale(): Locale {
  return 'en';
}

export function createApiServer(deps: AppDeps): FastifyInstance {
  const { store, verifier } = deps;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 5 * 1024 * 1024 });

  app.decorateRequest('identity', null);
  app.decorateRequest('staff', null);
  app.decorateRequest('maskPhones', false);

  // One place for every route, so a route added later cannot forget to redact demo phone numbers.
  app.addHook('preSerialization', async (req, _reply, payload) => (req.maskPhones ? redactPhonesInObject(payload) : payload));

  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && deps.corsOrigins?.includes(origin)) {
      reply.header('access-control-allow-origin', origin);
      reply.header('vary', 'Origin');
      reply.header('access-control-allow-headers', `Authorization, Content-Type, ${ORG_HEADER}`);
      reply.header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return reply.status(204).send();
    if (!req.url.startsWith('/api/')) return;
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw new HttpError(401, 'Missing bearer token');
    try {
      req.identity = buildCallerIdentity(await verifier.verify(header.slice(7)));
    } catch {
      throw new HttpError(401, 'Invalid token');
    }
  });

  /**
   * Being staff means belonging to an organization: membership is read on every request, so
   * removing someone, disabling them, or signing them out everywhere takes effect immediately.
   */
  const requireStaff = async (req: FastifyRequest): Promise<StaffPrincipal> => {
    if (req.staff) return req.staff;
    const id = assertVerifiedStaffEmail(req);
    const requested = req.headers[ORG_HEADER];
    let membership;
    if (typeof requested === 'string' && requested !== '') {
      if (!ID.test(requested)) throw new HttpError(400, 'Unknown organization', 'organization_invalid');
      membership = await store.getMembership(requested, id.uid);
      if (!membership) throw new HttpError(403, 'You are not a member of this organization.', 'not_a_member');
    } else {
      const all = await store.listMembershipsByUser(id.uid);
      const active = all.filter((m) => m.status === 'active');
      if (active.length > 1) throw new HttpError(400, 'Choose which organization to act for.', 'organization_required');
      membership = active[0] ?? all[0];
      if (!membership) throw new HttpError(403, 'This account does not belong to an organization yet.', 'no_organization');
    }
    if (membership.status !== 'active') {
      throw new HttpError(403, 'Your access to this organization has been turned off. Ask one of its admins.', 'membership_disabled');
    }
    if (membership.sessionsValidAfter && (id.authTime ?? 0) < Date.parse(membership.sessionsValidAfter)) {
      throw new HttpError(401, 'You were signed out on every device. Sign in again.', 'session_revoked');
    }
    const org = await store.getOrganization(membership.orgId);
    if (!org) throw new HttpError(403, 'You are not a member of this organization.', 'not_a_member');
    if (org.status !== 'active') throw new HttpError(403, 'This organization is suspended. Contact KopiChat support.', 'organization_suspended');
    req.maskPhones ||= isSandboxOrg(org);
    req.staff = {
      kind: 'staff',
      uid: id.uid,
      email: id.email,
      // The name set in KopiChat wins over the one in the token, which is only refreshed hourly.
      ...((membership.name ?? id.name) ? { name: membership.name ?? id.name } : {}),
      ...(membership.phone ? { phone: membership.phone } : {}),
      ...(membership.sms ? { sms: membership.sms } : {}),
      orgId: org.id,
      role: membership.role,
      org,
    };
    return req.staff;
  };

  /**
   * Written after the change it records has been saved. A failed write is logged rather than
   * undoing a change that already happened, so the log can miss an entry but never invent one.
   */
  const audit = async (req: FastifyRequest, orgId: string, actor: StaffRef, input: AuditInput): Promise<void> => {
    try {
      await store.appendAudit(composeAuditRecord(orgId, actor, input, now(), newId()));
    } catch (err) {
      req.log.error({ orgId, action: input.action, err: (err as Error).message }, 'audit_write_failed');
    }
  };
  const auditAs = (req: FastifyRequest, staff: StaffPrincipal, input: AuditInput) => audit(req, staff.orgId, toStaffActorRef(staff), input);

  mountAccountEndpoints(app, { store, authAdmin: deps.authAdmin, now, newId, requireStaff, audit });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: 'validation', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    if (err instanceof NotFoundError) return reply.status(404).send({ error: err.message });
    if (err instanceof HttpError) return reply.status(err.statusCode).send({ error: err.message, ...(err.reason ? { reason: err.reason } : {}) });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.status(status).send({ error: (err as Error).message });
    req.log.error(err);
    return reply.status(500).send({ error: 'Internal error' });
  });

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/health', async () => ({ ok: true }));
  app.get('/privacy-notice', async () => PDPA_PRIVACY_NOTICE);

  // ---- Staff: seniors (USR-01..04) ----

  /** Only an active member of the same organization can be put in charge, and only by an admin unless it is themselves. */
  const memberInCharge = async (staff: StaffPrincipal, uid: string | undefined): Promise<ResponsibleStaff> => {
    if (!uid || uid === staff.uid) return inChargeOrRefuse(staff, true);
    enforceOrgRole(staff, 'admin');
    const member = await store.getMembership(staff.orgId, uid);
    if (!member || member.status !== 'active') throw new HttpError(409, 'Choose an active member of this organization.', 'not_active_member');
    const { email, name, phone, sms } = member;
    return inChargeOrRefuse({ uid, email, ...(name ? { name } : {}), ...(phone ? { phone } : {}), ...(sms ? { sms } : {}) }, false);
  };

  app.post('/api/residents', async (req, reply) => {
    const staff = await requireStaff(req);
    const input = validatePayload(residentInputSchema, expandSandboxDestinations(staff.org, req.body));
    verifySandboxNumbers(staff.org, { phone: input.phone, familySms: input.family?.sms });
    const { limits } = staff.org.billing;
    if ((await store.listResidents(staff.orgId)).length >= limits.residents) {
      throw new HttpError(409, `This plan allows ${limits.residents} residents. Contact KopiChat to raise the limit.`, 'resident_limit');
    }
    const inCharge = await memberInCharge(staff, input.staffUid);
    const resident = createSeniorProfile(input, newId(), staff.orgId, now(), staff, inCharge);
    await store.createResident(resident);
    await auditAs(req, staff, {
      action: 'resident.created',
      target: { type: 'resident', id: resident.id, label: resident.name },
      ...(inCharge.uid !== staff.uid ? { detail: { owner: inCharge.uid, ownerName: inCharge.name ?? inCharge.email ?? null } } : {}),
    });
    return reply.status(201).send(resident);
  });

  app.get('/api/residents', async (req) => {
    const staff = await requireStaff(req);
    return { residents: await store.listResidents(staff.orgId) };
  });

  /** The test phones a demo organization's forms offer in place of typed-in numbers. */
  app.get('/api/demo-destinations', async (req) => {
    const staff = await requireStaff(req);
    return presentSandboxDestinations(staff.org);
  });

  const getResidentOr404 = async (id: string, staff: StaffPrincipal): Promise<Resident> => {
    const r = await store.getResident(id);
    if (!r) throw new NotFoundError('Resident');
    assertSameOrg(r.orgId, staff, 'Resident');
    return r;
  };

  /** Every change to a senior goes through here, so the organization check sits inside the transaction. */
  const updateOwnResident = (id: string, staff: StaffPrincipal, fn: (r: Resident) => Resident) =>
    store.updateResident(id, (r) => {
      assertSameOrg(r.orgId, staff, 'Resident');
      return fn(r);
    });

  app.get<{ Params: { id: string } }>('/api/residents/:id', async (req) => {
    const staff = await requireStaff(req);
    return getResidentOr404(req.params.id, staff);
  });

  app.patch<{ Params: { id: string } }>('/api/residents/:id', async (req) => {
    const staff = await requireStaff(req);
    const patch = validatePayload(residentPatchSchema, expandSandboxDestinations(staff.org, req.body));
    verifySandboxNumbers(staff.org, { phone: patch.phone, familySms: patch.family?.sms });
    let owner: Resident['owner'];
    let withdrawal: 'calls' | 'family' | 'both' | undefined;
    const saved = await updateOwnResident(req.params.id, staff, (r) => {
      assertMayEdit(r, staff);
      owner = r.owner;
      const next = updateSeniorProfile(r, patch, now(), staff.uid, staff.name ?? staff.email);
      const calls = r.callConsent?.lastWithdrawal?.revision !== next.callConsent?.lastWithdrawal?.revision;
      const family = r.consent?.lastWithdrawal?.revision !== next.consent?.lastWithdrawal?.revision;
      withdrawal = calls ? (family ? 'both' : 'calls') : family ? 'family' : undefined;
      return next;
    });
    const ownerUid = (owner as Resident['owner'])?.uid;
    await auditAs(req, staff, {
      action: 'resident.updated',
      target: { type: 'resident', id: saved.id, label: saved.name },
      detail: {
        fields: Object.keys(patch).sort().join(','),
        ...(withdrawal ? { withdrawal } : {}),
        ...(ownerUid !== staff.uid ? { asAdmin: true, owner: ownerUid ?? null } : {}),
      },
    });
    return saved;
  });

  // ---- Staff: who is responsible for a senior ----

  app.post<{ Params: { id: string } }>('/api/residents/:id/owner', async (req) => {
    const staff = await requireStaff(req);
    const inCharge = inChargeOrRefuse(staff, true);
    let changed = false;
    const saved = await updateOwnResident(req.params.id, staff, (r) => {
      changed = false;
      if (isResidentCoordinator(r, staff.uid)) return r;
      if (r.owner) {
        const who = r.owner.name ?? r.owner.email ?? 'Another member of staff';
        throw new HttpError(409, `${who} is already responsible for ${r.name}. Ask them to hand ${r.preferredName} over.`, 'owned_by_other');
      }
      changed = true;
      return takeSeniorOwnership(r, inCharge, now());
    });
    if (changed) {
      await auditAs(req, staff, {
        action: 'resident.owner_changed',
        target: { type: 'resident', id: saved.id, label: saved.name },
        detail: { to: staff.uid, toName: staff.name ?? staff.email },
      });
    }
    return saved;
  });

  app.delete<{ Params: { id: string } }>('/api/residents/:id/owner', async (req) => {
    const staff = await requireStaff(req);
    const saved = await updateOwnResident(req.params.id, staff, (r) => {
      assertOwner(r, staff.uid);
      return unassignSeniorOwner(r, now());
    });
    await auditAs(req, staff, {
      action: 'resident.owner_changed',
      target: { type: 'resident', id: saved.id, label: saved.name },
      detail: { from: staff.uid, fromName: staff.name ?? staff.email },
    });
    return saved;
  });

  app.put<{ Params: { id: string } }>('/api/residents/:id/owner', async (req) => {
    const staff = await requireStaff(req);
    enforceOrgRole(staff, 'admin');
    const { uid } = validatePayload(ownerAssignSchema, req.body);
    const member = await memberInCharge(staff, uid);
    let from: Resident['owner'];
    let changed = false;
    const saved = await updateOwnResident(req.params.id, staff, (r) => {
      changed = false;
      if (isResidentCoordinator(r, uid)) return r;
      from = r.owner;
      changed = true;
      return reassignSeniorOwner(r, member, now());
    });
    if (changed) {
      const previous = from as Resident['owner'];
      await auditAs(req, staff, {
        action: 'resident.owner_changed',
        target: { type: 'resident', id: saved.id, label: saved.name },
        detail: {
          to: uid,
          toName: member.name ?? member.email ?? uid,
          ...(previous ? { from: previous.uid, fromName: previous.name ?? previous.email ?? previous.uid } : {}),
        },
      });
    }
    return saved;
  });

  // ---- Staff: which family accounts can open a senior's dashboard (FAM-01) ----

  const grantRefusal = (outcome: GrantOutcome): Error | null => {
    if (outcome === 'family_contact') return new HttpError(409, 'This is the family contact’s address, which can already open the dashboard.', 'family_contact');
    if (outcome === 'full') return new HttpError(409, `Up to ${FAMILY_ACCESS_MAX} family accounts can have access. Remove one first.`, 'access_full');
    return null;
  };
  const revokeRefusal = (outcome: RevokeOutcome): Error | null => {
    if (outcome === 'family_contact') return new HttpError(409, 'This is the family contact’s address. Change the family contact to remove it.', 'family_contact');
    if (outcome === 'not_found') return new NotFoundError('Family access');
    return null;
  };

  app.post<{ Params: { id: string } }>('/api/residents/:id/family-access', async (req, reply) => {
    const staff = await requireStaff(req);
    const { email } = validatePayload(familyAccessSchema, req.body);
    let outcome: GrantOutcome = 'added';
    const saved = await updateOwnResident(req.params.id, staff, (r) => {
      assertOwner(r, staff.uid);
      const result = addNokViewer(r, email, staff.uid, now());
      const refusal = grantRefusal(result.outcome);
      if (refusal) throw refusal;
      outcome = result.outcome;
      return result.resident;
    });
    if (outcome === 'added') {
      await auditAs(req, staff, {
        action: 'resident.family_access_granted',
        target: { type: 'resident', id: saved.id, label: saved.name },
        detail: { email },
      });
    }
    return reply.status(outcome === 'added' ? 201 : 200).send({ outcome, familyAccess: saved.familyAccess ?? [] });
  });

  app.delete<{ Params: { id: string; email: string } }>('/api/residents/:id/family-access/:email', async (req) => {
    const staff = await requireStaff(req);
    const { email } = validatePayload(familyAccessSchema, { email: req.params.email });
    let outcome: RevokeOutcome = 'removed';
    const saved = await updateOwnResident(req.params.id, staff, (r) => {
      assertOwner(r, staff.uid);
      const result = removeNokViewer(r, email, now());
      const refusal = revokeRefusal(result.outcome);
      if (refusal) throw refusal;
      outcome = result.outcome;
      return result.resident;
    });
    await auditAs(req, staff, {
      action: 'resident.family_access_revoked',
      target: { type: 'resident', id: saved.id, label: saved.name },
      detail: { email },
    });
    return { outcome, familyAccess: saved.familyAccess ?? [] };
  });

  app.post<{ Params: { id: string } }>('/api/residents/:id/calls/import', async (req, reply) => {
    const staff = await requireStaff(req);
    const input = validatePayload(callImportSchema, req.body);
    const r = await getResidentOr404(req.params.id, staff);
    const at = now();
    const calls = createImportedCallRecords(r, input, newId, at).map((call) => {
      const media = checkCallMediaExpiry(call, staff.org.callMediaRetention, at);
      return media.expired ? purgeExpiredTranscriptText({ ...call, mediaExpiredAt: media.expiresAt ?? at.toISOString() }) : call;
    });
    await store.addCalls(calls);
    return reply.status(201).send({ imported: calls.length, usableForBaseline: calls.filter((c) => c.speech?.usable).length });
  });

  // ---- Staff: ask KopiChat to call a senior now ----

  const callRefusal = async (r: Resident, staff: StaffPrincipal, t: Date): Promise<HttpError | null> => {
    if (r.synthetic) return new HttpError(409, 'This is a synthetic demo senior, not a real person, so KopiChat does not call them', 'synthetic');
    if (!r.active) return new HttpError(409, 'Calls are paused for this senior. Resume them first.', 'paused');
    if (!hasRecordedConsent(r.callConsent)) return new HttpError(409, 'The senior has not agreed to calls from KopiChat yet', 'consent_required');
    if (!isOrgVerifiedForOutreach(staff.org)) {
      return new HttpError(409, 'KopiChat has not verified your organization yet, so it does not call seniors for it', 'organization_unverified');
    }
    if (!isTargetAddressPermitted(staff.org, 'voice', r.phone)) {
      return new HttpError(409, "This is a demo organization, and this senior's number is not one of its registered test phones", 'destination_not_allowed');
    }
    if (deps.spend) {
      const month = currentBudgetMonth(t);
      const ledger = (await store.getSpendLedger(month)) ?? initMonthlyBudget(month, t.toISOString());
      if (evaluateMonthlyBudget(ledger, deps.spend.policy).paused) {
        return new HttpError(409, "This month's AI budget is used up, so KopiChat is not placing calls", 'budget_exhausted');
      }
    }
    if (deps.gateway && checkVoiceAvailability(await store.getGatewayBreaker(), t, deps.gateway) === 'down') {
      return new HttpError(409, "KopiChat's conversations are not working at the moment, so the call would only end in an apology", 'gateway_unavailable');
    }
    return null;
  };

  app.post<{ Params: { id: string } }>('/api/residents/:id/calls', async (req, reply) => {
    const staff = await requireStaff(req);
    if (!deps.calls) throw new HttpError(503, 'Calling from this screen is not set up on this server', 'not_configured');
    const { queue, cooldownMs } = deps.calls;
    const r = await getResidentOr404(req.params.id, staff);
    const t = now();
    const refusal = await callRefusal(r, staff, t);
    if (refusal) throw refusal;
    const consentRevision = consentWithdrawalCount(r.callConsent);

    const last = r.lastStaffCall;
    const lastCall = last ? await store.getCall(r.id, last.callId) : null;
    const lastFaulted = last
      ? lastCall
        ? !!lastCall.failure
        : t.getTime() - Date.parse(last.at) > STAFF_REQUEST_HOLD_MS
      : false;

    type Outcome = { kind: 'busy'; callId: string } | { kind: 'cooldown'; ms: number } | { kind: 'ok'; callId: string; date: string; seq: number };
    let outcome = { kind: 'busy', callId: '' } as Outcome;
    let previous: Resident['lastStaffCall'];
    await updateOwnResident(r.id, staff, (cur) => {
      if (!cur.active) throw new HttpError(409, 'Calls are paused for this senior.', 'paused');
      if (!isCallConsentValid(cur.callConsent, consentRevision)) {
        throw new HttpError(409, 'Call approval changed. Refresh the senior’s details before requesting a call.', 'consent_required');
      }
      previous = cur.lastStaffCall;
      if (isLineOccupied(cur.callSlot, t)) {
        outcome = { kind: 'busy', callId: cur.callSlot!.callId };
        return cur;
      }
      const faulted = lastFaulted && cur.lastStaffCall?.callId === last?.callId;
      const wait = faulted ? 0 : remainingManualCallWaitMs(cur.lastStaffCall?.at, t, cooldownMs);
      if (wait > 0) {
        outcome = { kind: 'cooldown', ms: wait };
        return cur;
      }
      const date = formatZonedCalendarDate(t, cur.timeZone);
      const seq = nextManualCallNumber(date, cur.lastStaffCall?.callId);
      const callId = buildManualCallId(date, seq);
      outcome = { kind: 'ok', callId, date, seq };
      return {
        ...cur,
        callSlot: acquireLineLock(undefined, callId, t, STAFF_REQUEST_HOLD_MS)!,
        lastStaffCall: { callId, at: t.toISOString(), requestedBy: staff.uid, ...(consentRevision ? { consentRevision } : {}) },
      };
    });
    if (outcome.kind === 'busy') {
      return reply.status(409).send({ error: `KopiChat is already on the phone to ${r.name}, or about to be`, reason: 'call_in_progress', callId: outcome.callId });
    }
    if (outcome.kind === 'cooldown') {
      const sec = Math.ceil(outcome.ms / 1000);
      return reply
        .status(429)
        .header('retry-after', String(sec))
        .send({ error: `KopiChat called ${r.name} a few minutes ago. You can ask again in ${Math.ceil(sec / 60)} min.`, reason: 'cooldown', retryAfterSec: sec });
    }

    const { callId, date, seq } = outcome;
    try {
      await queue.enqueue(buildManualDialTask(r.id, date, seq, staff.uid, consentRevision));
    } catch (err) {
      await store.updateResident(r.id, (cur) => {
        if (cur.lastStaffCall?.callId !== callId) return cur;
        const { callSlot, lastStaffCall: _last, ...rest } = cur;
        return { ...rest, ...(callSlot && callSlot.callId !== callId ? { callSlot } : {}), ...(previous ? { lastStaffCall: previous } : {}) };
      });
      req.log.error({ residentId: r.id, callId, err: (err as Error).message }, 'could not queue a staff call');
      throw new HttpError(503, 'The call could not be queued. Please try again.', 'queue_unavailable');
    }
    req.log.info({ residentId: r.id, callId, by: staff.uid }, 'staff asked KopiChat to call');
    return reply.status(202).send({ callId, status: 'requested' });
  });

  app.get<{ Params: { id: string; callId: string } }>('/api/residents/:id/calls/:callId', async (req) => {
    const staff = await requireStaff(req);
    if (!ID.test(req.params.callId)) throw new NotFoundError('Call');
    const r = await getResidentOr404(req.params.id, staff);
    const view = presentManualCallStatus(req.params.callId, await store.getCall(r.id, req.params.callId), r, now());
    if (!view) throw new NotFoundError('Call');
    return view;
  });

  const getStaffCall = async (id: string, callId: string, staff: StaffPrincipal) => {
    if (!ID.test(callId)) throw new NotFoundError('Call');
    const r = await getResidentOr404(id, staff);
    const call = await store.getCall(r.id, callId);
    if (!call) throw new NotFoundError('Call');
    return call;
  };

  const requireRetainedMedia = (call: CallRecord, retention: CallMediaRetention | undefined) => {
    const media = checkCallMediaExpiry(call, retention, now());
    if (media.expired) throw new HttpError(410, 'The retention period for this call has ended.', 'media_expired');
    return media;
  };

  app.get<{ Params: { id: string; callId: string } }>('/api/residents/:id/calls/:callId/transcript', async (req) => {
    const staff = await requireStaff(req);
    const call = await getStaffCall(req.params.id, req.params.callId, staff);
    requireRetainedMedia(call, staff.org.callMediaRetention);
    return { transcript: call.transcript ?? [] };
  });

  app.get<{ Params: { id: string; callId: string } }>('/api/residents/:id/calls/:callId/recording', async (req, reply) => {
    const staff = await requireStaff(req);
    const part = validatePayload(recordingPartSchema, req.query);
    const call = await getStaffCall(req.params.id, req.params.callId, staff);
    requireRetainedMedia(call, staff.org.callMediaRetention);
    if (!call.audioUri || !deps.recordings) throw new NotFoundError('Recording');
    const stream = await deps.recordings.open(call.audioUri).catch((err: unknown) => {
      if (Number((err as { code?: unknown })?.code) === 404) throw new NotFoundError('Recording');
      throw err;
    });
    try {
      const org = await store.getOrganization(staff.orgId);
      if (!org || org.status !== 'active') throw new NotFoundError('Recording');
      const { expiresAt } = requireRetainedMedia(call, org.callMediaRetention);
      if (expiresAt) {
        const remaining = Date.parse(expiresAt) - now().getTime();
        if (remaining <= 0) throw new HttpError(410, 'The retention period for this call has ended.', 'media_expired');
        if (part.startMs === undefined && remaining <= 2_147_483_647) {
          const timer = setTimeout(() => stream.destroy(new Error('Recording retention ended')), remaining);
          timer.unref();
          stream.once('close', () => clearTimeout(timer));
        }
      }
      if (part.startMs !== undefined) return reply.type('audio/wav').send(await extractWavClip(stream, part.startMs, part.endMs!));
      return reply.type('audio/wav').send(stream);
    } catch (err) {
      stream.destroy();
      throw err;
    }
  });

  // ---- Staff: triage queue and cases (QUE-01..03) ----

  const recentCalls = (residents: Resident[], since: Date) =>
    Promise.all(
      residents.filter((r) => r.active).map(async (r) => ({ resident: r, calls: await store.listCalls(r.id, { since: since.toISOString() }) })),
    );

  app.get('/api/queue', async (req) => {
    const staff = await requireStaff(req);
    const { includeClosed, rule } = validatePayload(queueQuerySchema, req.query);
    const [openCases, residents] = await Promise.all([store.listOpenCases(staff.orgId), store.listResidents(staff.orgId)]);
    const t = now();
    const entries = await recentCalls(residents, new Date(t.getTime() - Math.max(UNREACHED_LOOKBACK_DAYS, INCOMPLETE_DAYS) * 86_400_000));
    const byId = new Map(residents.map((r) => [r.id, r]));
    const filteredOpen = rule ? openCases.filter((c) => c.rule === rule) : openCases;
    const openItems = presentTriageQueue(filteredOpen, byId, t);
    const cases = includeClosed === 'true' ? (await Promise.all(residents.map((r) => store.listCasesByResident(r.id)))).flat() : null;
    const filteredCases = cases && rule ? cases.filter((c) => c.rule === rule) : cases;
    return {
      items: filteredCases ? presentTriageQueue(filteredCases, byId, t) : openItems,
      summary: {
        needsAttention: openItems.filter((c) => c.urgency !== 'watch').length,
        monitor: openItems.filter((c) => c.urgency === 'watch').length,
        residents: residents.length,
      },
      legend: buildTriageLegend(),
      unreached: presentMissedCheckIns(entries, t),
      incomplete: presentIncompleteReviews(entries, t, staff.org.callMediaRetention),
    };
  });

  app.get('/api/incomplete-analyses', async (req) => {
    const staff = await requireStaff(req);
    const t = now();
    const entries = await recentCalls(await store.listResidents(staff.orgId), new Date(t.getTime() - INCOMPLETE_DAYS * 86_400_000));
    return presentIncompleteReviews(entries, t, staff.org.callMediaRetention);
  });

  app.post<{ Params: { id: string; callId: string } }>('/api/residents/:id/calls/:callId/reanalysis', async (req, reply) => {
    const staff = await requireStaff(req);
    if (!ID.test(req.params.callId)) throw new NotFoundError('Call');
    const r = await getResidentOr404(req.params.id, staff);
    if (!r.active) throw new HttpError(409, 'Calls are paused for this senior, so the call cannot be analyzed again until they are resumed');
    const existing = await store.getCall(r.id, req.params.callId);
    if (!existing) throw new NotFoundError('Call');
    requireRetainedMedia(existing, staff.org.callMediaRetention);
    const requestedAt = now().toISOString();
    let outcome = 'requested' as 'requested' | 'already_pending' | 'complete';
    await store.updateCall(r.id, existing.id, (c) => {
      requireRetainedMedia(c, staff.org.callMediaRetention);
      outcome = c.analysisPending ? 'already_pending' : extractReviewGaps(c).length === 0 ? 'complete' : 'requested';
      return outcome === 'requested' ? { ...c, analysisPending: true, reanalysis: { requestedAt, requestedBy: staff.uid } } : null;
    });
    if (outcome === 'complete') throw new HttpError(409, 'This call was fully analyzed; there is nothing to check again');
    if (outcome === 'already_pending') return reply.status(202).send({ status: 'already_pending' });
    req.log.info({ residentId: r.id, callId: existing.id, by: staff.uid }, 'reanalysis requested');
    return reply.status(202).send({ status: 'requested', requestedAt });
  });

  app.get('/api/spend', async (req) => {
    await requireStaff(req);
    if (!deps.spend) return null;
    const month = currentBudgetMonth(now());
    const ledger = (await store.getSpendLedger(month)) ?? initMonthlyBudget(month, now().toISOString());
    return presentBudgetNotice(ledger, deps.spend.policy);
  });

  app.get<{ Params: { id: string } }>('/api/cases/:id', async (req) => {
    const staff = await requireStaff(req);
    const c = await store.getCase(req.params.id);
    if (!c) throw new NotFoundError('Case');
    assertSameOrg(c.orgId, staff, 'Case');
    const resident = getResidentOr404(c.residentId, staff);
    const [r, residentCases, calls, events] = await Promise.all([
      resident,
      store.listCasesByResident(c.residentId),
      resident.then((found) => fetchSeniorSpeechHistory(store, found)),
      store.listCaseEvents(c.id),
    ]);
    const evidenceCalls = new Map(calls.map((call) => [call.id, call]));
    const linkedIds = [
      ...new Set([
        ...c.detections.flatMap((d) => d.evidence.map((e) => e.callId)),
        ...(c.followUps ?? []).flatMap((f) => (f.result?.callId ? [f.result.callId] : [])),
      ]),
    ];
    const missing = linkedIds.filter((id) => !evidenceCalls.has(id) && ID.test(id));
    for (const call of await Promise.all(missing.map((id) => store.getCall(r.id, id)))) {
      if (call) evidenceCalls.set(call.id, call);
    }
    const org = await store.getOrganization(staff.orgId);
    if (!org || org.status !== 'active') throw new NotFoundError('Case');
    return presentCaseDetail(c, r, residentCases, calls, events, now(), org.callMediaRetention, evidenceCalls, {
      followUps: Boolean(deps.followUps?.writer),
    });
  });

  mountFollowUpEndpoints(app, {
    store,
    ...(deps.followUps ? { writer: deps.followUps.writer } : {}),
    ...(deps.spend ? { spend: deps.spend } : {}),
    now,
    newId,
    requireStaff,
    audit: auditAs,
    localeOf: resolveLocale,
  });

  app.post<{ Params: { id: string } }>('/api/cases/:id/claim', async (req) => {
    const staff = await requireStaff(req);
    let claimed = false;
    const saved = await store.mutateCase(req.params.id, (c) => {
      assertSameOrg(c.orgId, staff, 'Case');
      if (c.status === 'closed') throw new HttpError(409, 'This case has already been closed.', 'case_closed');
      const update = applyCaseReviewUpdate(c, { status: 'in_progress' }, staff, now(), newId);
      claimed = update.events.length > 0;
      return update;
    });
    if (claimed) {
      await auditAs(req, staff, {
        action: 'case.updated',
        target: { type: 'case', id: saved.id },
        detail: { fields: 'assignment,status' },
      });
    }
    return { status: saved.status, statusLabel: CASE_STATUS_LABELS[saved.status], assignment: saved.assignment };
  });

  app.patch<{ Params: { id: string } }>('/api/cases/:id', async (req) => {
    const staff = await requireStaff(req);
    const update = validatePayload(caseUpdateSchema, req.body);
    const saved = await store.mutateCase(req.params.id, (c) => {
      assertSameOrg(c.orgId, staff, 'Case');
      return applyCaseReviewUpdate(c, update, staff, now(), newId);
    });
    await auditAs(req, staff, {
      action: 'case.updated',
      target: { type: 'case', id: req.params.id },
      detail: { fields: Object.keys(update).filter((k) => k !== 'reason').sort().join(',') },
    });
    const { detections: _detections, ...metadata } = saved;
    return metadata;
  });

  // ---- Next-of-kin dashboard (FAM-01..04) ----

  const familyResidents = async (req: FastifyRequest, contacts: string[]): Promise<Resident[]> => {
    const lists = await Promise.all(contacts.map((c) => store.findResidentsByFamilyContact(c)));
    const residents = [...new Map(lists.flat().map((r) => [r.id, r])).values()];
    const orgIds = [...new Set(residents.map((r) => r.orgId).filter(Boolean))];
    const orgs = (await Promise.all(orgIds.map((id) => store.getOrganization(id)))).filter((o): o is Organization => isOrgVerifiedForOutreach(o));
    req.maskPhones ||= orgs.some(isSandboxOrg);
    const verified = new Set(orgs.map((o) => o.id));
    return residents.filter((r) => verified.has(r.orgId));
  };

  app.get('/api/family/residents', async (req) => {
    const fam = requireFamily(req);
    const residents = await familyResidents(req, fam.contacts);
    return { residents: residents.map((r) => ({ id: r.id, name: r.name, portrait: r.portrait ?? null })) };
  });

  app.get<{ Params: { id: string } }>('/api/family/residents/:id/dashboard', async (req) => {
    const fam = requireFamily(req);
    const r = await store.getResident(req.params.id);
    const org = r?.orgId ? await store.getOrganization(r.orgId) : null;
    if (!r || !r.familyLookup.some((c) => fam.contacts.includes(c)) || !isOrgVerifiedForOutreach(org)) {
      throw new NotFoundError('Resident');
    }
    req.maskPhones ||= isSandboxOrg(org);
    const t = now();
    const since = new Date(t.getTime() - FAMILY_WINDOW_DAYS * 86_400_000).toISOString();
    const [calls, cases] = await Promise.all([store.listCalls(r.id, { since }), store.listCasesByResident(r.id)]);
    const current = await store.getResident(r.id);
    if (current?.orgId !== r.orgId || !current.familyLookup.some((c) => fam.contacts.includes(c))) {
      throw new NotFoundError('Resident');
    }
    return { ...presentNokDashboard(current, calls, cases, now()), receivesAlerts: matchesPrimaryNok(current, fam.contacts) };
  });

  // ---- Callback requests the senior made by phone ----

  const decide = async (
    id: string,
    visible: Map<string, Resident>,
    orgId: string | null,
    by: 'staff' | 'family',
    uid: string,
    decision: 'approve' | 'reject',
  ) => {
    const entry = await store.getOutbox(id);
    if (!entry || entry.kind !== 'contact_request' || !visible.has(entry.residentId) || (orgId !== null && entry.orgId !== orgId)) {
      throw new NotFoundError('Contact request');
    }
    const { outcome } = await resolveCallbackApproval(store, entry.id, {
      by,
      uid,
      at: now().toISOString(),
      decision: decision === 'approve' ? 'approved' : 'rejected',
    });
    return { outcome, residentId: entry.residentId };
  };

  const staffVisible = async (staff: StaffPrincipal) => new Map((await store.listResidents(staff.orgId)).map((r) => [r.id, r]));
  const familyVisible = async (req: FastifyRequest, fam: FamilyPrincipal) => new Map((await familyResidents(req, fam.contacts)).map((r) => [r.id, r]));

  app.get('/api/contact-requests', async (req) => {
    const staff = await requireStaff(req);
    return { requests: formatHeldCallbacks(await store.listOutboxAwaitingApproval(staff.orgId, 100), await staffVisible(staff)) };
  });

  app.post<{ Params: { id: string } }>('/api/contact-requests/:id', async (req) => {
    const staff = await requireStaff(req);
    const { decision } = validatePayload(contactDecisionSchema, req.body);
    const visible = await staffVisible(staff);
    const { outcome, residentId } = await decide(req.params.id, visible, staff.orgId, 'staff', staff.uid, decision);
    const r = visible.get(residentId);
    await auditAs(req, staff, {
      action: 'resident.contact_request_decided',
      target: { type: 'resident', id: residentId, ...(r ? { label: r.name } : {}) },
      detail: { decision, outcome },
    });
    return { outcome };
  });

  app.get('/api/family/contact-requests', async (req) => {
    const fam = requireFamily(req);
    const visible = await familyVisible(req, fam);
    const orgs = [...new Set([...visible.values()].map((r) => r.orgId))];
    const held = (await Promise.all(orgs.map((o) => store.listOutboxAwaitingApproval(o, 100)))).flat();
    return { requests: formatHeldCallbacks(held, visible) };
  });

  app.post<{ Params: { id: string } }>('/api/family/contact-requests/:id', async (req) => {
    const fam = requireFamily(req);
    const { decision } = validatePayload(contactDecisionSchema, req.body);
    const visible = await familyVisible(req, fam);
    const { outcome, residentId } = await decide(req.params.id, visible, null, 'family', fam.uid, decision);
    const r = visible.get(residentId);
    if (r?.orgId) {
      const email = req.identity?.email;
      await audit(req, r.orgId, { uid: fam.uid, ...(email ? { email } : {}) }, {
        action: 'resident.contact_request_decided',
        target: { type: 'resident', id: residentId, label: r.name },
        detail: { decision, outcome, by: 'family' },
      });
    }
    return { outcome };
  });

  app.post('/api/family/push-tokens', async (req, reply) => {
    const fam = requireFamily(req);
    const { token } = validatePayload(pushTokenSchema, req.body);
    const residents = (await familyResidents(req, fam.contacts)).filter((r) => matchesPrimaryNok(r, fam.contacts));
    await Promise.all(residents.map((r) => store.updateResident(r.id, (cur) => (matchesPrimaryNok(cur, fam.contacts) ? registerNokPushToken(cur, token) : cur))));
    return reply.status(204).send();
  });

  return app;
}
