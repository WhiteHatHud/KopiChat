import {
  IMPACT_IDS,
  MAX_CALL_MEDIA_RETENTION_DAYS,
  PDPA_PRIVACY_NOTICE,
  TRIAGE_LEVELS,
  validateTimeZone,
} from '@kopichat/core';
import { RESIDENT_PORTRAITS, type ResidentPhoto } from '@kopichat/store';
import { z } from 'zod';

const e164 = z
  .string()
  // Accepts full-width input and Singapore 8-digit domestic numbers (6/8/9xxxxxxx).
  .transform((s) => s.normalize('NFKC').replace(/[\s\-().]/g, '').replace(/^(?=[689]\d{7}$)/, '+65'))
  .pipe(z.string().regex(/^\+[1-9]\d{7,14}$/, 'Phone number must include the country code, e.g. +65 9123 4567'));
const email = z.string().trim().toLowerCase().pipe(z.email());
const shortText = (max: number) => z.string().trim().min(1).max(max);

const hasSmsOrEmail = (c: { sms?: string | undefined; email?: string | undefined }) => Boolean(c.sms || c.email);

const accountUid = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** Stored on the senior's record and sent with every queue item, so it has to stay small. */
export const MAX_PHOTO_LENGTH = 200_000;
const PHOTO_DATA_URL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

/** The declared type must match the file's own signature, so nothing else is passed off as a picture. */
function isValidSeniorPhoto(value: unknown): value is ResidentPhoto {
  if (typeof value !== 'string' || value.length > MAX_PHOTO_LENGTH) return false;
  const match = PHOTO_DATA_URL.exec(value);
  if (!match) return false;
  const head = Buffer.from(match[2]!.slice(0, 16), 'base64');
  const ascii = (from: number, to: number) => head.subarray(from, to).toString('latin1');
  switch (match[1]) {
    case 'jpeg': return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'png': return head[0] === 0x89 && ascii(1, 4) === 'PNG';
    default: return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
  }
}

const residentPhoto = z.custom<ResidentPhoto>(isValidSeniorPhoto, 'Upload a JPEG, PNG or WebP picture under 150 KB');

export const familyContactSchema = z
  .object({
    name: shortText(100),
    relationship: shortText(50).optional(),
    sms: e164.optional(),
    email: email.optional(),
  })
  .refine(hasSmsOrEmail, { message: 'Next-of-kin needs an SMS number or an email address', path: ['sms'] });

export const vulnerabilitySchema = z.object({
  livesAlone: z.boolean(),
  hasCloseSupporter: z.boolean(),
  needsCare: z.boolean(),
  chronicConditions: z.array(shortText(100)).max(20).default([]),
});

/** I5 body pain areas and guidance paths exposed for validation and filtering. */
export const bodyPainAreaSchema = z.enum([
  'knee',
  'back',
  'shoulder',
  'neck',
  'joint',
  'leg',
  'hip',
  'foot',
  'arm',
  'general_body',
]);

export const painGuidanceSchema = z.enum(['gentle_exercises', 'connect_doctor']);

const residentFields = {
  name: shortText(100),
  preferredName: shortText(50),
  phone: e164,
  channel: z.enum(['pstn', 'whatsapp']),
  callTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm, e.g. 10:00'),
  timeZone: z.string().refine(validateTimeZone, 'Unknown time zone'),
  vulnerability: vulnerabilitySchema,
  householdNotes: z.string().trim().max(1000),
  portrait: z.union([z.enum(RESIDENT_PORTRAITS), residentPhoto]),
};

/**
 * The web app still served while a new API rolls out sends the notice it was built with, so the
 * previous version is accepted too. Remove it once Hosting serves the current notice.
 */
const PREVIOUS_NOTICE_VERSION = '2026-10-09.2';

/** Only the answer and the notice read are client input. Actor and time come from the server. */
const callConsentSchema = z
  .object({
    accepted: z.literal(true),
    noticeVersion: z.enum([PDPA_PRIVACY_NOTICE.version, PREVIOUS_NOTICE_VERSION]),
  })
  .strict();
const consentRevision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** USR-01, USR-02, USR-03 */
export const residentInputSchema = z.object({
  ...residentFields,
  channel: residentFields.channel.default('pstn'),
  /**
   * Set at registration only: I3 compares a senior against their own earlier calls, and calls in
   * different languages are not on the same baseline scale. MVP operates in Singapore English.
   */
  language: z.enum(['en']).optional(),
  householdNotes: residentFields.householdNotes.optional(),
  portrait: residentFields.portrait.optional(),
  family: familyContactSchema.optional(),
  serviceStartedAt: z.iso.datetime().optional(),
  callConsent: callConsentSchema.optional(),
  /**
   * The AAC staff member in charge, who becomes responsible for them; whoever registers them
   * when absent. Later changes go through ownership endpoints, never through the record itself.
   */
  staffUid: accountUid.optional(),
});
export type ResidentInput = z.infer<typeof residentInputSchema>;

