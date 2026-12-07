/** Pure fictional Singapore AAC fixtures shared by the local preview and operator seed script.
 * Nothing imports this module from the production server; generating it performs no writes.
 */
import {
  DEFAULT_SG_TIMEZONE,
  formatZonedCalendarDate,
  mapWellnessDomains,
  PDPA_PRIVACY_NOTICE,
  sgtWallClockToUtc,
  type CallTag,
  type PainObservation,
  type TriageLevel,
  type Turn,
  type WellbeingTagId,
} from '@kopichat/core';
import type { CallRecord, Membership, Organization, Resident, ResidentPortrait, StoredCase } from '@kopichat/store';

export const DEMO_SEED = 'kopichat-aac-v1';
const DAY = 86_400_000;
const zone = DEFAULT_SG_TIMEZONE;

interface DemoSenior {
  name: string;
  preferredName: string;
}

const centres: readonly {
  key: string;
  name: string;
  staff: readonly string[];
  seniors: readonly DemoSenior[];
  times: readonly string[];
}[] = [
  {
    key: 'toapayoh',
    name: 'Toa Payoh Active Ageing Centre',
    staff: ['Wei Ling Tan', 'Faizal Rahman', 'Priya Nair', 'Marcus Lim'],
    seniors: [
      { name: 'Mdm Lim Siew Lan', preferredName: 'Auntie Siew Lan' },
      { name: 'Mr Rajendran Pillai', preferredName: 'Uncle Raj' },
      { name: 'Mdm Siti Aminah', preferredName: 'Makcik Siti' },
      { name: 'Mr Tan Boon Huat', preferredName: 'Uncle Boon Huat' },
      { name: 'Mdm Ong Ah Moi', preferredName: 'Auntie Ah Moi' },
    ],
    times: ['08:30', '10:00', '11:15', '14:30', '17:00'],
  },
  {
    key: 'tampines',
    name: 'Tampines Silver Care AAC',
    staff: ['Nurul Huda', 'Darren Koh', 'Meera Subramaniam', 'Cheryl Ng'],
    seniors: [
      { name: 'Mdm Wong Mei Ling', preferredName: 'Auntie Mei Ling' },
      { name: 'Mr Ismail Yusof', preferredName: 'Pakcik Ismail' },
      { name: 'Mdm Kavitha Devi', preferredName: 'Auntie Kavitha' },
      { name: 'Mr Chia Teck Seng', preferredName: 'Uncle Teck Seng' },
      { name: 'Mdm Goh Bee Choo', preferredName: 'Auntie Bee Choo' },
    ],
    times: ['09:00', '10:30', '12:00', '15:00', '18:00'],
  },
  {
    key: 'tiongbahru',
    name: 'Tiong Bahru Community Care AAC',
    staff: ['Jian Hao Lee', 'Aishah Salleh', 'Kavitha Menon', 'Rachel Chua'],
    seniors: [
      { name: 'Mdm Teo Sok Hoon', preferredName: 'Auntie Sok Hoon' },
      { name: 'Mr Heng Kwee Chuan', preferredName: 'Uncle Kwee Chuan' },
      { name: 'Mdm Halimah Ahmad', preferredName: 'Makcik Halimah' },
      { name: 'Mr Muthu Krishnan', preferredName: 'Uncle Muthu' },
      { name: 'Mdm Yeo Swee Eng', preferredName: 'Auntie Swee Eng' },
    ],
    times: ['08:45', '09:45', '11:30', '16:00', '18:30'],
  },
];

/** One answer in a demo call: what the senior says, what the review found, and the summary. */
interface Line {
  say: string;
  tags: WellbeingTagId[];
  note: string;
  gist: string;
  pain?: Omit<PainObservation, 'date'>;
}
interface Topic extends Line {
  ask: string;
  topic: string;
}
/** Per senior position across AACs (positions share living context and call themes). */
interface Talk {
  feeling: Line[];
  meals: Line[];
  topics: Topic[];
}

const line = (say: string, tags: WellbeingTagId[], note: string, gist: string, pain?: Omit<PainObservation, 'date'>): Line => ({
  say,
  tags,
  note,
  gist,
  ...(pain ? { pain } : {}),
});
const topic = (ask: string, say: string, tags: WellbeingTagId[], name: string, gist: string): Topic => ({
  ask,
  say,
  tags,
  note: '',
  topic: name,
  gist,
});

