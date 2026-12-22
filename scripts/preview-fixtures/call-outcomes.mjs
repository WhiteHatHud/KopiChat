// Phase 3C synthetic fixture: call outcomes and emergency alert legs. Local preview only.
// Use:  PREVIEW_FIXTURE=scripts/preview-fixtures/call-outcomes.mjs npm run preview:local
// Every name, address and number is fictional. Numbers (+65 9000 01xx, 09xx) are synthetic placeholders, not claimed to be reserved;
// nothing here can reach a provider because the preview has no outbound workers.
import { PDPA_PRIVACY_NOTICE } from '@kopichat/core';

const DAY = 86_400_000;
const MIN = 60_000;
const ORG = 'demo-aac-toapayoh';
const FAMILY_EMAIL = 'family@example.invalid'; // the preview's family sign-in

const sgDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore' }).format(d);

export function extend(data, now) {
  const at = now.toISOString();
  const owner = data.memberships.find((m) => m.orgId === ORG && m.role === 'owner') ?? data.memberships.find((m) => m.orgId === ORG);
  const ago = (ms) => new Date(now.getTime() - ms).toISOString();
  let phoneSeq = 100;
  const resident = (id, name, preferredName) => {
    const r = {
      id,
      orgId: ORG,
      name,
      preferredName,
      portrait: 'grandmother-1',
      phone: `+659000${String(++phoneSeq).padStart(4, '0')}`,
      channel: 'pstn',
      callTime: '09:00',
      timeZone: 'Asia/Singapore',
      active: true,
      vulnerability: { livesAlone: true, hasCloseSupporter: true, needsCare: false, chronicConditions: [] },
      householdNotes: 'Synthetic record for the Phase 3C call-outcome verification.',
      owner: { uid: owner.uid, name: owner.name, email: owner.email, since: ago(60 * DAY) },
      staff: { uid: owner.uid, name: owner.name, phone: '', email: owner.email },
      familyLookup: [FAMILY_EMAIL],
      familyAccess: [],
      callConsent: { accepted: true, noticeVersion: PDPA_PRIVACY_NOTICE.version, recordedAt: ago(60 * DAY), recordedBy: 'phase3c-fixture' },
      consent: { shareMood: true, recordedAt: ago(60 * DAY), recordedBy: 'phase3c-fixture' },
      serviceStartedAt: ago(60 * DAY),
      createdAt: ago(60 * DAY),
      updatedAt: at,
    };
    data.residents.push(r);
    return r;
  };
  const call = (r, id, startedAgo, over = {}) => ({
    id,
    residentId: r.id,
    source: 'live',
    status: 'completed',
    channel: 'pstn',
    startedAt: ago(startedAgo),
    createdAt: ago(startedAgo),
    analysisPending: false,
    ...over,
  });
  const ended = (c, durationSec, endedBy) => ({
    ...c,
    endedAt: new Date(Date.parse(c.startedAt) + durationSec * 1000).toISOString(),
    durationSec,
    conversation: { endedBy, at: c.startedAt },
  });

  // ---- Case page: reach summary and "Talked in" -------------------------------------------------
  const caseFor = (r, id) =>
    data.cases.push({
      id,
      orgId: ORG,
      residentId: r.id,
      rule: 'I3',
      autoUrgency: 'watch',
      status: 'open',
      firstDetectedAt: ago(DAY),
      updatedAt: ago(DAY),
      notifications: [],
      detections: [
        { residentId: r.id, rule: 'I3', urgency: 'watch', confidence: 0.8, detectedAt: ago(DAY), summary: 'Synthetic case so the calls card renders.', evidence: [] },
      ],
    });

  // A: pending today, then our-fault drops/failures, a miss, one reached day.
  const a = resident('p3c-reach-a', 'Mdm Sample Alpha', 'Auntie Alpha');
  caseFor(a, 'p3c-case-a');
  data.calls.push(
    call(a, 'a-d0-pending', 5 * MIN, { status: 'in_progress' }),
    ended(call(a, 'a-d1-dropped', DAY, { status: 'completed' }), 8, 'stream_dropped'),
    call(a, 'a-d2-noanswer', 2 * DAY, { status: 'no_answer' }),
    call(a, 'a-d2-staff-noanswer', 2 * DAY + 3 * 3_600_000, { status: 'no_answer', trigger: 'staff', requestedBy: owner.uid }),
    ended(call(a, 'a-d3-reached', 3 * DAY, { status: 'completed' }), 120, 'agent'),
    ended(call(a, 'a-d4-gateway', 4 * DAY, { status: 'completed' }), 3, 'gateway_error'),
    call(a, 'a-d5-failed', 5 * DAY, { status: 'failed', failure: { code: 'gateway_unavailable', message: 'Gateway unavailable', retryable: false } }),
  );
  // B: three plain misses, then two reached days. Not our fault.
  const b = resident('p3c-reach-b', 'Mr Sample Bravo', 'Uncle Bravo');
  caseFor(b, 'p3c-case-b');
  data.calls.push(
    call(b, 'b-d1-noanswer', DAY, { status: 'no_answer' }),
    call(b, 'b-d2-noanswer', 2 * DAY, { status: 'no_answer' }),
    call(b, 'b-d3-failed', 3 * DAY, { status: 'failed', failure: { code: 'carrier_error', message: 'Carrier error', retryable: false } }),
    ended(call(b, 'b-d4-reached', 4 * DAY, { status: 'completed' }), 150, 'resident'),
    ended(call(b, 'b-d5-reached', 5 * DAY, { status: 'completed' }), 150, 'agent'),
  );
  // C: reached today.
  const c = resident('p3c-reach-c', 'Mdm Sample Charlie', 'Auntie Charlie');
  caseFor(c, 'p3c-case-c');
  data.calls.push(
    ended(call(c, 'c-d0-reached', 30 * MIN, { status: 'completed' }), 140, 'agent'),
    ended(call(c, 'c-d1-reached', DAY, { status: 'completed' }), 140, 'agent'),
    ended(call(c, 'c-d2-reached', 2 * DAY, { status: 'completed' }), 140, 'resident'),
  );

  // ---- Call Now: one resident per state, each holding a live staff call slot so the button follows it ---
  const today = sgDate(now);
  const leg = (recipient, n, over = {}) => ({ recipient, to: `+659000${String(900 + n).padStart(4, '0')}`, ...over });
  const legAt = (ms) => ago(ms);
  const manual = (key, name, preferred, status, endedBy, emergency, startedAgo = 6 * MIN) => {
    const r = resident(`p3c-now-${key}`, name, preferred);
    const id = `${today}-now-1`;
    let rec = call(r, id, startedAgo, { status, trigger: 'staff', requestedBy: owner.uid });
    if (status === 'completed') rec = ended(rec, 90, endedBy);
    else rec = { ...rec, conversation: { endedBy, at: rec.startedAt } };
    if (emergency) rec.emergency = { at: legAt(startedAgo), caseId: 'p3c-none', ...emergency };
    data.calls.push(rec);
    r.callSlot = { callId: id, at: rec.startedAt, until: new Date(now.getTime() + 30 * MIN).toISOString() };
    r.lastStaffCall = { callId: id, at: rec.startedAt, requestedBy: owner.uid };
    return r;
  };
  const dialled = (over) => ({ providerCallId: 'CAfixture000', acceptedAt: legAt(5 * MIN), ...over });

  manual('dropped', 'Mdm Sample Delta', 'Auntie Delta', 'completed', 'stream_dropped');
  manual('nobody', 'Mr Sample Echo', 'Uncle Echo', 'completed', 'emergency', { nobodyRung: true });
  manual('nolegs', 'Mdm Sample Foxtrot', 'Auntie Foxtrot', 'completed', 'emergency', {});
  manual('none-answered', 'Mr Sample Golf', 'Uncle Golf', 'completed', 'emergency', {
    legs: [leg('staff', 1, dialled({ outcome: 'no_answer', outcomeAt: legAt(4 * MIN), endedAt: legAt(4 * MIN) })), leg('family', 2, dialled({ outcome: 'busy', outcomeAt: legAt(4 * MIN), endedAt: legAt(4 * MIN) }))],
  });
  manual('answered-nopress', 'Mdm Sample Hotel', 'Auntie Hotel', 'completed', 'emergency', {
    legs: [
      leg('staff', 3, dialled({ outcome: 'completed', answeredAt: legAt(4 * MIN), outcomeAt: legAt(3 * MIN), endedAt: legAt(3 * MIN) })),
      leg('family', 4, dialled({ outcome: 'no_answer', outcomeAt: legAt(4 * MIN), endedAt: legAt(4 * MIN) })),
    ],
  });
  manual('pressed', 'Mr Sample India', 'Uncle India', 'completed', 'emergency', {
    legs: [
      leg('staff', 5, dialled({ outcome: 'completed', answeredAt: legAt(4 * MIN), acknowledgedAt: legAt(4 * MIN), outcomeAt: legAt(2 * MIN), endedAt: legAt(2 * MIN) })),
      leg('family', 6, dialled({ outcome: 'no_answer', outcomeAt: legAt(4 * MIN), endedAt: legAt(4 * MIN) })),
    ],
  });
  manual('staff-only', 'Mdm Sample Juliet', 'Auntie Juliet', 'completed', 'emergency', {
    legs: [leg('staff', 7, dialled({ outcome: 'completed', answeredAt: legAt(4 * MIN), outcomeAt: legAt(3 * MIN), endedAt: legAt(3 * MIN) }))],
  });
  manual('family-only', 'Mr Sample Kilo', 'Uncle Kilo', 'completed', 'emergency', {
    legs: [leg('family', 8, dialled({ outcome: 'no_answer', outcomeAt: legAt(4 * MIN), endedAt: legAt(4 * MIN) }))],
  });
  manual('unsettled-done', 'Mdm Sample Lima', 'Auntie Lima', 'completed', 'emergency', {
    legs: [leg('staff', 9, dialled({ outcome: 'ringing', ringingAt: legAt(MIN) }))],
  }, 20 * MIN);
  // In progress (the senior is on hold for the live bridge).
  manual('wip-ringing', 'Mr Sample Mike', 'Uncle Mike', 'in_progress', 'emergency', {
    legs: [leg('staff', 10, dialled({ outcome: 'ringing', ringingAt: legAt(MIN) })), leg('family', 11, dialled({ outcome: 'accepted' }))],
  });
  manual('wip-unanswered', 'Mdm Sample November', 'Auntie November', 'in_progress', 'emergency', {
    legs: [leg('staff', 12, dialled({ outcome: 'no_answer', endedAt: legAt(MIN) })), leg('family', 13, dialled({ outcome: 'busy', endedAt: legAt(MIN) }))],
  });
  manual('wip-nobody', 'Mr Sample Oscar', 'Uncle Oscar', 'in_progress', 'emergency', { nobodyRung: true });
  manual('wip-answered', 'Mdm Sample Papa', 'Auntie Papa', 'in_progress', 'emergency', {
    legs: [leg('staff', 14, dialled({ outcome: 'completed', answeredAt: legAt(2 * MIN), endedAt: legAt(MIN) })), leg('family', 15, dialled({ outcome: 'no_answer', endedAt: legAt(MIN) }))],
  });
  manual('wip-pressed', 'Mr Sample Quebec', 'Uncle Quebec', 'in_progress', 'emergency', {
    legs: [leg('staff', 16, dialled({ outcome: 'answered', answeredAt: legAt(MIN), acknowledgedAt: legAt(30_000) }))],
  });
}
