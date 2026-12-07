import {
  cancelStaffFollowUp,
  confirmStaffFollowUp,
  currentBudgetMonth,
  estimateReviewMicros,
  evaluateMonthlyBudget,
  FOLLOW_UP_STATUS_LABELS,
  FOLLOW_UP_TOPICS,
  FOLLOW_UP_UNCONFIRMED_TEXT,
  initMonthlyBudget,
  isExpiredAskedFollowUp,
  isPendingFollowUp,
  MAX_FOLLOW_UP_ATTEMPTS,
  parseFollowUpTopics,
  recordDirectSpend,
  sanitizeFollowUpNote,
  validateStaffPrompt,
  type CallMediaRetention,
  type FollowUp,
  type FollowUpOutcome,
  type FollowUpTopic,
  type Locale,
  type SpendSettings,
} from '@kopichat/core';
import {
  allowsFollowUpPrompt,
  checkCallMediaExpiry,
  NotFoundError,
  type CallRecord,
  type CaseEvent,
  type Store,
  type StoredCase,
} from '@kopichat/store';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AuditInput } from './accounts.js';
import type { StaffPrincipal } from './auth.js';
import { HttpError } from './errors.js';
import { QuestionWriterError, type QuestionWriter } from './questionWriter.js';
import { validatePayload } from './request.js';

/** Drafts that fail the checks are asked for again this many times before staff are told to try again. */
const DRAFT_ATTEMPTS = 3;

export type FollowUpAvailability = 'available' | 'open' | 'closed' | 'emergency' | 'disabled';

/** Why AAC staff can or cannot ask for a new question on this case, so the page can say so. */
export function checkFollowUpEligibility(c: StoredCase, enabled: boolean): FollowUpAvailability {
  if (c.status === 'closed') return 'closed';
  if (!allowsFollowUpPrompt(c)) return 'emergency';
  if ((c.followUps ?? []).some(isPendingFollowUp)) return 'open';
  return enabled ? 'available' : 'disabled';
}

const AVAILABILITY_ERROR: Record<Exclude<FollowUpAvailability, 'available' | 'disabled'>, [string, string]> = {
  closed: ['This case has already been closed.', 'case_closed'],
  emergency: ['A follow-up question is not available for an emergency case. Contact the senior directly.', 'follow_up_emergency'],
  open: ['This case already has a follow-up question that is not settled. Settle or discard it first.', 'follow_up_open'],
};

function assertMayAsk(c: StoredCase, enabled: boolean): void {
  const state = checkFollowUpEligibility(c, enabled);
  if (state === 'available') return;
  if (state === 'disabled') throw new HttpError(503, 'Follow-up questions are not available on this server.', 'question_unavailable');
  throw new HttpError(409, ...AVAILABILITY_ERROR[state]);
}

export interface FollowUpView {
  id: string;
  topics: { id: FollowUpTopic; label: string }[];
  question: string;
  summary: string;
  status: FollowUp['status'];
  statusLabel: string;
  createdAt: string;
  createdBy: string;
  approvedAt: string | null;
  approvedBy: string | null;
  /** Calls it may still be put through, while it waits for one. */
  attemptsLeft: number;
  /** Staff may discard it while it waits, or when it has been `asked` for so long that review missed it. */
  discardable: boolean;
  askedAt: string | null;
  result: {
    at: string;
    outcome: FollowUpOutcome;
    /** The sentence staff read: the answer, or why there is none. */
    text: string;
    /** The senior's own words. Empty once the call's retention period has ended, like the transcript it comes from. */
    quote: string | null;
    callId: string | null;
    startMs: number | null;
    endMs: number | null;
    callAt: string | null;
    /** Whether the answer can be played through the recording endpoint, which checks retention again. */
    recordingAvailable: boolean;
    media: { expired: boolean; expiresAt: string | null };
  } | null;
}

/**
 * Staff only. The answer's recording is not linked here: the page plays it through the recording
 * endpoint, which checks the organization's retention period each time. The senior's words follow
 * the same period as the transcript they come from.
 */
