import type { GoogleGenAI } from '@google/genai';
import {
  ANSWER_LABELS,
  WELLBEING_TAG_IDS,
  WELLBEING_TAGS,
  type BodyPainArea,
  type FollowUpReview,
  type Locale,
  type PainSeverity,
  type ScreenItem,
  type TagBasis,
  type Turn,
} from '@kopichat/core';
import { z } from 'zod';

export const BODY_PAIN_AREAS = [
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
] as const satisfies readonly BodyPainArea[];

export const PAIN_SEVERITIES = ['none', 'mild', 'moderate', 'severe'] as const satisfies readonly PainSeverity[];

/** A wellbeing tag as the model returned it; `id` is checked against the vocabulary later. */
export interface ModelTag {
  id: string;
  turn: number;
  basis: TagBasis;
  confidence: number;
}

/** I5: body pain & aches summary extracted by the model from the call transcript. */
export interface ModelPainReview {
  severity: PainSeverity;
  area?: BodyPainArea;
  limitsDailyActivity?: boolean;
  reportedPainDays?: number;
  quote?: string;
  evidenceTurns?: number[];
}

/** What the model returns for one call. Turn numbers refer to the `[n]` labels of the transcript. */
export interface ModelReview {
  acuteSymptoms: { turn: number; quote: string; symptom: string; confidence: number }[];
  intake: { status: 'normal' | 'poor' | 'unknown'; fluids: 'normal' | 'poor' | 'unknown'; reportedPoorDays: number; evidenceTurns: number[] };
  /** I5: non-acute body pain, joint aches, or soreness reported during the call. */
  pain?: ModelPainReview;
  staffSummary: { health: string; meals: string; topics: string[] };
  familySummary: { health: string; meals: string; topics: string[] };
  memory: { topics: string[]; plans: string[]; likes: string[] };
  topicCoherence: number;
  temporaryCondition: boolean;
  noisy: boolean;
  tags: ModelTag[];
  headline: string;
  /** Which of the call's set questions the senior answered, and with which of its options. */
  answers: { itemId: string; answer: string; turn: number }[];
  /** The senior asked for someone to ring them; absent when they did not. */
  contactRequest?: { who: string; confirmed: boolean; turn: number };
  /** Whether KopiChat put the approved follow-up question, and what the senior answered. Absent when none was asked. */
  followUp?: FollowUpReview;
}

export interface ReviewInput {
  preferredName: string;
  transcript: Turn[];
  staffLocale: Locale;
  /** Language spoken on the call (Singapore English). */
  language?: Locale;
  /** The set check-in questions this call was told to ask; nothing else can be answered. */
  items?: readonly ScreenItem[];
  /** Approved staff follow-up question this call was told to ask, word for word. */
  followUp?: { question: string };
  /**
   * What the request cost, as the provider reported it, for the monthly spend ledger. Passed in
   * rather than returned so that a reviewer which cannot report usage — the caches and replayers
   * the evaluation scripts use — simply does not call it.
   */
  onUsage?(tokens: { in: number; out: number }): void;
}

export interface CallReviewer {
  readonly model: string;
  review(input: ReviewInput): Promise<ModelReview>;
}

/** What went wrong with a Gemini request, so a failed analysis can say why without its raw message. */
export type ReviewFailure = 'unavailable' | 'rejected' | 'invalid_output';

export class CallReviewError extends Error {
  readonly kind: ReviewFailure;

  constructor(
    message: string,
    readonly retryable: boolean,
    kind?: ReviewFailure,
  ) {
    super(message);
    this.name = 'CallReviewError';
    this.kind = kind ?? (retryable ? 'unavailable' : 'rejected');
  }
}

const text = (max: number) => z.string().trim().max(max);
const list = (max: number, len = 200) => z.array(text(len)).max(max);
const turn = z.number().int().min(0);
const summary = z.object({ health: text(600), meals: text(600), topics: list(8) });

const MAX_TAGS = 30;
const tag = z.object({ id: z.string(), turn, basis: z.enum(['said', 'inferred']), confidence: z.number().min(0).max(1) });
/** A malformed tag or headline is dropped rather than failing the review, so I1/I2 never wait on them. */
const tags = z
  .array(z.unknown())
  .catch([])
  .transform((xs) => xs.flatMap((x) => tag.safeParse(x).data ?? []).slice(0, MAX_TAGS));