const talks: Talk[] = [
  {
    // Senior 1: Lives alone in HDB flat; tends corridor plants and chats with neighbour. Eats little in latest 2 calls (I2).
    feeling: [
      line('I am well, thank you. I slept nicely last night with the fan on.', ['body.feeling_well', 'sleep.slept_well'], 'Feels well and slept nicely.', 'feels well'),
      line('Quite well, thank you. I had my kopi-o along the corridor this morning.', ['body.feeling_well'], 'Feels well.', 'feels well'),
      line('A little tired today, the afternoon heat was quite strong, but otherwise okay.', ['body.tired'], 'A little tired from the heat, otherwise fine.', 'is a little tired'),
    ],
    meals: [
      line('I had kaya toast and half-boiled eggs for breakfast, and I will buy fish soup for lunch.', ['food.ate_well'], 'Kaya toast and eggs for breakfast; fish soup planned for lunch.', 'ate well'),
      line('I cooked steamed fish and rice last night, and kept some for lunch today.', ['food.cooked'], 'Cooked steamed fish and rice last night.', 'cooked dinner'),
      line('Plain porridge with pickled vegetables this morning, and a slice of papaya.', ['food.ate_well'], 'Porridge and papaya for breakfast.', 'ate well'),
    ],
    topics: [
      topic('How are your corridor plants doing?', 'My pandan and curry leaf plants are growing nicely after the rain.', ['activity.gardening'], 'Corridor plants', 'tended her corridor plants'),
      topic('Have you seen any neighbours this week?', 'Auntie Mei from two doors down came over for tea yesterday afternoon.', ['social.had_visitor'], 'A visit from a neighbour', 'had a visit from her neighbour'),
      topic('Have you heard from your family?', 'My daughter called on Sunday. She is bringing my grandson over next weekend.', ['social.family_contact'], 'A call from her daughter', 'heard from her daughter'),
      topic('Did you go out at all yesterday?', 'I walked down to the wet market early to buy fresh greens and bananas.', ['activity.went_out'], 'A trip to the wet market', 'walked to the wet market'),
    ],
  },
  {
    // Senior 2: Lives with spouse and needs care; reads the morning papers. Answers noticeably slower in recent calls (I3).
    feeling: [
      line('I am fine, thank you. I just finished reading the morning newspaper.', ['body.feeling_well'], 'Feels fine.', 'feels fine'),
      line('Not too bad lah. I slept right through the night for a change.', ['sleep.slept_well'], 'Slept well.', 'slept well'),
      line('A bit tired today. I woke up early at five and could not get back to sleep.', ['sleep.slept_badly'], 'Woke early and could not get back to sleep.', 'slept badly'),
    ],
    meals: [
      line('My wife made mee siam and teh-c for breakfast this morning.', ['food.ate_well'], 'Mee siam and teh-c for breakfast.', 'ate well'),
      line('We bought chicken rice from the hawker centre last night, and I finished the whole plate.', ['food.ate_well'], 'Finished chicken rice from the hawker centre.', 'ate well'),
      line('Kaya toast and kopi-c with the papers, same as most mornings.', ['food.ate_well'], 'Kaya toast and kopi-c for breakfast.', 'ate as usual'),
    ],
    topics: [
      topic('Was there anything interesting in the papers?', 'There was an article about the new community garden near the MRT station. I might go have a look.', ['activity.hobby'], 'The new community garden', 'read about the community garden'),
      topic('Have you been out this week?', 'My wife and I took a taxi to the polyclinic on Tuesday for my routine review.', ['activity.went_out'], 'A polyclinic check-up', 'went to the polyclinic with his wife'),
      topic('Has your family been in touch?', 'Our son called last night after work. He is busy, but he sounded cheerful.', ['social.family_contact'], 'A call from his son', 'heard from his son'),
      topic('Have you been watching anything good?', 'The badminton match is on tonight. I always watch it with my wife.', ['activity.hobby'], 'Badminton on television', 'is looking forward to the badminton'),
    ],
  },
  {
    // Senior 3: Lives alone; attends Active Ageing Centre exercise on Wednesdays. Reports knee pain/aches (I5).
    feeling: [
      line('I am well, thank you. The morning breeze was lovely today.', ['body.feeling_well'], 'Feels well.', 'feels well'),
      line('Quite good. I slept right through the night.', ['sleep.slept_well'], 'Slept through the night.', 'slept well'),
      line('Feeling okay today, just taking things slow around the flat.', ['body.feeling_well'], 'Feels okay at home.', 'feels okay'),
    ],
    meals: [
      line('I had economical bee hoon and kopi-o kosong from the coffee shop downstairs.', ['food.ate_well'], 'Bee hoon and kopi-o kosong from the kopitiam.', 'ate well'),
      line('I cooked a pot of ABC soup yesterday, and there is plenty left for lunch.', ['food.cooked'], 'Cooked a pot of ABC soup.', 'cooked soup'),
      line('Two soft-boiled eggs and wholemeal toast this morning, and sliced fish porridge last night.', ['food.ate_well'], 'Eggs and toast; fish porridge last night.', 'ate well'),
    ],
    topics: [
      topic('How was the Active Ageing Centre this week?', 'We did morning stretching and then had kopi together. I sat with my regular kakis.', ['social.saw_friends'], 'Active Ageing Centre session', 'saw her friends at the AAC'),
      topic('Have you been out today?', 'I took a slow walk to the nearby FairPrice and back. Took about twenty minutes.', ['activity.walk'], 'A walk to the supermarket', 'walked to the supermarket'),
      topic('Has anyone been in touch?', 'My niece video-called yesterday evening to show me her baby.', ['social.family_contact'], 'A call from her niece', 'heard from her niece'),
      topic('What have you been doing at home?', 'I have been organising old family photos from the kampung days into an album.', ['activity.hobby'], 'A family photo album', 'has been sorting photographs'),
    ],
  },
  {
    // Senior 4: Lives with spouse; enjoys reading and weekend family dinners. Healthy baseline (no case).
    feeling: [
      line('Very well, thank you. I was reading by the window earlier.', ['body.feeling_well'], 'Feels well.', 'feels well'),
      line('Good, thank you. Slept well last night.', ['sleep.slept_well'], 'Slept well.', 'slept well'),
      line('A little tired today. The grandchildren were running around all weekend.', ['body.tired'], 'A little tired after a lively family weekend.', 'is a little tired'),
    ],
    meals: [
      line('My wife cooked curry chicken and rice last night, very shiok.', ['food.ate_well'], 'Curry chicken and rice for dinner.', 'ate well'),
      line('Thosai and teh halia at the hawker centre for breakfast, and a sandwich for lunch.', ['food.ate_well'], 'Thosai for breakfast and a sandwich for lunch.', 'ate well'),
      line('I fried some kai lan and made an omelette for lunch today.', ['food.cooked'], 'Cooked vegetables and omelette for lunch.', 'cooked lunch'),
    ],
    topics: [
      topic('What are you reading at the moment?', 'A book about old Singapore shophouses and heritage streets. Almost halfway through.', ['activity.hobby'], 'A book about Singapore heritage', 'is reading about Singapore heritage'),
      topic('Is your family visiting this weekend?', 'Yes, my son and the two grandchildren are coming over for steamboat on Saturday.', ['social.family_contact', 'mood.looking_forward'], 'Family steamboat on Saturday', 'is looking forward to a family visit'),
      topic('Did you go out yesterday?', 'I took the MRT to the regional library to return two books and borrow three more.', ['activity.went_out'], 'A visit to the library', 'went to the library'),
      topic('Have you chatted with anyone today?', 'My neighbour and I sat at the void deck and talked about the rain this week.', ['social.saw_friends'], 'A chat at the void deck', 'chatted with his neighbour'),
    ],
  },
  {
    // Senior 5: Lives alone; calls paused while staying with daughter's family. Healthy (no case).
    feeling: [
      line('Quite well, thank you.', ['body.feeling_well'], 'Feels well.', 'feels well'),
      line('Good, thank you. I slept well.', ['sleep.slept_well'], 'Slept well.', 'slept well'),
      line('I am well. Just packing my things for my stay with my daughter.', ['body.feeling_well', 'mood.looking_forward'], 'Feels well and looks forward to staying with family.', 'feels well'),
    ],
    meals: [
      line('I had yong tau foo soup and rice for lunch.', ['food.ate_well'], 'Yong tau foo soup and rice for lunch.', 'ate well'),
      line('I steamed some kueh this morning and shared a box with my neighbour.', ['food.cooked'], 'Steamed kueh to share.', 'steamed kueh for a neighbour'),
      line('A banana and oats for breakfast, and lor mee for lunch.', ['food.ate_well'], 'Oats and banana for breakfast; lor mee for lunch.', 'ate well'),
    ],
    topics: [
      topic('Have you heard from your daughter?', 'She called last night. We are planning my two-week stay at her place in Punggol.', ['social.family_contact'], 'Planning a stay with her daughter', 'is planning to stay with her daughter'),
      topic('Did you go out today?', 'I went to the SingPost counter and then had teh-o with my friend at the kopitiam.', ['social.saw_friends', 'activity.went_out'], 'Teh-o with a friend', 'had teh-o with a friend'),
      topic('What have you been doing at home?', 'I have been crocheting a small blanket for my granddaughter.', ['activity.hobby'], 'Crocheting a blanket', 'is crocheting a blanket'),
      topic('Have you been for a walk lately?', 'I strolled along the park connector this morning before the sun got too hot.', ['activity.walk'], 'A morning walk along the park connector', 'walked along the park connector'),
    ],
  },
];