export function presentFollowUp(
  f: FollowUp,
  calls: ReadonlyMap<string, CallRecord> | ReadonlyArray<CallRecord>,
  now: Date,
  retention?: CallMediaRetention,
): FollowUpView {
  const r = f.result;
  const call = r?.callId ? (Array.isArray(calls) ? calls.find((c) => c.id === r.callId) : (calls as ReadonlyMap<string, CallRecord>).get(r.callId)) : undefined;
  const media = call ? checkCallMediaExpiry(call, retention, now) : { expired: Boolean(r?.callId && retention), expiresAt: null };
  return {
    id: f.id,
    topics: f.topics.map((id) => ({ id, label: FOLLOW_UP_TOPICS.find((t) => t.id === id)?.label ?? id })),
    question: f.question,
    summary: f.summary,
    status: f.status,
    statusLabel: FOLLOW_UP_STATUS_LABELS[f.status],
    createdAt: f.createdAt,
    createdBy: f.createdBy.name,
    approvedAt: f.approvedAt ?? null,
    approvedBy: f.approvedBy?.name ?? null,
    attemptsLeft: f.status === 'approved' ? Math.max(0, MAX_FOLLOW_UP_ATTEMPTS - f.attempts) : 0,
    discardable: f.status === 'proposed' || f.status === 'approved' || isExpiredAskedFollowUp(f, now),
    askedAt: f.askedAt ?? null,
    result: r
      ? {
          at: r.at,
          outcome: r.outcome,
          text: r.outcome === 'answered' ? (r.answer ?? '') : FOLLOW_UP_UNCONFIRMED_TEXT[r.outcome],
          quote: media.expired ? '' : (r.quote ?? null),
          callId: r.callId ?? null,
          startMs: media.expired ? null : (r.startMs ?? null),
          endMs: media.expired ? null : (r.endMs ?? null),
          callAt: call?.startedAt ?? null,
          recordingAvailable: Boolean(r.outcome === 'answered' && call?.audioUri && !media.expired),
          media,
        }
      : null,
  };
}

export interface FollowUpRoutes {
  store: Store;
  writer?: QuestionWriter;
  /** Without it a draft is not charged to the month's ledger, which is what local development wants. */
  spend?: SpendSettings;
  now: () => Date;
  newId: () => string;
  requireStaff: (req: FastifyRequest) => Promise<StaffPrincipal>;
  audit: (req: FastifyRequest, staff: StaffPrincipal, input: AuditInput) => Promise<void>;
  localeOf: (req: FastifyRequest) => Locale;
}

const topicsSchema = z.object({ topics: z.array(z.string().max(40)).min(1).max(10) }).strict();
const approveSchema = z.object({ question: z.string().max(400) }).strict();

const actorOf = (staff: StaffPrincipal) => ({ uid: staff.uid, name: staff.name?.trim() || staff.email });

/** A case or follow-up of another organization is answered exactly like a missing one. */
function caseOf(c: StoredCase | null, staff: StaffPrincipal): StoredCase {
  if (!c || c.orgId !== staff.orgId) throw new NotFoundError('Case');
  return c;
}

function followUpOf(c: StoredCase, id: string): FollowUp {
  const f = c.followUps?.find((x) => x.id === id);
  if (!f) throw new NotFoundError('Follow-up');
  return f;
}

const withFollowUp = (c: StoredCase, next: FollowUp): StoredCase => ({ ...c, followUps: (c.followUps ?? []).map((f) => (f.id === next.id ? next : f)) });

