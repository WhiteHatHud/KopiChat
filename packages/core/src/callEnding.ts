/**
 * Guardrails deciding when KopiChat may safely hang up a call.
 * Always errs on keeping the line open so a senior is never cut off mid-thought.
 */

export const CLOSING_CONFIRM_QUESTION = 'Would you like to end our call now?';

function cleanLine(text: string): string {
  return text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim();
}

const CALL_NOUN = String.raw`(?:the |this |our )?(?:call|chat|conversation)`;
const END_PHRASE = String.raw`(?:end|finish|stop|close|wrap up) (?:with )?${CALL_NOUN}`;
const HANGUP_INTENT = String.raw`(?:${END_PHRASE}|hang up|stop (?:talking|chatting)|finish for (?:now|today))`;

const KEEP_GOING =
  /\b(?:wait|hold on|hang on|one more|not yet|keep (?:talking|chatting)|continue (?:talking|chatting|our)|(?:don't|do not) (?:go|leave)|not ready|not done|don't want|do not want|not want)\b/;
const NEGATED_END = /\b(?:not|never|isn't|aren't|wasn't|don't|do not)(?:\W+\w+){0,3}\W+(?:end|finish|stop|hang|goodbye|over)\b/;
const NON_IMMEDIATE = /\b(?:if|when|unless|after|before|said|says|told|tells|asked)\b/;
const INTERROGATIVE = /\?|\b(?:why|how|did you|are you|do you|will you|is it|is that|are we|have we|should we)\b/;
const DEFERRED = /\b(?:later|tomorrow|next time|another time|some other time)\b/;

const EXPLICIT_END = new RegExp(
  String.raw`^(?:(?:okay|ok|well|alright|actually|yes|no|thanks|thank you)[,.! ]+)*` +
    String.raw`(?:(?:i (?:want|need|have|would like)|i'd like|i'm ready|i am ready) to |(?:can|could|shall|may) we |let's |let us |please )?${HANGUP_INTENT}\b`,
);
const GOT_TO_GO = /\b(?:i (?:need|have|want|have got)|i've got|i must) to go(?: now)?(?: lah)?[.!]*$/;
const BETTER_GO = /\bi (?:must|should|better|had better) go(?: now)?(?: lah)?[.!]*$/;
const ALL_DONE = /\b(?:that's|that is) all for (?:now|today)(?:[,!. ]+(?:goodbye|good bye|bye(?: bye)?)(?:[, ]+kopichat)?)?(?: lah)?[.!]*$/;
const FAREWELL_TURN =
  /(?:^|[.!;,]\s*)(?:(?:okay|ok|well|alright|thanks|thank you)[,.! ]+)*(?:goodbye|good bye|bye(?: bye)?)(?:[, ]+(?:kopichat|for now|lah|ah))?[.!]*$/;

/** Affirmations including common Singaporean/Singlish responses ("can", "ya", "ok lah"). */
const AFFIRMATIVE_WORDS = new Set([
  'yes', 'yeah', 'ya', 'yah', 'yep', 'yup', 'sure', 'ok', 'okay', 'alright', 'fine', 'good', 'please', 'can',
]);

const POLITE_FILLERS = new Set([
  'that', "that's", 'sounds', 'would', 'be', 'is', 'do', 'thank', 'thanks', 'you', 'all', 'right', 'of', 'course',
  'kopichat', 'kopi', 'dear', 'love', 'then', 'i', 'think', 'suppose', 'guess', 'so', 'lovely', 'nice', 'worry',
  'now', 'for', 'today', 'very', 'much', 'lah', 'la', 'lor', 'leh', 'ah',
]);

const extractLetters = (text: string) => text.replace(/[^a-z' ]/g, ' ').split(' ').filter(Boolean);

function isPlainAffirmation(text: string): boolean {
  const rest = text.replace(/\b(?:don't|do not) worry\b/g, ' ');
  if (/\b(?:no|nope|not|don't|cannot)\b/.test(rest)) return false;
  const words = extractLetters(rest);
  return words.some((w) => AFFIRMATIVE_WORDS.has(w)) && words.every((w) => AFFIRMATIVE_WORDS.has(w) || POLITE_FILLERS.has(w));
}

const CLOSING_QUESTION_TOKENS = extractLetters(CLOSING_CONFIRM_QUESTION.toLowerCase()).join(' ');

function agentAskedToClose(agentText: string): boolean {
  const reply = cleanLine(agentText);
  if (/\b(?:or|not|don't|do not)\b/.test(reply)) return false;
  if (!/[.!?;]/.test(reply)) return extractLetters(reply).join(' ').endsWith(CLOSING_QUESTION_TOKENS);
  return reply.endsWith('?') && reply.split('?').length === 2 && new RegExp(String.raw`\b${HANGUP_INTENT}\b`).test(reply);
}

/** Returns true when the senior clearly asked to end the call or agreed to KopiChat's closing prompt. */
export function seniorRequestedHangup(residentText: string, previousAgentText = ''): boolean {
  const text = cleanLine(residentText);
  if (!text || KEEP_GOING.test(text) || NEGATED_END.test(text) || NON_IMMEDIATE.test(text) || INTERROGATIVE.test(text)) {
    return false;
  }
  if (EXPLICIT_END.test(text)) return !DEFERRED.test(text);
  if (GOT_TO_GO.test(text) || BETTER_GO.test(text) || ALL_DONE.test(text) || FAREWELL_TURN.test(text)) return true;
  return isPlainAffirmation(text) && agentAskedToClose(previousAgentText);
}

/** Returns true when KopiChat actually delivered a spoken farewell rather than a question or retraction. */
export function containsAgentGoodbye(agentText: string): boolean {
  const text = cleanLine(agentText);
  return (
    /\b(?:goodbye|good bye|bye)\b/.test(text) &&
    !text.includes('?') &&
    !/\b(?:would you|do you|shall we|can we|anything else|spoke too soon|not|don't|do not|wait|keep talking|keep chatting)\b/.test(text)
  );
}

const FAREWELL_ACK_WORDS = new Set([
  'bye', 'goodbye', 'good', 'night', 'day', 'thank', 'thanks', 'you', 'too', 'same', 'to', 'ok', 'okay', 'alright', 'all', 'right',
  'yes', 'yeah', 'ya', 'yah', 'can', 'take', 'care', 'see', 'tomorrow', 'then', 'kopichat', 'kopi', 'cheers', 'and', 'oh', 'well',
  'so', 'much', 'very', 'a', 'lovely', 'have', 'nice', 'speak', 'talk', 'soon', 'for', 'now', 'dear', 'love',
  'goodnight', 'morning', 'afternoon', 'evening', 'calling', 'ringing', 'call', 'ring', 'chat', 'chatting', 'talking',
  'welcome', "you're", 'cheerio', 'ta', 'bless', 'god', 'mm', 'hmm', 'mhm', 'it', "it's", 'was', 'been', 'pleasure',
  'likewise', 'later', 'again', 'byee', 'lah', 'la', 'ah', 'lor',
]);

/** Returns true when the senior's closing reply simply returns the goodbye without starting a new topic. */
export function isBriefFarewellAck(residentText: string): boolean {
  return extractLetters(cleanLine(residentText)).every((w) => FAREWELL_ACK_WORDS.has(w));
}

export function closingPromptText(): string {
  return CLOSING_CONFIRM_QUESTION;
}