const headline = z.string().catch('').transform((s) => s.trim());
const MAX_ANSWERS = 8;
const answer = z.object({ itemId: z.string(), answer: text(80), turn });
/** An unusable answer is dropped, like a tag, so a set question never holds up I1 or I2. */
const answers = z
  .array(z.unknown())
  .catch([])
  .transform((xs) => xs.flatMap((x) => answer.safeParse(x).data ?? []).slice(0, MAX_ANSWERS));

/**
 * Dropped rather than fatal, like a tag. A malformed pain object falls back to deterministic
 * `scanBodyPainUtterance` so I1/I2 are never blocked.
 */
const pain = z
  .unknown()
  .catch(undefined)
  .transform((x): ModelPainReview | undefined => {
    const p = z
      .object({
        severity: z.enum(PAIN_SEVERITIES),
        area: z.enum(BODY_PAIN_AREAS).nullable().optional(),
        limitsDailyActivity: z.boolean().optional(),
        reportedPainDays: z.number().int().min(0).max(30).optional(),
        quote: text(400).nullable().optional(),
        evidenceTurns: z.array(turn).max(10).optional(),
      })
      .safeParse(x).data;
    if (!p) return undefined;
    return {
      severity: p.severity,
      ...(p.area ? { area: p.area } : {}),
      ...(p.limitsDailyActivity !== undefined ? { limitsDailyActivity: p.limitsDailyActivity } : {}),
      ...(p.reportedPainDays !== undefined && p.reportedPainDays > 0 ? { reportedPainDays: p.reportedPainDays } : {}),
      ...(p.quote ? { quote: p.quote } : {}),
      ...(p.evidenceTurns?.length ? { evidenceTurns: p.evidenceTurns } : {}),
    };
  });

/**
 * Dropped rather than fatal, like a tag. A turn number that points nowhere is not trusted here: the
 * worker checks it against the transcript before anything is recorded.
 */
const followUp = z
  .unknown()
  .catch(null)
  .transform((x) =>
    z
      .object({ asked: z.boolean(), askedTurn: turn, answerTurn: turn.nullable().catch(null), summary: text(300).catch('') })
      .safeParse(x).data,
  );

export const callReviewSchema = z.object({
  acuteSymptoms: z
    .array(z.object({ turn, quote: text(400), symptom: text(120), confidence: z.number().min(0).max(1) }))
    .max(10),
  intake: z.object({
    status: z.enum(['normal', 'poor', 'unknown']),
    fluids: z.enum(['normal', 'poor', 'unknown']).catch('unknown'),
    reportedPoorDays: z.number().int().min(0).max(30),
    evidenceTurns: z.array(turn).max(10),
  }),
  pain,
  staffSummary: summary,
  familySummary: summary,
  memory: z.object({ topics: list(8, 120), plans: list(5, 160), likes: list(8, 120) }),
  topicCoherence: z.number().min(0).max(1),
  temporaryCondition: z.boolean(),
  noisy: z.boolean(),
  tags,
  headline,
  answers,
  /**
   * Dropped rather than fatal, like a tag. The number itself is deliberately not taken from here:
   * it is read back out of the transcript turn, so a model that retypes a digit cannot change it.
   */
  contactRequest: z
    .unknown()
    .catch(null)
    .transform((x) => z.object({ who: text(80), confirmed: z.boolean(), turn }).safeParse(x).data),
  followUp,
});

const strings = { type: 'array', items: { type: 'string' } } as const;
const ints = { type: 'array', items: { type: 'integer' } } as const;
const summaryJson = {
  type: 'object',
  properties: { health: { type: 'string' }, meals: { type: 'string' }, topics: strings },
  required: ['health', 'meals', 'topics'],
} as const;