/** Senior 1's meals in the latest two calls (I2 urgent case). */
const poorMeals: Record<string, Line> = {
  '0:0': line('I have had very little to eat for two days. I just do not have any appetite.', ['food.ate_little'], 'Has eaten very little for two days and has no appetite.', 'has hardly eaten'),
  '0:1': line('Not much since yesterday. Just some plain tea and a few cream crackers.', ['food.ate_little'], 'Only tea and crackers since yesterday; low appetite.', 'has eaten little'),
};

/** Senior 3's body pain lines (I5 case): persistent 3-day knee pain at Toa Payoh AAC, mild stiffness at other AACs. */
const persistentPainLines: Record<number, Line> = {
  0: line(
    'My right knee has been aching for three days already, quite stiff when I walk to the hawker centre.',
    ['body.pain'],
    'Persistent right knee ache for three days affecting walks to the hawker centre.',
    'has persistent knee pain',
    { severity: 'moderate', area: 'knee', limitsDailyActivity: true, reportedPainDays: 3 },
  ),
  1: line(
    'My knee is still quite sore today when climbing the steps near the void deck.',
    ['body.pain'],
    'Right knee remains sore on steps near the void deck.',
    'has a sore knee',
    { severity: 'moderate', area: 'knee', limitsDailyActivity: true, reportedPainDays: 2 },
  ),
  2: line(
    'My right knee feels a bit tight and achy after my morning walk.',
    ['body.pain'],
    'Mild right knee tightness after morning walk.',
    'noticed knee stiffness',
    { severity: 'mild', area: 'knee', limitsDailyActivity: false, reportedPainDays: 1 },
  ),
};

