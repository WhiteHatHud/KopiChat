import { describe, expect, it } from 'vitest';
import { AcuteSymptomWatcher, cleanSpokenText, scanAcuteSymptoms, type AcuteCategory } from '../src/acuteSymptoms.js';

function categories(text: string): AcuteCategory[] {
  return scanAcuteSymptoms(text).map((s) => s.category).sort();
}

describe('scanAcuteSymptoms: clear present-tense claims (I1)', () => {
  it.each<[string, AcuteCategory]>([
    ['My chest hurts so much.', 'chest_pain'],
    ['I have a terrible pain in my chest', 'chest_pain'],
    ['There is a lot of pressure across my chest right now', 'chest_pain'],
    ['My chest feels tight', 'chest_pain'],
    ['I think I am having a heart attack', 'chest_pain'],
    ['My heart is racing and pounding', 'chest_pain'],
    ["I can't breathe", 'breathing'],
    ['I cannot breathe properly', 'breathing'],
    ['I can not breathe', 'breathing'],
    ["I'm not able to breathe", 'breathing'],
    ['It is hard to breathe today', 'breathing'],
    ["I'm really short of breath", 'breathing'],
    ['I fell in the toilet and I can’t get up', 'unable_to_move'],
    ["I'm on the floor, I can't move", 'unable_to_move'],
    ['I have been stuck on the floor since this morning', 'unable_to_move'],
    ['My left side is numb, numbness down my arm', 'stroke_signs'],
    ['I feel weak on one side', 'stroke_signs'],
    ['My words are slurring', 'stroke_signs'],
    ["I can't lift my arm", 'stroke_signs'],
    ['I think I fainted earlier', 'loss_of_consciousness'],
    ["I feel like I'm about to faint", 'loss_of_consciousness'],
    ["I'm bleeding and it won't stop", 'severe_bleeding'],
    ['I was coughing up blood this morning', 'severe_bleeding'],
    ["I'm dying", 'fear_of_dying'],
    ['I feel like I am going to die', 'fear_of_dying'],
    ['Please call 995', 'calling_for_help'],
    ['Please call an ambulance', 'calling_for_help'],
    ['Please help me', 'calling_for_help'],
    ['I have the worst headache of my life', 'sudden_headache'],
    ['This headache came on suddenly', 'sudden_headache'],
    ["I can't see anything out of my left eye", 'vision_loss'],
    ['I have lost the sight in one eye', 'vision_loss'],
    ["I'm seeing double", 'vision_loss'],
    ["I can't keep my balance at all", 'balance_loss'],
    ['The room is spinning', 'balance_loss'],
  ])('%s -> %s', (text, category) => {
    expect(categories(text)).toContain(category);
  });

  it('detects several categories in one utterance and preserves verbatim quote', () => {
    expect(categories("My chest hurts and I can't breathe")).toEqual(['breathing', 'chest_pain']);
    const [s] = scanAcuteSymptoms('  My CHEST hurts.  ');
    expect(s?.quote).toBe('My CHEST hurts.');
    expect(s?.matched).toBe('chest hurts');
  });
});

describe('scanAcuteSymptoms: Singlish hedging and understated emergencies', () => {
  it.each([
    'Aiyah, nothing serious lah, chest a bit tight only, later see how',
    'Never mind lah, my chest very pain only',
    "It's nothing serious, but my chest hurts a little",
    'Not a big deal, but my chest feels a bit funny',
    'Oh it is probably nothing, my chest is kind of tight',
    "I don't know why, my chest feels strange",
    "I don't think it is serious, but I can't catch my breath",
    "My chest isn't right today",
  ])('%s', (text) => {
    const signals = scanAcuteSymptoms(text);
    expect(signals.length).toBeGreaterThan(0);
  });

  it('marks Singlish hedged complaints as hedged with 0.7 confidence, never dropping them', () => {
    const [s] = scanAcuteSymptoms('Aiyah, nothing serious lah, chest a bit tight only, later see how');
    expect(s?.category).toBe('chest_pain');
    expect(s?.hedged).toBe(true);
    expect(s?.confidence).toBe(0.7);

    const [clear] = scanAcuteSymptoms('My chest hurts');
    expect(clear?.hedged).toBe(false);
    expect(clear?.confidence).toBe(0.9);
  });
});