/** JSON Schema given to Gemini's structured output; `callReviewSchema` re-validates the reply. */
export const buildReviewJsonSchema = (items: readonly ScreenItem[] = [], withFollowUp = false) => ({
  type: 'object',
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          itemId: { type: 'string', enum: items.map((i) => i.id) },
          answer: { type: 'string', enum: ANSWER_LABELS },
          turn: { type: 'integer' },
        },
        required: ['itemId', 'answer', 'turn'],
      },
    },
    acuteSymptoms: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          turn: { type: 'integer' },
          quote: { type: 'string' },
          symptom: { type: 'string' },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
        },
        required: ['turn', 'quote', 'symptom', 'confidence'],
      },
    },
    intake: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['normal', 'poor', 'unknown'] },
        fluids: { type: 'string', enum: ['normal', 'poor', 'unknown'] },
        reportedPoorDays: { type: 'integer', minimum: 0 },
        evidenceTurns: ints,
      },
      required: ['status', 'fluids', 'reportedPoorDays', 'evidenceTurns'],
    },
    pain: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: [...PAIN_SEVERITIES] },
        area: { type: 'string', enum: [...BODY_PAIN_AREAS], nullable: true },
        limitsDailyActivity: { type: 'boolean' },
        reportedPainDays: { type: 'integer', minimum: 0 },
        quote: { type: 'string', nullable: true },
        evidenceTurns: ints,
      },
      required: ['severity'],
    },
    staffSummary: summaryJson,
    familySummary: summaryJson,
    memory: {
      type: 'object',
      properties: { topics: strings, plans: strings, likes: strings },
      required: ['topics', 'plans', 'likes'],
    },
    topicCoherence: { type: 'number', minimum: 0, maximum: 1 },
    temporaryCondition: { type: 'boolean' },
    noisy: { type: 'boolean' },
    tags: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', enum: WELLBEING_TAG_IDS },
          turn: { type: 'integer' },
          basis: { type: 'string', enum: ['said', 'inferred'] },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
        },
        required: ['id', 'turn', 'basis', 'confidence'],
      },
    },
    headline: { type: 'string' },
    contactRequest: {
      type: 'object',
      nullable: true,
      properties: {
        who: { type: 'string' },
        confirmed: { type: 'boolean' },
        turn: { type: 'integer' },
      },
      required: ['who', 'confirmed', 'turn'],
    },
    // Only asked for on a call that was told to put a follow-up question, so no other call's output changes.
    ...(withFollowUp
      ? {
          followUp: {
            type: 'object',
            properties: {
              asked: { type: 'boolean' },
              askedTurn: { type: 'integer' },
              answerTurn: { type: 'integer', nullable: true },
              summary: { type: 'string' },
            },
            required: ['asked', 'askedTurn', 'answerTurn', 'summary'],
          },
        }
      : {}),
  },
  required: [
    'acuteSymptoms',
    'intake',
    'pain',
    'staffSummary',
    'familySummary',
    'memory',
    'topicCoherence',
    'temporaryCondition',
    'noisy',
    'tags',
    'headline',
    'answers',
    ...(withFollowUp ? ['followUp'] : []),
  ],
});

const TAG_LIST = WELLBEING_TAGS.map((t) => `- ${t.id}: ${t.label}${'hint' in t ? ` (${t.hint})` : ''}`);