const mildPainLine = line(
  'My lower back feels a little stiff this morning, nothing serious, just a bit tight.',
  ['body.pain'],
  'Mild lower back stiffness this morning; suggested gentle stretching.',
  'has mild lower back stiffness',
  { severity: 'mild', area: 'back', limitsDailyActivity: false, reportedPainDays: 1 },
);

/** The last call before Senior 5's pause. */
const awayTopic = topic(
  'Are you still going to stay with your daughter?',
  'Yes, she is picking me up tomorrow morning. I will be with her family for two weeks, so there is no need to call me while I am away.',
  ['social.family_contact', 'mood.looking_forward'],
  'Two weeks with her daughter’s family',
  'is going to stay with her daughter',
);

const concernTags = new Set<WellbeingTagId>(['food.ate_little', 'body.tired', 'body.pain', 'sleep.slept_badly']);
const ack = (l: Line, day: number) =>
  l.tags.some((t) => concernTags.has(t))
    ? l.tags.includes('food.ate_little')
      ? 'I am sorry to hear that. I will let your Active Ageing Centre care team know.'
      : l.tags.includes('body.pain')
        ? 'Sorry to hear about that ache. Take it gently today, and I will share this with your care team.'
        : 'I hope you can get some good rest today.'
    : ['That is good to hear.', 'That sounds lovely.', 'I am glad to hear it.'][day % 3]!;