export const residentPatchSchema = z
  .object(residentFields)
  .partial()
  .extend({
    /** `null` goes back to initials. */
    portrait: residentFields.portrait.nullable().optional(),
    family: familyContactSchema.nullable().optional(),
    active: z.boolean().optional(),
    /** Staff record what the senior told them; `recordedAt` and `recordedBy` are the server's. */
    shareMood: z.boolean().optional(),
    familySharingRevision: consentRevision.optional(),
    callConsent: callConsentSchema.extend({ revision: consentRevision.optional() }).optional(),
    withdrawCallConsent: z.literal(true).optional(),
    callConsentRevision: consentRevision.optional(),
  })
  .refine((patch) => !patch.callConsent || !patch.withdrawCallConsent, {
    message: 'Record agreement and withdrawal separately',
    path: ['callConsent'],
  });
export type ResidentPatch = z.infer<typeof residentPatchSchema>;

const turnSchema = z
  .object({
    speaker: z.enum(['resident', 'agent']),
    text: z.string().max(5000),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
  })
  .refine((t) => t.endMs >= t.startMs, { message: 'endMs must be >= startMs', path: ['endMs'] });

/** USR-04: historical calls for demos and baseline building. */
export const callImportSchema = z.object({
  calls: z
    .array(
      z
        .object({
          startedAt: z.iso.datetime(),
          endedAt: z.iso.datetime(),
          transcript: z.array(turnSchema).min(1).max(2000),
        })
        .refine((c) => c.endedAt >= c.startedAt, { message: 'endedAt must be after startedAt', path: ['endedAt'] }),
    )
    .min(1)
    .max(200),
});
export type CallImport = z.infer<typeof callImportSchema>;

/** QUE-03 */
export const caseUpdateSchema = z
  .object({
    status: z.enum(['open', 'in_progress', 'closed']).optional(),
    urgency: z.enum(TRIAGE_LEVELS).optional(),
    scoreOffset: z.number().min(-10).max(10).optional(),
    reason: z.string().trim().min(1).max(1000).optional(),
    outcome: z.object({ anomalyConfirmed: z.boolean(), note: z.string().trim().max(1000).optional() }).optional(),
  })
  .refine((u) => u.status || u.urgency || u.scoreOffset !== undefined, { message: 'Nothing to update' })
  .refine((u) => (u.urgency === undefined && u.scoreOffset === undefined) || u.reason, {
    message: 'A reason is required when changing urgency or rank',
    path: ['reason'],
  })
  .refine((u) => u.status !== 'closed' || u.outcome, {
    message: 'Closing a case requires whether there actually was an anomaly',
    path: ['outcome'],
  });
export type CaseUpdate = z.infer<typeof caseUpdateSchema>;

export const pushTokenSchema = z.object({ token: z.string().min(10).max(4096) });

/** Who may open a senior's next-of-kin dashboard, by the email their account signs in with. */
export const familyAccessSchema = z.object({ email: email.pipe(z.string().max(254)) }).strict();

/** The decision on a message held because the senior read the number out over the phone. */
export const contactDecisionSchema = z.object({ decision: z.enum(['approve', 'reject']) });
export const queueQuerySchema = z.object({
  includeClosed: z.enum(['true', 'false']).optional(),
  rule: z.enum(IMPACT_IDS).optional(),
});

/** Longest part of a recording sent on its own: an answer clip, with room to spare. */
export const MAX_RECORDING_PART_MS = 60_000;
const ms = z.coerce.number().int().min(0).max(24 * 60 * 60 * 1000);
/** A part of a call recording, such as one answer clip. Without one, the whole recording is sent. */
export const recordingPartSchema = z
  .object({ startMs: ms.optional(), endMs: ms.optional() })
  .refine((q) => (q.startMs === undefined) === (q.endMs === undefined), 'Give both startMs and endMs, or neither')
  .refine(
    (q) => q.startMs === undefined || (q.endMs! > q.startMs && q.endMs! - q.startMs <= MAX_RECORDING_PART_MS),
    `The part must be longer than 0 and at most ${MAX_RECORDING_PART_MS} ms`,
  );

// ---- Accounts and organizations ----

const timeZone = z.string().refine(validateTimeZone, 'Unknown time zone');
const orgName = shortText(100);
const displayName = shortText(100);

export const organizationCreateSchema = z.object({ name: orgName, timeZone: timeZone.default('Asia/Singapore') }).strict();

export const organizationPatchSchema = z
  .object({
    name: orgName,
    timeZone,
    billingEmail: email.pipe(z.string().max(254)),
    callMediaRetentionDays: z.number().int().min(1).max(MAX_CALL_MEDIA_RETENTION_DAYS),
  })
  .partial()
  .strict()
  .refine((p) => Object.keys(p).length > 0, { message: 'Nothing to update' });
export type OrganizationPatch = z.infer<typeof organizationPatchSchema>;

/**
 * A phone number, once given, can be changed but not taken away: seniors the account is in
 * charge of would be left with nobody alerts can ring. `null` removes the SMS number.
 */
export const profilePatchSchema = z.object({ name: displayName, phone: e164.optional(), sms: e164.nullable().optional() }).strict();

export const memberPatchSchema = z
  .object({ role: z.enum(['owner', 'admin', 'member']), status: z.enum(['active', 'disabled']) })
  .partial()
  .strict()
  .refine((p) => p.role !== undefined || p.status !== undefined, { message: 'Nothing to update' });
export type MemberPatch = z.infer<typeof memberPatchSchema>;

export const invitationCreateSchema = z.object({ email: email.pipe(z.string().max(254)), role: z.enum(['admin', 'member']).default('member') }).strict();

export const ownerAssignSchema = z.object({ uid: accountUid }).strict();

export const auditQuerySchema = z.object({
  before: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