/** System prompt for Gemini post-call review of Singapore senior check-in calls (I1–I5). */
export function buildReviewPrompt(
  _staffLocale: Locale = 'en',
  items: readonly ScreenItem[] = [],
  followUp?: { question: string },
  _language: Locale = 'en',
): string {
  const asked = items.flatMap((i) => [
    `- ${i.id}: "${i.text}" Its answers: ${i.options.map((o) => o.label).join(' / ')}.`,
  ]);
  return [
    'You review the transcript of a daily check-in phone call between KopiChat (an AI assistant) and an older adult who lives in Singapore and speaks Singapore English (including Singlish expressions).',
    'Answer only with JSON that matches the schema. Use only what is said in the transcript; never guess or add facts. Turn numbers refer to the [n] labels.',
    'Understand Singaporean English / Singlish phrasing and minimising hedges: seniors often downplay serious symptoms or skipped meals ("aiyah, nothing serious lah", "chest a bit tight only, later see how", "haven\'t makan", "knee very pain lah", "gao lat", "giddy").',
    '',
    'acuteSymptoms: possible acute medical problems (I1) the resident has NOW, e.g. chest pain or pressure, trouble breathing or choking, being unable to move or get up, face drooping, slurred speech or sudden weakness, sudden loss of balance, sudden loss of sight or double vision, the worst headache they have ever had, fainting, heavy bleeding, feeling they are dying, or asking for help / 995.',
    '- Include understated or hedged complaints ("aiyah, nothing serious lah, chest a bit tight only, later see how", "it is nothing, but my chest feels a bit tight").',
    '- Exclude events in the past that are over, things that happened to other people, and denials ("no, my chest is fine").',
    '- If unsure whether it is current, include it with a lower confidence. Quote the resident\'s words verbatim and give the turn number of that resident turn.',
    'intake: whether the resident has eaten enough (I2). "poor" if they say they have not eaten ("haven\'t makan"), barely ate, skipped meals, or have no appetite, today or yesterday; "normal" if they describe eating as usual (e.g. kaya toast, porridge, kopitiam meal); "unknown" if it was not discussed. reportedPoorDays: the number of days they said they have not eaten well (0 if not stated). evidenceTurns: resident turns about meals or drinks.',
    'intake.fluids: whether they have been drinking enough, judged separately from food. "poor" if they say they have drunk little or nothing, or are not thirsty; "normal" if they mention drinks as usual, such as water, kopi, or teh with a meal; "unknown" if drinks did not come up. A meal alone does not make it "normal".',
    'pain: non-acute body pain, joint aches, stiffness, or muscle soreness (I5) the resident reports NOW or over the last few days (e.g. knees, lower back, shoulder, neck, joints, legs, hip, foot, arm, general_body). Do NOT put chest pain, thunderclap headache, or being unable to get up after a fall here — those belong in acuteSymptoms.',
    '- severity: "none" if no current body pain/aches were reported (or only past/resolved or about another person); "mild" for light occasional stiffness/soreness ("knee a bit stiff lah"); "moderate" for noticeable or multi-day aching ("back aching for 3 days"); "severe" for intense or disabling pain ("knee very pain lah, cannot walk", "can\'t sleep from the pain").',
    '- area: one of knee, back, shoulder, neck, joint, leg, hip, foot, arm, general_body (omit or null when severity is "none").',
    '- limitsDailyActivity: true if the pain interferes with walking, climbing stairs, sleeping, marketing, or HDB daily chores.',
    '- reportedPainDays: how many days the resident said the ache has lasted (0 if not stated).',
    '- quote: verbatim resident quote about the pain; evidenceTurns: resident turns about the pain.',
    'staffSummary: for Active Ageing Centre (AAC) care staff, in clear English. health = how they feel (including any aches or pain), meals = what and how much they ate and drank, topics = short phrases. Write that it was not discussed if it was not. Do not diagnose.',
    'familySummary: for family / next-of-kin, in plain, warm English. Short, everyday words, no medical terms, no direct quotes, nothing about how they speak. Write that it was not discussed if it was not.',
    'memory: short phrases the resident mentioned that KopiChat can ask about next time: topics and events, plans with their timing, and things they like (family, hobbies, pets, favourite hawker food).',
    'topicCoherence: 0 to 1, how well the resident\'s answers stay on topic and connect to each other (1 = fully coherent). Judge only the resident.',
    'temporaryCondition: true if the resident mentions something temporary that affects their speech today, such as a cold, flu, sore throat, dentures, or being very tired.',
    'noisy: true if the transcript suggests heavy background noise or a bad line (many garbled or misheard turns).',
    'tags: wellbeing tags for this call, chosen ONLY from the list below (give the id). Tag only what the resident says about themselves for today or the last few days: not other people, not things long past, not denials ("I\'m not lonely" is not mood.lonely). Do not tag anything by default: leave a topic out when it was not talked about. turn = the resident turn the tag comes from. basis = "said" if the resident says it in so many words, "inferred" if it clearly follows from what they say. confidence = 0 to 1. Leave out anything that does not fit a tag.',
    ...TAG_LIST,
    asked.length
      ? [
          'answers: KopiChat was asked to put the following set questions to the resident in this call. For each one the resident answered, give its id, the one of its own answers that matches what they said, and the resident turn it came from. Use only an answer listed for that question. Leave a question out if it was not asked, if they changed the subject, or if what they said does not settle it: a guessed answer is worse than none.',
          ...asked,
        ].join('\n')
      : 'answers: an empty list, because this call had no set questions.',
    'contactRequest: only if the resident said yes to KopiChat\'s offer to tell someone they would like a phone call. who = the person as the resident described them, in their own words ("my daughter Wei Ling", "my neighbour Auntie Mei"). turn = the resident turn where they asked. confirmed = true only if KopiChat read a phone number back to them digit by digit and they agreed it was right; false if they named someone without a number, or did not confirm one. Leave contactRequest out entirely if they declined, if KopiChat never offered, or if they only talked about someone.',
    ...(followUp
      ? [
          `followUp: KopiChat was asked to put this one question to the resident, word for word: "${followUp.question}". asked = true only if KopiChat actually said it (or very nearly) in this call; askedTurn = the KopiChat turn where it said it (use 0 if asked is false). answerTurn = the resident turn, after that one, in which they answered it, or null if they did not answer, changed the subject, or said they did not want to say. summary = what they answered in one short plain sentence, using only their own words and nothing else you know; an empty string if answerTurn is null. Do not infer an answer from anything said before the question, and do not judge or diagnose.`,
        ]
      : []),
    'headline: one short sentence for family in plain, warm English about what the resident said or did, using their name: what they ate, how they slept, where they went, who they saw, what they are planning. Mention a concern gently if there is one. Do not describe their mood or spirits (cheerful, in good spirits, content, calm, low, worried) unless they said it about themselves in so many words and you gave a mood tag with basis "said". No medical or diagnosis words, no quotes, nothing about how they speak, no details about money or medicines.',
  ].join('\n');
}

