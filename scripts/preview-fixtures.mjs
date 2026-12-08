// Entirely fictional Singapore Active Ageing Centre data for matched screenshots;
// used only in the local in-memory preview.
const at = '2026-10-09T00:30:00.000Z';
const domains = { body: 'good', food: 'concern', sleep: 'unmentioned', mood: 'unmentioned', social: 'good', activity: 'good' };
const levels = [
  ['emergency', 'Immediate action', 'Act now'],
  ['urgent', 'Review today', 'Check today'],
  ['action', 'Review soon', 'Within a few days'],
  ['watch', 'Monitor', 'Monitor for now'],
];
const people = [
  {
    name: 'Mdm Lim Siew Lan',
    urgency: 'urgent',
    rule: 'I2',
    text: 'Very little to eat for two days.',
    reason: 'Barely eating for 2 days in a row. Lives alone.',
    painArea: null,
    painDays: null,
    painGuidance: null,
    painGuidanceLabel: null,
  },
  {
    name: 'Mr Rajendran Pillai',
    urgency: 'action',
    rule: 'I3',
    text: 'Taking longer to answer than usual.',
    reason: 'Speech has changed from their usual pattern. Needs care.',
    painArea: null,
    painDays: null,
    painGuidance: null,
    painGuidanceLabel: null,
  },
  {
    name: 'Mdm Siti Aminah',
    urgency: 'action',
    rule: 'I5',
    text: 'Persistent right knee ache over 3 days affecting walks; recommend connecting with a GP or polyclinic.',
    reason: 'Reported knee pain or soreness over 3 days (connect with doctor/polyclinic). Lives alone.',
    painArea: 'knee',
    painDays: 3,
    painGuidance: 'connect_doctor',
    painGuidanceLabel: 'Recommend connecting with GP or polyclinic',
  },
  {
    name: 'Mr Tan Boon Huat',
    urgency: 'watch',
    rule: 'I5',
    text: 'Mild lower back stiffness reported; suggest gentle stretching exercises and monitor.',
    reason: 'Reported back pain or soreness (gentle exercises suggested).',
    painArea: 'back',
    painDays: 1,
    painGuidance: 'gentle_exercises',
    painGuidanceLabel: 'Suggest gentle stretching exercises and monitor',
  },
];
const summary = {
  health: 'Said she feels well today.',
  meals: 'Only plain tea and a few cream crackers.',
  topics: ['Her corridor plants', 'A call from her daughter'],
};
const transcript = [
  { speaker: 'agent', text: 'Have you had something to eat today?', startMs: 20000, endMs: 23500 },
  { speaker: 'resident', text: 'Just plain tea and a few cream crackers, dear. I have not had much appetite these last two days.', startMs: 25000, endMs: 32000 },
  { speaker: 'agent', text: 'Thank you for telling me. Has your daughter been in touch?', startMs: 33000, endMs: 38000 },
  { speaker: 'resident', text: 'Yes, she called on Sunday. She is bringing my grandson over next weekend.', startMs: 39000, endMs: 43500 },
];
const notifications = [{ recipient: 'staff', channel: 'email', sentAt: at, address: 'staff@example.invalid', delivery: undefined }];
const foodTag = { id: 'food.ate_little', label: 'Ate little', domain: 'food', polarity: 'concern' };
const socialTag = { id: 'social.family_contact', label: 'Talked with family', domain: 'social', polarity: 'positive' };
const days = Array.from({ length: 14 }, (_, i) => ({
  date: new Date(Date.parse('2026-09-26T00:00:00Z') + i * 86400000).toISOString().slice(0, 10),
  tagged: i !== 5,
  domains: i === 5 ? null : { ...domains, food: i >= 12 ? 'concern' : 'good', social: i % 3 === 0 ? 'unmentioned' : 'good' },
}));