/** Staff choose what to check, Gemini words the question, a person approves it, KopiChat asks it once. */
export function mountFollowUpEndpoints(app: FastifyInstance, ctx: FollowUpRoutes): void {
  const { store, writer, now, newId } = ctx;

  /** Charged, not reserved: the request has been made either way. A failed write must not fail the draft. */
  const chargeUsage = async (usage: { in: number; out: number } | undefined): Promise<void> => {
    if (!usage || !ctx.spend) return;
    const at = now();
    try {
      await store.mutateSpendLedger(currentBudgetMonth(at), (l) =>
        recordDirectSpend(l, estimateReviewMicros(usage.in, usage.out, ctx.spend!.prices), at),
      );
    } catch {
      // The month's total will be short by one request.
    }
  };

  /** The month's AI budget is shared with the calls, so a used-up budget stops drafting too. */
  const assertBudget = async (): Promise<void> => {
    if (!ctx.spend) return;
    const t = now();
    const month = currentBudgetMonth(t);
    const ledger = (await store.getSpendLedger(month)) ?? initMonthlyBudget(month, t.toISOString());
    if (evaluateMonthlyBudget(ledger, ctx.spend.policy).paused) {
      throw new HttpError(503, "This month's AI budget is used up, so a question cannot be drafted.", 'budget_exhausted');
    }
  };

  /** Words a question, checking it before anyone sees it; asks again when the wording is not allowed. */
  const draft = async (
    req: FastifyRequest,
    topics: FollowUpTopic[],
    locale: Locale,
    avoid: string[] = [],
  ): Promise<{ question: string; summary: string }> => {
    if (!writer) throw new HttpError(503, 'Follow-up questions are not available on this server.', 'question_unavailable');
    await assertBudget();
    const rejected = [...avoid];
    let failure: unknown;
    for (let attempt = 0; attempt < DRAFT_ATTEMPTS; attempt++) {
      let drafted;
      try {
        drafted = await writer.write({ topics, staffLocale: locale, avoid: [...rejected] });
      } catch (err) {
        if (err instanceof QuestionWriterError) await chargeUsage(err.usage);
        // The provider's message stays in the log; staff are told what they can do about it.
        req.log.warn({ err: (err as Error).message, attempt: attempt + 1 }, 'follow-up question could not be drafted');
        failure = err;
        if (err instanceof QuestionWriterError && err.retryable) continue;
        break;
      }
      await chargeUsage(drafted.usage);
      const checked = validateStaffPrompt(drafted.question);
      const summary = sanitizeFollowUpNote(drafted.summary);
      if (checked.ok && summary) return { question: checked.question, summary };
      rejected.push(drafted.question.slice(0, 160));
    }
    if (failure) throw new HttpError(502, 'Could not draft a question just now. Try again in a moment.', 'question_unavailable');
    throw new HttpError(502, 'Could not draft a suitable question. Try again, or choose different topics.', 'question_rejected');
  };

  const view = (f: FollowUp) => presentFollowUp(f, [], now());

  app.post<{ Params: { id: string } }>('/api/cases/:id/follow-ups', async (req, reply) => {
    const staff = await ctx.requireStaff(req);
    const input = validatePayload(topicsSchema, req.body);
    const topics = parseFollowUpTopics(input.topics);
    if (!topics) throw new HttpError(400, 'Choose between one and three topics from the list.', 'follow_up_topics');
    const locale = ctx.localeOf(req);
    assertMayAsk(caseOf(await store.getCase(req.params.id), staff), Boolean(writer));

    const { question, summary } = await draft(req, topics, locale);
    const f: FollowUp = {
      id: newId(),
      topics,
      question,
      summary,
      status: 'proposed',
      createdAt: now().toISOString(),
      createdBy: actorOf(staff),
      attempts: 0,
    };
    // Checked again in the transaction: a second draft may have landed while this one was being written.
    await store.mutateCase(req.params.id, (c) => {
      assertMayAsk(caseOf(c, staff), Boolean(writer));
      return { case: { ...c, followUps: [...(c.followUps ?? []), f] }, events: [] };
    });
    await ctx.audit(req, staff, {
      action: 'case.follow_up',
      target: { type: 'case', id: req.params.id },
      detail: { step: 'drafted', followUp: f.id, topics: topics.join(',') },
    });
    return reply.status(201).send({ followUp: view(f) });
  });

  app.post<{ Params: { id: string; fid: string } }>('/api/cases/:id/follow-ups/:fid/regenerate', async (req) => {
    const staff = await ctx.requireStaff(req);
    const locale = ctx.localeOf(req);
    const theCase = caseOf(await store.getCase(req.params.id), staff);
    const before = followUpOf(theCase, req.params.fid);
    // Drafting calls the model and is paid for, so a closed or emergency case is refused before it, not after.
    if (theCase.status === 'closed') throw new HttpError(409, ...AVAILABILITY_ERROR.closed);
    if (!allowsFollowUpPrompt(theCase)) throw new HttpError(409, ...AVAILABILITY_ERROR.emergency);
    if (before.status !== 'proposed') throw new HttpError(409, 'Only a question that is waiting for approval can be drafted again.', 'follow_up_not_proposed');

    const { question, summary } = await draft(req, before.topics, locale, [before.question]);
    let saved: FollowUp | undefined;
    await store.mutateCase(req.params.id, (c) => {
      const current = followUpOf(caseOf(c, staff), req.params.fid);
      if (current.status !== 'proposed') throw new HttpError(409, 'Only a question that is waiting for approval can be drafted again.', 'follow_up_not_proposed');
      saved = { ...current, question, summary };
      return { case: withFollowUp(c, saved), events: [] };
    });
    await ctx.audit(req, staff, { action: 'case.follow_up', target: { type: 'case', id: req.params.id }, detail: { step: 'redrafted', followUp: req.params.fid } });
    return { followUp: view(saved!) };
  });

  app.post<{ Params: { id: string; fid: string } }>('/api/cases/:id/follow-ups/:fid/approve', async (req) => {
    const staff = await ctx.requireStaff(req);
    const { question } = validatePayload(approveSchema, req.body);
    let saved: FollowUp | undefined;
    await store.mutateCase(req.params.id, (c) => {
      caseOf(c, staff);
      if (c.status === 'closed') throw new HttpError(409, AVAILABILITY_ERROR.closed[0], AVAILABILITY_ERROR.closed[1]);
      const f = followUpOf(c, req.params.fid);
      if (f.status !== 'proposed') throw new HttpError(409, 'This question is not waiting for approval.', 'follow_up_not_proposed');
      // What is approved is what the person read: if it was drafted again meanwhile, they must read the new wording.
      if (f.question !== question) {
        throw new HttpError(409, 'The question has changed since you opened it. Read the new wording before approving.', 'follow_up_changed');
      }
      const at = now().toISOString();
      saved = confirmStaffFollowUp(f, actorOf(staff), at);
      const event: CaseEvent = { id: newId(), caseId: c.id, at, actorUid: staff.uid, type: 'follow_up_approved', autoUrgency: c.autoUrgency, reason: f.question };
      return { case: withFollowUp(c, saved), events: [event] };
    });
    await ctx.audit(req, staff, { action: 'case.follow_up', target: { type: 'case', id: req.params.id }, detail: { step: 'approved', followUp: req.params.fid } });
    return { followUp: view(saved!) };
  });

  app.post<{ Params: { id: string; fid: string } }>('/api/cases/:id/follow-ups/:fid/discard', async (req) => {
    const staff = await ctx.requireStaff(req);
    let saved: FollowUp | undefined;
    await store.mutateCase(req.params.id, (c) => {
      caseOf(c, staff);
      const f = followUpOf(c, req.params.fid);
      if (f.status === 'asked' && !isExpiredAskedFollowUp(f, now())) {
        throw new HttpError(409, 'KopiChat is already asking this on a call, so it will be settled when that call has been reviewed.', 'follow_up_asked');
      }
      if (f.status !== 'proposed' && f.status !== 'approved' && f.status !== 'asked') {
        throw new HttpError(409, 'This question is already settled.', 'follow_up_settled');
      }
      const at = now().toISOString();
      saved = cancelStaffFollowUp(f, at);
      const event: CaseEvent = { id: newId(), caseId: c.id, at, actorUid: staff.uid, type: 'follow_up_discarded', autoUrgency: c.autoUrgency, reason: f.question };
      // A draft nobody approved leaves no trace on the case; one that was approved or asked does.
      return { case: withFollowUp(c, saved), events: f.status === 'proposed' ? [] : [event] };
    });
    await ctx.audit(req, staff, { action: 'case.follow_up', target: { type: 'case', id: req.params.id }, detail: { step: 'discarded', followUp: req.params.fid } });
    return { followUp: view(saved!) };
  });
}