export function renderTranscriptForReview(preferredName: string, transcript: Turn[]): string {
  return [
    `Resident: ${preferredName}`,
    'Transcript:',
    ...transcript.map((t, i) => `[${i}] ${t.speaker === 'agent' ? 'KopiChat' : 'Resident'}: ${t.text}`),
  ].join('\n');
}

function isRetryableStatus(status: number | undefined): boolean {
  return status === undefined || status === 429 || status >= 500;
}

/**
 * Below Cloud Run's 180 s request timeout. A request still waiting then is
 * killed with the lease held, and every retry is answered "busy" until the lease runs out.
 */
export const REVIEW_TIMEOUT_MS = 120_000;

/** Gemini on Vertex AI with structured JSON output. */
export class GeminiCallReviewer implements CallReviewer {
  constructor(
    private readonly ai: Pick<GoogleGenAI, 'models'>,
    readonly model: string,
  ) {}

  async review(input: ReviewInput): Promise<ModelReview> {
    let raw: string | undefined;
    try {
      const res = await this.ai.models.generateContent({
        model: this.model,
        contents: renderTranscriptForReview(input.preferredName, input.transcript),
        config: {
          systemInstruction: buildReviewPrompt(input.staffLocale, input.items, input.followUp, input.language),
          responseMimeType: 'application/json',
          responseJsonSchema: buildReviewJsonSchema(input.items, Boolean(input.followUp)),
          temperature: 0.2,
          abortSignal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
        },
      });
      raw = res.text;
      const u = res.usageMetadata;
      if (u) input.onUsage?.({ in: u.promptTokenCount ?? 0, out: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) });
    } catch (err) {
      const status = (err as { status?: number }).status;
      throw new CallReviewError(`Gemini request failed: ${(err as Error).message}`, isRetryableStatus(status));
    }
    let json: unknown;
    try {
      json = JSON.parse(raw ?? '');
    } catch {
      throw new CallReviewError('Gemini returned invalid JSON', true, 'invalid_output');
    }
    const parsed = callReviewSchema.safeParse(json);
    if (!parsed.success) {
      throw new CallReviewError(`Gemini output does not match the schema: ${parsed.error.issues[0]?.path.join('.')}`, true, 'invalid_output');
    }
    return parsed.data;
  }
}
