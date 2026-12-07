export type AcuteCategory =
  | 'chest_pain'
  | 'breathing'
  | 'unable_to_move'
  | 'stroke_signs'
  | 'loss_of_consciousness'
  | 'severe_bleeding'
  | 'fear_of_dying'
  | 'calling_for_help'
  /** BE-FAST red flags and sudden severe headache. */
  | 'sudden_headache'
  | 'vision_loss'
  | 'balance_loss';

export interface AcuteSignal {
  category: AcuteCategory;
  /** Verbatim utterance that triggered the alert. */
  quote: string;
  /** Matched phrase after text normalization. */
  matched: string;
  confidence: number;
  hedged: boolean;
}

interface AcutePattern {
  category: AcuteCategory;
  regex: RegExp;
  /** Brief transient events (effort, laughter) excluded once reported in the past as resolved. */
  passing?: boolean;
  /** Long-standing limitations excluded when described as chronic without an acute fall/stuck context. */
  chronic?: boolean;
}

const SAME_SENTENCE = '[^.!?]';
const LIMB_PHRASE = 'my (?:left |right )?(?:arm|leg|hand)';

const ACUTE_PATTERNS: AcutePattern[] = [
  {
    category: 'chest_pain',
    regex: new RegExp(
      `\\bchest\\b${SAME_SENTENCE}{0,35}?\\b(pains?|hurts?|hurting|tight|tightness|pressure|heavy|aches?|aching|squeez\\w*|burning|crushing|funny|strange|weird|wrong|very pain|(?:isn't|is not|not|doesn't feel|does not feel) right)\\b`,
      'g',
    ),
  },
  {
    category: 'chest_pain',
    regex: new RegExp(`\\b(pain|pressure|tightness|ache)\\b${SAME_SENTENCE}{0,20}?\\b(in|on|across) my chest\\b`, 'g'),
  },
  { category: 'chest_pain', regex: /\bheart attack\b/g },
  {
    category: 'chest_pain',
    regex: new RegExp(`\\bmy heart\\b${SAME_SENTENCE}{0,20}?\\b(racing|pounding|hurts?|pain|skipping|fluttering)\\b`, 'g'),
    passing: true,
  },
  {
    category: 'breathing',
    regex: /\b(cannot|can't|can (?:hardly|barely|scarcely)|unable to|hard to|hurts to|painful to|trouble|struggling to|difficult to|difficulty)\s+(?:seem to\s+)?(breathe|breathing|catch my breath|get (?:enough )?air)\b/g,
    passing: true,
  },
  {
    category: 'breathing',
    regex: /\b(short(?:ness)? of breath|out of breath|breathless|gasping|(?:struggling|fighting) for (?:breath|air)|keep (?:having to )?stop(?:ping)? for (?:breath|air))\b/g,
    passing: true,
  },
  { category: 'breathing', regex: /\b(choking|(?:stuck|lodged) in my throat)\b/g, passing: true },
  {
    category: 'unable_to_move',
    regex: /\b(cannot|can't|unable to)\s+(?:seem to\s+)?(get (?:myself |back )?up\b(?!\s+(?:the|a|an|that|those|these|any)\s+(?!floor\b|ground\b))|stand up\b|stand\b(?!\s+(?:the|it|him|her|them|that|this|those|these|people|being|how|when)\b)|move\b(?!\s+(?:the|a|an|that|this|those|these|house|flat)\b)|get off the floor\b)/g,
    chronic: true,
  },
  {
    category: 'unable_to_move',
    regex: /\b((?:stuck|trapped) (?:on|in) (?:the|my) (?:\w+ )?(?:floor|ground|chair|armchair|bath|bathtub|bathroom|toilet)|still on the (?:\w+ )?(?:floor|ground))\b/g,
  },
  {
    category: 'unable_to_move',
    regex: new RegExp(`\\b(?:been|lying|lain) on the (?:\\w+ )?(?:floor|ground)\\b${SAME_SENTENCE}{0,30}?\\b(since|all night|all day|overnight|for hours)\\b`, 'g'),
  },
  {
    category: 'unable_to_move',
    regex: /\b(legs? (?:just )?(?:won't|will not) (?:hold|carry|support) me|too (?:much|weak|dizzy|giddy|painful) to (?:move|stand|get up))\b/g,
    chronic: true,
  },
  {
    category: 'stroke_signs',
    regex: new RegExp(`\\b(numb|numbness|weak|weakness|tingling)\\b${SAME_SENTENCE}{0,25}?\\b(one side|left side|right side|my arm|my face|my leg)\\b`, 'g'),
  },
  {
    category: 'stroke_signs',
    regex: new RegExp(
      `\\b((?:face|mouth|lips?|eyelid)\\b${SAME_SENTENCE}{0,20}?\\bdroop\\w*|slurr\\w*|(?:cannot|can't) (?:lift|move|raise|feel) ${LIMB_PHRASE}|(?:cannot|can't) speak properly|words? (?:\\w+ ){0,3}?(?:come|comes|coming) out (?:all )?(?:wrong|jumbled|muddled|garbled))`,
      'g',
    ),
  },
  {
    category: 'stroke_signs',
    regex: new RegExp(`\\b${LIMB_PHRASE}\\b${SAME_SENTENCE}{0,20}?\\b(floppy|limp|useless|gone (?:all )?(?:heavy|weak))\\b`, 'g'),
  },
  {
    category: 'stroke_signs',
    regex: /(?<!\b(?:on|in|under|over|from|off|with|to) )\bmy (?:left |right )?(?:arm|hand)(?:'s| is| feels| has gone| went)(?: \w+)? (heavy|numb|dead)\b/g,
    chronic: true,
  },
  {
    category: 'loss_of_consciousness',
    regex: /\b(passed out|fainted|blacked out|blacking out|going to faint|about to faint|going to pass out)\b/g,
  },
  { category: 'loss_of_consciousness', regex: /\b(?:feel|feels|feeling|felt) (?:\w+ ){0,2}?faint\b/g, passing: true },
  {
    category: 'severe_bleeding',
    regex: new RegExp(`\\b(bleeding|blood)\\b${SAME_SENTENCE}{0,25}?\\b(won't stop|will not stop|a lot|heavily|everywhere)\\b`, 'g'),
  },
  { category: 'severe_bleeding', regex: /\b(coughing up|vomiting|throwing up) blood\b/g },
  { category: 'fear_of_dying', regex: /\b(?:i'm|i am)\s+(?:dying|going to die|gonna die)\b(?!\s+(?:to|for|of)\b)/g },
  { category: 'fear_of_dying', regex: /\bi (?:think|feel like) i(?:'m| am)? (?:dying|going to die|gonna die)\b/g },
  // Singapore emergency numbers: 995 (SCDF ambulance), 999 (SPF police), plus international fallbacks 911/112.
  {
    category: 'calling_for_help',
    regex: /\b(call (?:an )?ambulance|need (?:an )?ambulance|please help(?: me)?|somebody help|someone help|call (?:995|999|911|112))\b/g,
  },
  {
    category: 'calling_for_help',
    regex: /\b(?:get|send|fetch) (?:someone|somebody|help)(?: (?:to come|round|over|here|now|quickly))*(?=\s*(?:[,.!?]|please\b|$))/g,
  },
  { category: 'calling_for_help', regex: /\bneed (?:a doctor|help)\b(?!'s|\s+(?:with|to|for|about|appointment)\b)/g },
  {
    category: 'sudden_headache',
    regex: new RegExp(`\\b(worst|terrible|blinding|thunderclap)\\b${SAME_SENTENCE}{0,20}?\\bheadache\\b`, 'g'),
    passing: true,
  },
  {
    category: 'sudden_headache',
    regex: new RegExp(`\\bheadache\\b${SAME_SENTENCE}{0,25}?\\b(worst|never had|like nothing|came on suddenly|all of a sudden|hit me)\\b`, 'g'),
    passing: true,
  },
  {
    category: 'vision_loss',
    regex: /\b(?:cannot|can't)\s+see\s+(?:anything|a thing|properly|straight|out of (?:my|one) (?:left |right )?eye)\b/g,
    chronic: true,
  },
  {
    category: 'vision_loss',
    regex: new RegExp(`\\b(lost|losing)\\b${SAME_SENTENCE}{0,15}?\\b(sight|vision)\\b|\\b(?:my )?(?:sight|vision)\\b${SAME_SENTENCE}{0,15}?\\b(?:has )?(?:gone|went)\\b`, 'g'),
  },
  { category: 'vision_loss', regex: /\b(double vision|seeing double|went blind)\b/g },
  {
    category: 'balance_loss',
    regex: new RegExp(`\\b(?:cannot|can't|unable to)\\b${SAME_SENTENCE}{0,15}?\\b(?:keep|get) my balance\\b`, 'g'),
    chronic: true,
  },
  {
    category: 'balance_loss',
    regex: new RegExp(`\\b(?:the room|everything|my head)\\b${SAME_SENTENCE}{0,15}?\\b(?:spinning|whirling)\\b`, 'g'),
    passing: true,
  },
  { category: 'balance_loss', regex: /\b(?:keep (?:veering|lurching) (?:over|to one side)|keep walking into (?:the )?walls?)\b/g },
];

const NEGATORS = /\b(no|not|never|don't|doesn't|didn't|haven't|hasn't|isn't|aren't|wasn't|weren't|without|nothing|none|nor)\b/;
const EPISTEMIC = /\b(?:don't|do not) (?:know|think|understand|remember)\b|\bnot sure\b/g;
const DISTANT_PAST = /\b(years? ago|months? ago|weeks? ago|last (?:year|month|summer|winter|spring|autumn)|when i was|used to|back then|in the past|long time ago|decades? ago|as a child|in (?:19|20)\d\d)\b/;
const STILL_CURRENT = /\b(since|still|again|right now|at the moment|today|tonight|this morning|currently)\b/;
const INTRINSIC_NEGATION = /\b(?:(?:isn't|is not|not|doesn't feel|does not feel) right|(?:won't|will not) (?:stop|hold|carry|support))\b/g;
const THIRD_PERSON = /\b(he|she|they|someone|somebody|people|everyone|(?:my|our|his|her|their) (?:friend|husband|wife|son|daughter|neighbou?r|sister|brother|mother|father|mum|mom|dad|cousin|grandson|granddaughter|grandchild|partner|dog|cat|uncle|auntie|ah ma|ah gong)|(?:a|an|the|this|that) (?:\w+ )?(?:man|woman|lady|gentleman|boy|girl|chap|fellow|person|patient|character|hero|heroine|detective|actor|actress|victim|neighbou?r)|(?:mr|mrs|ms|miss) \w+)\b/;
const FIRST_PERSON = /\b(i|i'm|i've|i'd|me|myself)\b|\bmy (?:chest|heart|breath|breathing|arm|arms|leg|legs|face|head|body|side|stomach)\b/;
const PERSON_REF = new RegExp(`${FIRST_PERSON.source}|${THIRD_PERSON.source}`, 'g');
const HYPOTHETICAL = /\b(if|in case|what if|imagine)\b/;
const FIGURATIVE = /\b(?:give|gives|gave|giving|given) (?:me|us|you|him|her|them)(?: \w+)?\s*$/;
/**
 * Standard and Singaporean/Singlish minimising phrases — seniors often downplay serious symptoms
 * ("aiyah, nothing serious lah, chest a bit tight only, later see how").
 */
const SINGLISH_HEDGES =
  /\b(a bit|a little|slightly|kind of|sort of|somewhat|maybe|probably nothing|not a big deal|no big deal|it's nothing|nothing serious|small matter|only|lah|lor|leh|aiyah|aiya|never mind|later see how|should be okay|should be ok)\b/;
/** Minimising hedges that include a negative word without denying the symptom itself. */
const MINIMISING_NEGATION =
  /\b(?:(?:it's |it is )?(?:probably )?nothing(?: serious)?|not a big deal|no big deal|never mind|not serious)\b/g;
const CLAUSE_BREAK = /[,;:]|\b(?:but|and|though|although|because|however|except)\b/g;
const SUBJECT_SPLIT = /([,;:]|\b(?:and|but|or|then|so|because|though|although|however|except|where|who|when|while|whose)\b)/;
const ELIDED_SUBJECT = /^(?:and|or|then)$/;
const PAST_FRAME = /\b(was|were|had|got|felt|went)\b/;
const RESOLVED = /\b((?:it|that|this|which) (?:passed|went (?:away|off)|settled|eased|stopped|wore off|cleared|came (?:up|out))|(?:i was|i felt|i'm|i am|i feel) (?:\w+ )?(?:fine|ok|okay|all right|alright|better|normal|myself)|(?:got|caught) my breath(?: back)?|coughed it (?:up|out))\b/;
const ONGOING = /\b(still|again|right now|at the moment|currently|worse|won't|keeps?|(?:it's|it is|it has|it came|they've|they have) (?:come )?back)\b/;
const MERRIMENT = /\b(laugh\w*|giggl\w*|in stitches|excit\w*|thrill\w*)\b/;
const OCCASION = /^\W*(?:\w+ ){0,4}?(?:when|while) (?:i|we) (?:was |were )?(?:watch\w*|saw|seeing|heard|hearing|read|reading|listen\w*|met|won)\b/;
const CHRONIC = /\b(easily|anymore|any more|any longer|these days|nowadays|like i used to)\b/;
const ACUTE_CONTEXT = /\b(fell|fallen|fall|on the (?:\w+ )?(?:floor|ground)|in the (?:toilet|bathroom)|stuck|since|all night|for hours|help|995)\b/;
const SENTENCE_BREAK = /[.!?]/g;

export function cleanSpokenText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/\bcan not\b/g, 'cannot')
    .replace(/\bcan ?t\b/g, "can't")
    .replace(/\b(?:not able to|no longer able to)\b/g, 'unable to')
    .replace(/\s+/g, ' ')
    .trim();
}

function lastMatchEnd(text: string, re: RegExp, before: number): number {
  let idx = 0;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && m.index < before) {
    idx = m.index + m[0].length;
  }
  return idx;
}

function nextMatchStart(text: string, re: RegExp, after: number): number {
  re.lastIndex = after;
  const m = re.exec(text);
  return m ? m.index : text.length;
}

function trailingWords(text: string, n: number): string {
  return text.trim().split(/\s+/).slice(-n).join(' ');
}

function refersToAnotherPerson(sentenceBefore: string, matchText: string): boolean {
  if (FIRST_PERSON.test(`${trailingWords(sentenceBefore, 1)} ${matchText}`)) return false;
  const parts = sentenceBefore.split(SUBJECT_SPLIT);
  let i = parts.length - 1;
  let refs = parts[i]!.match(PERSON_REF);
  if (refs) return !FIRST_PERSON.test(refs.at(-1)!);
  while (!refs && i >= 2 && ELIDED_SUBJECT.test(parts[i - 1]!)) {
    i -= 2;
    refs = parts[i]!.match(PERSON_REF);
  }
  return refs ? !FIRST_PERSON.test(refs[0]!) : false;
}

function wasTransientEvent(
  text: string,
  sentenceStart: number,
  sentenceEnd: number,
  clauseBefore: string,
  start: number,
  end: number,
): boolean {
  if (!PAST_FRAME.test(`${clauseBefore}${text.slice(start, end)}`)) return false;
  if (ONGOING.test(text.slice(sentenceStart))) return false;
  return (
    RESOLVED.test(text.slice(end)) ||
    MERRIMENT.test(text.slice(sentenceStart, sentenceEnd)) ||
    OCCASION.test(text.slice(end, sentenceEnd))
  );
}

function shouldExcludeMatch(pattern: AcutePattern, text: string, start: number, end: number): boolean {
  const matchText = text.slice(start, end);
  const sentenceStart = lastMatchEnd(text, SENTENCE_BREAK, start);
  const sentenceEnd = nextMatchStart(text, SENTENCE_BREAK, end);
  const clauseStart = Math.max(lastMatchEnd(text, CLAUSE_BREAK, start), sentenceStart);
  const clauseBefore = text.slice(clauseStart, start);
  const sentence = text.slice(sentenceStart, sentenceEnd);

  const negationScope = `${trailingWords(clauseBefore, 6)} ${matchText.replace(INTRINSIC_NEGATION, ' ')}`
    .replace(EPISTEMIC, ' ')
    .replace(MINIMISING_NEGATION, ' ');
  if (NEGATORS.test(negationScope)) return true;

  if (DISTANT_PAST.test(sentence) && !STILL_CURRENT.test(sentence)) return true;

  if (refersToAnotherPerson(text.slice(sentenceStart, start), matchText)) return true;

  if (HYPOTHETICAL.test(clauseBefore)) return true;

  if (FIGURATIVE.test(clauseBefore)) return true;

  if (pattern.passing && wasTransientEvent(text, sentenceStart, sentenceEnd, clauseBefore, start, end)) return true;

  if (pattern.chronic && CHRONIC.test(sentence) && !ACUTE_CONTEXT.test(text)) return true;

  return false;
}

/**
 * Deterministic safety net for real-time I1 acute symptom detection.
 * Runs in parallel with Gemini's in-call `report_emergency` tool; either firing triggers immediate escalation.
 */
export function scanAcuteSymptoms(utterance: string): AcuteSignal[] {
  const text = cleanSpokenText(utterance);
  if (!text) return [];
  const found = new Map<AcuteCategory, AcuteSignal>();
  for (const pattern of ACUTE_PATTERNS) {
    const { category, regex } = pattern;
    if (found.has(category)) continue;
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      if (!shouldExcludeMatch(pattern, text, m.index, m.index + m[0].length)) {
        const hedged = SINGLISH_HEDGES.test(text);
        found.set(category, {
          category,
          quote: utterance.trim(),
          matched: m[0],
          confidence: hedged ? 0.7 : 0.9,
          hedged,
        });
        break;
      }
    }
  }
  return [...found.values()];
}

export interface TimedAcuteSignal extends AcuteSignal {
  startMs?: number;
  endMs?: number;
}

/**
 * Buffers streaming transcript fragments for a single senior turn and emits each I1 category once per call.
 */
export class AcuteSymptomWatcher {
  private readonly emitted = new Set<AcuteCategory>();
  private turnText = '';
  private turnStartMs: number | undefined;

  push(fragment: string, timing: { startMs?: number; endMs?: number } = {}): TimedAcuteSignal[] {
    if (!fragment.trim()) return [];
    if (this.turnStartMs === undefined) this.turnStartMs = timing.startMs;
    this.turnText = this.turnText ? `${this.turnText} ${fragment.trim()}` : fragment.trim();
    const fresh: TimedAcuteSignal[] = [];
    for (const signal of scanAcuteSymptoms(this.turnText)) {
      if (this.emitted.has(signal.category)) continue;
      this.emitted.add(signal.category);
      fresh.push({ ...signal, startMs: this.turnStartMs, endMs: timing.endMs });
    }
    return fresh;
  }

  endTurn(): void {
    this.turnText = '';
    this.turnStartMs = undefined;
  }

  get hasEmergency(): boolean {
    return this.emitted.size > 0;
  }
}