export const fixtures = {
  queue: {
    items: people.map((p, i) => ({
      caseId: 'case-' + (i + 1),
      residentId: 'res-' + (i + 1),
      residentName: p.name,
      urgency: p.urgency,
      urgencyLabel: levels.find((l) => l[0] === p.urgency)[1],
      urgencyMeaning: levels.find((l) => l[0] === p.urgency)[2],
      rule: p.rule,
      summary: p.text,
      reason: p.reason,
      score: 30 - i,
      detectedAt: at,
      status: 'open',
      statusLabel: 'Not started',
      notifications: i === 0 ? notifications : [],
      painArea: p.painArea,
      painDays: p.painDays,
      painGuidance: p.painGuidance,
      painGuidanceLabel: p.painGuidanceLabel,
    })),
    legend: levels.map(([urgency, label, action]) => ({ urgency, label, action })),
    unreached: { items: [], note: null },
  },
  detail: {
    case: {
      id: 'case-1',
      rule: 'I2',
      ruleName: 'Nutrition & meals',
      urgency: 'urgent',
      urgencyLabel: 'Review today',
      urgencyMeaning: 'Needs checking today: contact the senior directly.',
      autoUrgency: 'urgent',
      staffUrgency: null,
      staffScoreOffset: 0,
      status: 'open',
      statusLabel: 'Not started',
      reason: 'Very little to eat for two days. Lives alone and has no close supporter nearby.',
      score: 30,
      firstDetectedAt: at,
      updatedAt: at,
      notifications,
      outcome: null,
    },
    resident: {
      id: 'res-1',
      name: 'Mdm Lim Siew Lan',
      preferredName: 'Auntie Siew Lan',
      phone: '+6590000001',
      householdNotes: 'Enjoys tending corridor plants. Daughter Hui Min phones every Sunday.',
      synthetic: true,
      vulnerability: { livesAlone: true, hasCloseSupporter: false, needsCare: false, chronicConditions: [] },
    },
    detections: [
      {
        summary: 'Very little to eat for two days.',
        detectedAt: at,
        evidence: [{ callId: 'call-1', quote: transcript[1].text, startMs: 25000, endMs: 32000, audioUrl: null }],
      },
    ],
    calls: [
      { id: 'call-1', startedAt: at, status: 'completed', durationSec: 240, summary, transcript },
      { id: 'call-2', startedAt: '2026-10-08T00:30:00.000Z', status: 'completed', durationSec: 220, summary, transcript: [] },
    ],
    speechTrend: [],
    speechBaseline: null,
    screening: {
      asOf: at,
      domains: [{ domain: 'nutrition', label: 'Nutrition', answered: 1, of: 2, flagged: 1, missing: [12], meets: null }],
      overall: { answered: 5, of: 25, flagged: 1, meets: null },
      instruments: [{ instrument: 'ULS-3', score: 4, answered: 3, of: 3, positive: false }],
      loneliness: { status: 'incomplete', summary: 'Some questions still need answers.' },
      shareMood: false,
    },
    events: [{ at, actorUid: 'demo-staff', type: 'status_changed', from: 'open', to: 'in_progress', reason: 'AAC staff are following up.' }],
    statusOptions: [
      { value: 'open', label: 'Not started' },
      { value: 'in_progress', label: 'In progress' },
      { value: 'closed', label: 'Done' },
    ],
    urgencyOptions: levels.map(([value, label, meaning]) => ({ value, label, meaning })),
  },
  family: {
    resident: { id: 'res-1', name: 'Mdm Lim Siew Lan' },
    timeZone: 'Asia/Singapore',
    nextCallAt: '2026-10-10T00:30:00.000Z',
    glance: {
      latest: { startedAt: at, headline: 'Enjoyed hearing from her daughter; still has little appetite.', domains },
      days,
      trends: [
        { ...foodTag, last: 2, previous: 0, lastCalls: 7, previousCalls: 7, direction: 'more' },
        { ...socialTag, last: 5, previous: 4, lastCalls: 7, previousCalls: 7, direction: 'same' },
      ],
    },
    calls: [{ startedAt: at, connected: true, durationSec: 240, summary, tags: [foodTag, socialTag] }],
    alerts: [{ sentAt: at, channels: ['email'], caseStatus: 'in_progress', caseStatusLabel: 'Care team following up' }],
    staff: { name: 'Wei Ling Tan', phone: '+6561230000', email: 'staff@example.invalid' },
  },
  residents: [
    {
      id: 'res-1',
      name: 'Mdm Lim Siew Lan',
      preferredName: 'Auntie Siew Lan',
      phone: '+6590000001',
      callTime: '08:30',
      timeZone: 'Asia/Singapore',
      active: true,
    },
  ],
};
