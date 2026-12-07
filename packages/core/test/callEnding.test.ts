import { describe, expect, it } from 'vitest';
import {
  CLOSING_CONFIRM_QUESTION,
  closingPromptText,
  containsAgentGoodbye,
  isBriefFarewellAck,
  seniorRequestedHangup,
} from '../src/callEnding.js';

const ASKED = `That sounds like a lovely morning. ${CLOSING_CONFIRM_QUESTION}`;

describe('seniorRequestedHangup', () => {
  it.each([
    'I have to go now.',
    "I've got to go lah",
    'Okay, goodbye!',
    'Bye bye',
    'Thank you, bye KopiChat',
    "That's all for today, bye KopiChat.",
    "Let's end the call.",
    "I'd like to finish for today",
    'Can we stop talking now',
    'Well, I must go now.',
  ])('hears "%s" as wanting to end', (said) => {
    expect(seniorRequestedHangup(said)).toBe(true);
  });

  it.each([
    "I don't want to hang up yet",
    "This isn't the end of our chat",
    'I am not ready to say goodbye',
    'Wait, one more thing before we end the call',
    'If you need to go, we can end the call',
    'When we finish the call I will make kopi',
    'Bye, see you tomorrow',
    "Let's end the call later",
    'We can talk again next time',
    'My son said I should hang up on these calls',
    'She told me to say goodbye to you',
    'Are we finished?',
    'Is that it?',
    'Do you have to go?',
    'Why do you want to hang up',
    '',
    '   ',
  ])('keeps call open for "%s"', (said) => {
    expect(seniorRequestedHangup(said, ASKED)).toBe(false);
  });

  describe('plain affirmations (including Singlish)', () => {
    it.each(['Yes', 'Ya lah', 'Can lah', 'Okay lah, thank you', 'Yes, okay, thank you.', 'Yes dear', 'Okay then', 'Yes, I think so', "Yes, don't worry"])(
      'accepts "%s" right after KopiChat asked to close',
      (said) => {
        expect(seniorRequestedHangup(said, ASKED)).toBe(true);
      },
    );

    it('rejects plain affirmations without the closing question or with negation/extra content', () => {
      expect(seniorRequestedHangup('Yes')).toBe(false);
      expect(seniorRequestedHangup('Can lah', 'Did you take your kopi?')).toBe(false);
      expect(seniorRequestedHangup('Yes', 'Would you like to chat more or end the call?')).toBe(false);
      expect(seniorRequestedHangup('Yes', 'Is that all? Would you like to end our call now?')).toBe(false);
      expect(seniorRequestedHangup("Yes, I'm fine", ASKED)).toBe(false);
      expect(seniorRequestedHangup('No', ASKED)).toBe(false);
      expect(seniorRequestedHangup('Cannot', ASKED)).toBe(false);
      expect(seniorRequestedHangup("Yes... I don't think so", ASKED)).toBe(false);
      expect(seniorRequestedHangup('yes', 'that was nice would you like to end our call now')).toBe(true);
    });
  });
});

describe('containsAgentGoodbye & isBriefFarewellAck', () => {
  it('detects agent goodbyes and excludes questions or retractions', () => {
    expect(closingPromptText()).toBe(CLOSING_CONFIRM_QUESTION);
    expect(containsAgentGoodbye('Thank you, Auntie Lim. It was lovely chatting. Goodbye!')).toBe(true);
    expect(containsAgentGoodbye('Take care. Bye for now.')).toBe(true);
    expect(containsAgentGoodbye('Before we say goodbye, is there anything else?')).toBe(false);
    expect(containsAgentGoodbye('Oh, I spoke too soon. Not goodbye yet.')).toBe(false);
    expect(containsAgentGoodbye('')).toBe(false);
  });

  it('accepts brief English and Singlish farewell replies while reopening on new topics', () => {
    for (const said of ['Bye!', 'Okay lah, take care ah. Bye bye.', 'See you tomorrow then', 'Thanks KopiChat', 'Mm-hmm', '']) {
      expect(isBriefFarewellAck(said)).toBe(true);
    }
    for (const said of ['Oh wait', 'Actually, one more thing', 'Bye. Oh, my knee hurts', 'Hang on']) {
      expect(isBriefFarewellAck(said)).toBe(false);
    }
  });
});