const greeting = (callTime: string) => {
  const hour = Number(callTime.slice(0, 2));
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
};

/** Speaking time: roughly 2.6 words a second for KopiChat, 2.2 for the senior. */
function timed(lines: { speaker: Turn['speaker']; text: string }[], answerGapMs: number): Turn[] {
  let at = 1500;
  return lines.map(({ speaker, text }) => {
    const words = text.split(/\s+/).length;
    const startMs = at + (speaker === 'resident' ? answerGapMs : 700);
    const endMs = startMs + Math.round((words / (speaker === 'resident' ? 2.2 : 2.6)) * 1000);
    at = endMs;
    return { speaker, text, startMs, endMs };
  });
}

/** One demo call: greeting and how they feel, meals, one more topic, goodbye. */
function demoCall(centreIndex: number, i: number, day: number, preferredName: string, callTime: string, last: boolean) {
  const talk = talks[i]!;
  let feeling = talk.feeling[(day + i) % talk.feeling.length]!;
  if (i === 2) {
    if (centreIndex === 0 && persistentPainLines[day]) {
      feeling = persistentPainLines[day]!;
    } else if (centreIndex > 0 && day === 0) {
      feeling = mildPainLine;
    }
  }
  const meals = poorMeals[`${i}:${day}`] ?? talk.meals[(day * 2 + i) % talk.meals.length]!;
  const more = last ? awayTopic : talk.topics[day % talk.topics.length]!;
  const goodbye = last
    ? `Thank you, ${preferredName}. I will let your care team know, and we will call again when you are home. Enjoy your stay. Goodbye.`
    : `Thank you, ${preferredName}. I will call again tomorrow at the usual time. Goodbye.`;
  // Senior 2's recent answers come noticeably later than usual (the I3 case).
  const answerGapMs = i === 1 && day < 3 ? 2900 : 1300;
  const transcript = timed(
    [
      { speaker: 'agent', text: `${greeting(callTime)}, ${preferredName}. This is KopiChat with your daily call. How are you feeling today?` },
      { speaker: 'resident', text: feeling.say },
      { speaker: 'agent', text: `${ack(feeling, day)} What have you had to eat today?` },
      { speaker: 'resident', text: meals.say },
      { speaker: 'agent', text: `${ack(meals, day + 1)} ${more.ask}` },
      { speaker: 'resident', text: more.say },
      { speaker: 'agent', text: goodbye },
    ],
    answerGapMs,
  );
  const tags: CallTag[] = [
    [feeling, 1],
    [meals, 3],
    [more, 5],
  ].flatMap(([l, turn]) => (l as Line).tags.map((id) => ({ id, turn: turn as number, basis: 'said' as const, confidence: 0.9 })));
  const gist = [feeling.gist, meals.gist, more.gist];
  const headline = `${preferredName} ${gist.slice(0, -1).join(', ')} and ${gist.at(-1)}.`;
  return {
    transcript,
    tags,
    headline,
    poorFood: meals.tags.includes('food.ate_little'),
    pain: feeling.pain,
    summary: { health: feeling.note, meals: meals.note, topics: [more.topic] },
    feelingTurn: transcript[1]!,
    mealTurn: transcript[3]!,
  };
}

export interface DemoViewer {
  uid: string;
  email: string;
  name?: string;
}
export interface DemoData {
  organizations: Organization[];
  memberships: Membership[];
  residents: Resident[];
  calls: CallRecord[];
  cases: StoredCase[];
}