describe('scanAcuteSymptoms: exclusions (negation, distant past, third person, idioms)', () => {
  it.each([
    'No chest pain today',
    "I don't have any chest pain",
    "My chest doesn't hurt anymore",
    "I haven't had any trouble breathing",
    'Never been short of breath',
    'Nothing wrong with my chest',
    'There is no pressure in my chest',
    "I'm not dying, don't worry",
    'Without any pain in my chest',
    'Years ago I had a heart attack',
    'I had chest pain a few months ago',
    'When I was young, I used to get short of breath',
    'Last year I fainted at the park',
    'In 2019 I had a heart attack',
    'My friend was in hospital with chest pain',
    'My husband had a heart attack',
    "She said she can't breathe at night",
    'My neighbour fell and could not get up',
    'Mrs Ong had a heart attack on the bus',
    'If I ever had chest pain I would call the doctor',
    "I'm dying for a cup of kopi",
    'Oh, you gave me a heart attack when the phone rang!',
    'My heart was racing when I watched the badminton final',
    'I was out of breath after the stairs, but it passed once I sat down',
    "I can't stand the humid weather",
    "I can't move the cabinet on my own",
    'Can you send someone to fix the tap?',
    'I need a doctor to look at my knee',
    'I made kaya toast this morning and watched the birds',
  ])('does not falsely trigger on: %s', (text) => {
    expect(scanAcuteSymptoms(text)).toEqual([]);
  });

  it('still catches ongoing or first-person clauses alongside exclusions', () => {
    expect(categories("No fever, but I can't breathe")).toEqual(['breathing']);
    expect(categories('I had chest pain years ago and I still do today')).toEqual(['chest_pain']);
    expect(categories('My daughter says my chest pain is nothing, but it hurts')).toEqual(['chest_pain']);
    expect(categories('I fell in the bathroom and cannot get up')).toEqual(['unable_to_move']);
    expect(categories('my left arm is heavy')).toEqual(['stroke_signs']);
    expect(categories('my leg feels heavy after the walk')).toEqual([]);
  });
});

describe('cleanSpokenText', () => {
  it('normalizes case, apostrophes, and ability phrasing', () => {
    expect(cleanSpokenText('I CAN’T  breathe')).toBe("i can't breathe");
    expect(cleanSpokenText('I cant breathe')).toBe("i can't breathe");
    expect(cleanSpokenText('I am not able to stand')).toBe('i am unable to stand');
  });
});

describe('AcuteSymptomWatcher', () => {
  it('buffers fragments across a turn and emits each category once per call', () => {
    const watcher = new AcuteSymptomWatcher();
    expect(watcher.push('Well, my chest', { startMs: 1000, endMs: 1500 })).toEqual([]);
    const signals = watcher.push('feels very tight lah', { startMs: 1500, endMs: 2600 });
    expect(signals.map((s) => s.category)).toEqual(['chest_pain']);
    expect(signals[0]?.startMs).toBe(1000);
    expect(signals[0]?.endMs).toBe(2600);
    expect(watcher.hasEmergency).toBe(true);

    watcher.endTurn();
    expect(watcher.push('My chest still hurts')).toEqual([]);
    expect(watcher.push("and I can't breathe").map((s) => s.category)).toEqual(['breathing']);
  });

  it('does not bleed text across turn boundaries', () => {
    const watcher = new AcuteSymptomWatcher();
    watcher.push('My chest');
    watcher.endTurn();
    expect(watcher.push('is fine, thank you')).toEqual([]);
    expect(watcher.hasEmergency).toBe(false);
    expect(watcher.push('   ')).toEqual([]);
  });
});