export function generateDemoSeedData(now: Date, viewer?: DemoViewer): DemoData {
  const result: DemoData = { organizations: [], memberships: [], residents: [], calls: [], cases: [] };
  const at = now.toISOString();
  const joined = new Date(now.getTime() - 60 * DAY).toISOString();
  const portraits: ResidentPortrait[] = ['grandmother-2', 'grandfather-1', 'grandmother-1', 'grandfather-4', 'grandmother-4'];
  const roles = ['owner', 'admin', 'member', 'member'] as const;
  for (const [centreIndex, centre] of centres.entries()) {
    const orgId = `demo-aac-${centre.key}`;
    result.organizations.push({
      id: orgId,
      name: centre.name,
      timeZone: zone,
      status: 'active',
      // Hosted demo AACs deliberately remain unverified: no outbound contact.
      billing: { plan: 'trial', email: `billing@${centre.key}.example.invalid`, limits: { residents: 20, members: 10 } },
      createdAt: joined,
      createdBy: DEMO_SEED,
      updatedAt: at,
    });
    const members = centre.staff.map((name, i): Membership => ({
      orgId,
      uid: `demo-${centre.key}-${i + 1}`,
      name,
      email: `${name.toLowerCase().replaceAll(' ', '.')}@${centre.key}.example.invalid`,
      role: roles[i]!,
      status: 'active',
      joinedAt: new Date(Date.parse(joined) + i * DAY).toISOString(),
      updatedAt: at,
    }));
    result.memberships.push(...members);
    if (viewer && !members.some((m) => m.uid === viewer.uid)) {
      result.memberships.push({ ...viewer, orgId, role: 'admin', status: 'active', joinedAt: joined, updatedAt: at });
    }
    for (const [i, senior] of centre.seniors.entries()) {
      const id = `demo-${centre.key}-senior-${i + 1}`;
      const owner = members[i % members.length]!;
      const callTime = centre.times[i]!;
      const resident: Resident = {
        id,
        orgId,
        name: senior.name,
        preferredName: senior.preferredName,
        portrait: portraits[i]!,
        phone: '',
        channel: 'pstn',
        callTime,
        timeZone: zone,
        synthetic: true,
        active: i !== 4,
        vulnerability: { livesAlone: i % 2 === 0, hasCloseSupporter: i !== 1, needsCare: i === 1, chronicConditions: [] },
        householdNotes: [
          'Enjoys tending corridor plants and chatting with neighbours in the afternoon.',
          'Prefers a call after kaya toast and reading the morning newspaper.',
          'Attends the Active Ageing Centre morning exercise group on Wednesdays.',
          'Likes discussing Singapore heritage books and weekend family steamboat dinners.',
          'Daily calls are paused while staying with her daughter in Punggol.',
        ][i]!,
        owner: { uid: owner.uid, name: owner.name!, email: owner.email, since: joined },
        staff: { uid: owner.uid, name: owner.name!, phone: '', email: owner.email },
        familyLookup: [],
        familyAccess: [],
        callConsent: { accepted: true, noticeVersion: PDPA_PRIVACY_NOTICE.version, recordedAt: joined, recordedBy: DEMO_SEED },
        consent: { shareMood: true, recordedAt: joined, recordedBy: DEMO_SEED },
        serviceStartedAt: joined,
        createdAt: joined,
        updatedAt: at,
      };
      result.residents.push(resident);
      const todayCall = sgtWallClockToUtc(formatZonedCalendarDate(now, zone), callTime, zone);
      // Only completed past calls. History follows each senior's schedule, even before today's slot.
      const latest = new Date(todayCall.getTime() + 240_000 <= now.getTime() ? todayCall.getTime() : todayCall.getTime() - DAY);
      const concern = i < 3;
      const paused = !resident.active;
      let latestMeal: Turn | undefined;
      let latestFeeling: Turn | undefined;
      for (let day = 0; day < 7; day++) {
        // A paused senior's history stops at the call where they said they were going away.
        const startedAt = new Date(latest.getTime() - (day + (paused ? 3 : 0)) * DAY).toISOString();
        const call = demoCall(centreIndex, i, day, resident.preferredName, callTime, paused && day === 0);
        const durationSec = Math.ceil(call.transcript.at(-1)!.endMs / 1000) + 2;
        const endedAt = new Date(Date.parse(startedAt) + durationSec * 1000).toISOString();
        const callDate = formatZonedCalendarDate(new Date(startedAt), zone);
        if (day === 0) {
          latestMeal = call.mealTurn;
          latestFeeling = call.feelingTurn;
        }
        result.calls.push({
          id: `demo-call-${day + 1}`,
          residentId: id,
          source: 'imported',
          synthetic: true,
          status: 'completed',
          channel: 'pstn',
          startedAt,
          endedAt,
          durationSec,
          createdAt: startedAt,
          localDate: callDate,
          analysisPending: false,
          summary: call.summary,
          familySummary: call.summary,
          transcript: call.transcript,
          wellbeing: { tags: call.tags, domains: mapWellnessDomains(call.tags.map((t) => t.id)), headline: call.headline },
          analysis: {
            at: endedAt,
            turns: call.transcript.length,
            intake: { date: callDate, status: call.poorFood ? 'poor' : 'normal' },
            ...(call.pain ? { pain: { date: callDate, ...call.pain } } : {}),
            memory: { topics: call.summary.topics, plans: [], likes: [] },
          },
        });
      }
      if (concern) {
        if (i === 0) {
          // I2: Nutrition & meals (urgent)
          result.cases.push({
            id: `demo-${centre.key}-case-1`,
            orgId,
            residentId: id,
            rule: 'I2',
            autoUrgency: 'urgent',
            status: centreIndex === 1 ? 'in_progress' : 'open',
            firstDetectedAt: latest.toISOString(),
            updatedAt: latest.toISOString(),
            notifications: [],
            detections: [
              {
                residentId: id,
                rule: 'I2',
                urgency: 'urgent',
                confidence: 0.9,
                detectedAt: latest.toISOString(),
                poorIntakeDays: 2,
                summary: 'Very little to eat for two days.',
                evidence: [
                  {
                    callId: 'demo-call-1',
                    quote: 'I have had very little to eat for two days.',
                    startMs: latestMeal!.startMs,
                    endMs: latestMeal!.endMs,
                  },
                ],
              },
            ],
          });
        } else if (i === 1) {
          // I3: Speech & cognitive baseline (action)
          result.cases.push({
            id: `demo-${centre.key}-case-2`,
            orgId,
            residentId: id,
            rule: 'I3',
            autoUrgency: 'action',
            status: 'open',
            firstDetectedAt: latest.toISOString(),
            updatedAt: latest.toISOString(),
            notifications: [],
            detections: [
              {
                residentId: id,
                rule: 'I3',
                urgency: 'action',
                confidence: 0.9,
                detectedAt: latest.toISOString(),
                summary: 'Taking longer to answer than their usual pattern.',
                evidence: [],
              },
            ],
          });
        } else {
          // I5: Body pain & aches (action with connect_doctor for Toa Payoh; watch with gentle_exercises for others)
          const persistent = centreIndex === 0;
          const urgency: TriageLevel = persistent ? 'action' : 'watch';
          const painArea = persistent ? 'knee' : 'back';
          const painDays = persistent ? 3 : 1;
          const painGuidance = persistent ? ('connect_doctor' as const) : ('gentle_exercises' as const);
          const summary = persistent
            ? 'Persistent right knee ache over 3 days affecting walks; recommend connecting with a GP or polyclinic.'
            : 'Mild lower back stiffness reported; suggest gentle stretching exercises and monitor.';
          const quote = persistent
            ? 'My right knee has been aching for three days already, quite stiff when I walk to the hawker centre.'
            : 'My lower back feels a little stiff this morning, nothing serious, just a bit tight.';
          result.cases.push({
            id: `demo-${centre.key}-case-3`,
            orgId,
            residentId: id,
            rule: 'I5',
            autoUrgency: urgency,
            status: 'open',
            firstDetectedAt: latest.toISOString(),
            updatedAt: latest.toISOString(),
            notifications: [],
            detections: [
              {
                residentId: id,
                rule: 'I5',
                urgency,
                confidence: 0.9,
                detectedAt: latest.toISOString(),
                painArea,
                painDays,
                painGuidance,
                summary,
                evidence: [
                  {
                    callId: 'demo-call-1',
                    quote,
                    startMs: latestFeeling!.startMs,
                    endMs: latestFeeling!.endMs,
                  },
                ],
              },
            ],
          });
        }
      }
    }
  }
  return result;
}
