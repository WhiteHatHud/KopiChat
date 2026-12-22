// Phase 3C browser checks, run by hand against the local preview started with
// scripts/preview-fixtures/call-outcomes.mjs. Not part of npm run check; needs a Playwright install that is NOT a repo dependency:
//   PLAYWRIGHT_CORE_DIR=<dir containing node_modules/playwright-core>/ EVIDENCE_DIR=<out dir> node scripts/preview-fixtures/verify-call-outcomes.mjs
// Prints the captured values and an ASSERTIONS list; exits 1 if any assertion fails. Writes PNGs to EVIDENCE_DIR.
// The browser is pointed at 127.0.0.1 only; this script does not enforce loopback-only traffic.
// Fake clock (page.clock) drives the polling checks; failures are injected with page.route.
import { createRequire } from 'node:module';
const r = createRequire(process.env.PLAYWRIGHT_CORE_DIR);
const { chromium } = r('playwright-core');
const BASE = 'http://127.0.0.1:5190';
const EV = process.env.EVIDENCE_DIR;
const out = {};
const assertions = [];
const check = (name, pass, detail = '') => assertions.push({ name, pass: Boolean(pass), ...(detail !== '' ? { detail } : {}) });
const b = await chromium.launch({ headless: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const staffHeaders = { authorization: 'Bearer demo-toapayoh-1', 'x-kopichat-org': 'demo-aac-toapayoh' };

// ---------- family payload checker (allowlist at every level) ----------
// Shape of the family dashboard JSON: `presentNokDashboard` (services/api/src/views.ts:783-826) plus `receivesAlerts`
// added in services/api/src/app.ts:857. Nested shapes: familyToday (views.ts:757-777), familyGlance (716-748, with
// describeTag at 601-604 and the TagTrend counts from packages/core/src/wellnessTags.ts:149-156), calls (794-807),
// alerts (809-819), staff (821). A key that is not listed here fails, whatever its name or depth.
const L = 'leaf'; // a JSON scalar: string, number, boolean or null; an object or array there fails
const obj = (keys, optional = []) => ({ keys, optional });
const arr = (each) => ({ each });
const DOMAINS = obj(Object.fromEntries(['body', 'food', 'sleep', 'mood', 'social', 'activity'].map((d) => [d, L]))); // LIFE_DOMAINS, wellnessTags.ts:5
const TAG = obj({ id: L, label: L, domain: L, polarity: L }); // describeTag, views.ts:603
const FAMILY_SCHEMA = obj({
  resident: obj({ id: L, name: L, portrait: L }), // 785
  timeZone: L, // 786
  today: obj({ status: L, at: L }), // familyToday return, 757
  nextCallAt: L, // 788
  glance: obj({ // 716-748
    shareMood: L,
    latest: obj({ startedAt: L, headline: L, domains: DOMAINS }), // 736-742 (null when no connected call)
    days: arr(obj({ date: L, tagged: L, domains: DOMAINS })), // 720-728
    trends: arr(obj({ id: L, label: L, domain: L, polarity: L, last: L, previous: L, lastCalls: L, previousCalls: L, direction: L })), // 732, wellnessTags.ts:149-156
  }),
  calls: arr(obj({ startedAt: L, connected: L, noReply: L, notesPending: L, durationSec: L, summary: L, headline: L, domains: DOMAINS, tags: arr(TAG) }, ['noReply'])), // 794-807
  alerts: arr(obj({ sentAt: L, channels: arr(L), deliveries: arr(obj({ channel: L, status: L, errorCode: L })), caseStatus: L, caseStatusLabel: L })), // 809-819
  staff: obj({ name: L, phone: L, email: L }), // 821
  receivesAlerts: L, // app.ts:857
});
// Phone rule. Candidate = a run of 8-15 digits, optionally led by +, that may contain spaces, hyphens, dots and parentheses
// between digits (so "+65 9000 0101", "9000-0101", "(65) 9000.0101" are found inside longer strings). Normalise by
// stripping those separators. A value that is wholly an ISO date or timestamp is skipped, so dates never count as phones.
// Any other candidate with 8+ digits is phone-like. JSON numbers are checked as their decimal string.
const ISO_WHOLE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const CANDIDATE = /\+?\(?\d[\d\s().-]{6,}\d/g;
function phoneCandidates(s) {
  if (ISO_WHOLE.test(s)) return [];
  const found = [];
  for (const m of s.matchAll(CANDIDATE)) {
    const normalized = m[0].replace(/[\s().-]/g, '');
    const digits = normalized.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) found.push({ raw: m[0], normalized });
  }
  return found;
}
function auditFamilyPayload(j) {
  const unknownKeys = [], badTypes = [], phones = [];
  const scan = (v, path) => {
    const strs = typeof v === 'string' ? [v] : typeof v === 'number' && Number.isInteger(v) ? [String(v)] : [];
    for (const s of strs) for (const c of phoneCandidates(s)) phones.push({ path, ...c });
  };
  const walk = (v, schema, path) => {
    if (schema === L) {
      if (v !== null && typeof v === 'object') badTypes.push(`${path} (object/array where a scalar is allowed)`);
      else scan(v, path);
    } else if ('each' in schema) {
      if (!Array.isArray(v)) badTypes.push(`${path} (expected array)`);
      else v.forEach((x, i) => walk(x, schema.each, `${path}[${i}]`));
    } else if (v === null) { /* nullable object (latest, domains) */ }
    else if (typeof v !== 'object' || Array.isArray(v)) badTypes.push(`${path} (expected object or null)`);
    else for (const [k, x] of Object.entries(v)) {
      if (!(k in schema.keys)) { unknownKeys.push(`${path}.${k}`); walkUnknown(x, `${path}.${k}`); } else walk(x, schema.keys[k], `${path}.${k}`);
    }
  };
  // Values under an unexpected key still count for the phone scan.
  const walkUnknown = (v, path) => { if (Array.isArray(v)) v.forEach((x, i) => walkUnknown(x, `${path}[${i}]`)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walkUnknown(x, `${path}.${k}`); else scan(v, path); };
  walk(j, FAMILY_SCHEMA, '$');
  const missingTop = Object.entries(FAMILY_SCHEMA.keys).filter(([k]) => !(j && typeof j === 'object' && k in j)).map(([k]) => k);
  return { unknownKeys, badTypes, missingTop, phones };
}
// Negative self-test on an in-memory sample (no server): the checker must pass a clean payload and reject injections.
{
  const clean = { resident: { id: 'x', name: 'Sample', portrait: null }, timeZone: 'Asia/Singapore', today: { status: 'talked', at: '2026-12-22T01:02:03.000Z' }, nextCallAt: '2026-12-23T01:00:00.000Z',
    glance: { shareMood: true, latest: null, days: [{ date: '2026-12-22', tagged: false, domains: null }], trends: [] },
    calls: [{ startedAt: '2026-12-22T01:02:03.000Z', connected: true, notesPending: false, durationSec: 120, summary: null, headline: null, domains: null, tags: [] }],
    alerts: [], staff: { name: 'Care team', phone: '+6561230000', email: null }, receivesAlerts: false };
  const a0 = auditFamilyPayload(clean);
  check('self-test: clean sample (ISO timestamps, dates, staff.phone only) passes the checker', a0.unknownKeys.length + a0.badTypes.length + a0.missingTop.length === 0 && a0.phones.length === 1 && a0.phones[0].path === '$.staff.phone', JSON.stringify(a0));
  const dirty = structuredClone(clean);
  dirty.calls[0].transcript = [{ speaker: 'senior', text: 'synthetic' }];
  dirty.glance.latest = { startedAt: 'x', headline: null, domains: null, extra: { nested: 1 } };
  dirty.calls[0].headline = 'Please ring +65 9000 0101 today';
  dirty.alerts.push({ sentAt: 'x', channels: [], deliveries: [{ channel: 'sms', status: null, errorCode: null, to: '90000101' }], caseStatus: 'open', caseStatusLabel: 'Open' });
  const a1 = auditFamilyPayload(dirty);
  check('self-test: injected nested `transcript` key is rejected', a1.unknownKeys.includes('$.calls[0].transcript'), a1.unknownKeys.join(','));
  check('self-test: injected nested `extra` key and `to` key are rejected', a1.unknownKeys.includes('$.glance.latest.extra') && a1.unknownKeys.includes('$.alerts[0].deliveries[0].to'), a1.unknownKeys.join(','));
  check('self-test: formatted "+65 9000 0101" inside a string is flagged as a phone outside $.staff.phone', a1.phones.some((x) => x.path === '$.calls[0].headline' && x.normalized === '+6590000101'), JSON.stringify(a1.phones));
  check('self-test: bare 8-digit local number under an unexpected key is flagged', a1.phones.some((x) => x.path === '$.alerts[0].deliveries[0].to' && x.normalized === '90000101'), JSON.stringify(a1.phones));
  check('self-test: object where a scalar is allowed is rejected', auditFamilyPayload({ ...clean, timeZone: { x: 1 } }).badTypes.length === 1);
}

// ---------- 1/2 case pages ----------
const caseCalls = {};
{
  const p = await b.newPage({ viewport: { width: 1100, height: 1000 } });
  for (const k of ['a', 'b', 'c']) {
    await p.goto(BASE + '/staff/cases/p3c-case-' + k);
    await p.waitForSelector('summary');
    for (const t of ['Call history and transcripts', 'Indicators and trends']) await p.locator('summary', { hasText: t }).click();
    await sleep(600);
    const rows = await p.locator('.case-call > summary').evaluateAll((els) => els.map((e) => e.innerText.replace(/\n+/g, ' | ')));
    const talked = await p.locator('.case-calls .case-card-head .meta').innerText();
    const calls = (await p.locator('main').innerText()).match(/Calls: [^\n]*/g);
    out['case-' + k] = { talked, calls, rows };
    if (k !== 'c') await p.locator('.case-calls').screenshot({ path: EV + '/case-' + k + '-calls.png' });
    const detail = await (await p.request.get(BASE + '/api/cases/p3c-case-' + k, { headers: staffHeaders })).json();
    caseCalls[k] = Object.fromEntries(detail.calls.map((c) => [c.id, { startedAt: c.startedAt, reach: c.reach }]));
  }
  const A = out['case-a'], B = out['case-b'], C = out['case-c'];
  check('case A: Talked in 1 of 7', A.talked === 'Talked in 1 of 7', A.talked);
  check('case A: Calls indicator', A.calls?.[0] === 'Calls: Call failed (our side)', A.calls?.[0]);
  check('case A: dropped and gateway_error rows say Could not connect', A.rows[1].includes('Could not connect') && A.rows[5].includes('Could not connect'), `${A.rows[1]} // ${A.rows[5]}`);
  check('case A: reached row says Talked, pending row In progress', A.rows[4].includes('Talked') && A.rows[0].includes('In progress'));
  check('case B: Talked in 2 of 5, No call for 3 days', B.talked === 'Talked in 2 of 5' && B.calls?.[0] === 'Calls: No call for 3 days', `${B.talked}; ${B.calls?.[0]}`);
  check('case C: Talked in 3 of 3, Reached today', C.talked === 'Talked in 3 of 3' && C.calls?.[0] === 'Calls: Reached today', `${C.talked}; ${C.calls?.[0]}`);
  await p.close();
}

// ---------- 3/4 Call Now texts ----------
const tileNames = { dropped: 'Delta', nobody: 'Echo', nolegs: 'Foxtrot', 'none-answered': 'Golf', 'answered-nopress': 'Hotel', pressed: 'India', 'staff-only': 'Juliet', 'family-only': 'Kilo', 'unsettled-done': 'Lima', 'wip-ringing': 'Mike', 'wip-unanswered': 'November', 'wip-nobody': 'Oscar', 'wip-answered': 'Papa', 'wip-pressed': 'Quebec' };
{
  const p = await b.newPage({ viewport: { width: 1100, height: 1000 } });
  await p.goto(BASE + '/staff/residents');
  await p.waitForSelector('.call-now [role=status]');
  await sleep(2500);
  const tiles = p.locator('article.residents-card');
  const texts = {};
  for (const [k, n] of Object.entries(tileNames)) texts[k] = (await tiles.filter({ hasText: 'Sample ' + n }).first().locator('.call-now [role=status]').allInnerTexts())[0];
  out.tiles = texts;
  const N = 'KopiChat treated this call as an emergency';
  const expect = {
    dropped: 'The call dropped because of a technical problem on our side.',
    nobody: `${N}. Open the case for alert details.`,
    nolegs: `${N}. Open the case for alert details.`,
    'none-answered': `${N} and dialled care staff and next-of-kin. So far, 0 of 2 alert calls were answered. No press of 1 has been recorded.`,
    'answered-nopress': `${N} and dialled care staff and next-of-kin. So far, 1 of 2 alert calls was answered. No press of 1 has been recorded.`,
    pressed: `${N} and dialled care staff and next-of-kin. So far, 1 of 2 alert calls was answered. 1 press of 1 has been recorded.`,
    'staff-only': `${N} and dialled care staff. So far, 1 of 1 alert call was answered. No press of 1 has been recorded.`,
    'family-only': `${N} and dialled next-of-kin. So far, 0 of 1 alert call was answered. No press of 1 has been recorded.`,
    'unsettled-done': `${N} and dialled care staff. So far, 0 of 1 alert call was answered. No press of 1 has been recorded.`,
    'wip-ringing': 'Uncle Mike may need help now. KopiChat is alerting care contacts to join the call.',
    'wip-unanswered': 'Auntie November may need help now. KopiChat’s alert calls were not answered; open the case.',
    'wip-nobody': 'Uncle Oscar may need help now. KopiChat could not reach any care contact automatically; open the case.',
    'wip-answered': 'Auntie Papa may need help now. So far, 1 of 2 alert calls was answered. No press of 1 has been recorded.',
    'wip-pressed': 'Uncle Quebec may need help now. KopiChat is alerting care contacts to join the call.',
  };
  for (const [k, want] of Object.entries(expect)) check('Call Now ' + k, texts[k] === want, texts[k]);
  for (const [name, file] of [['Delta', 'dropped'], ['Hotel', 'answered-nopress'], ['India', 'pressed'], ['Golf', 'none-answered'], ['Mike', 'wip-ringing'], ['November', 'wip-unanswered'], ['Oscar', 'wip-nobody']]) {
    const t = tiles.filter({ hasText: 'Sample ' + name }).first();
    await t.scrollIntoViewIfNeeded();
    await t.screenshot({ path: EV + '/callnow-' + file + '.png' });
  }
  await p.close();
}

// ---------- 5 family privacy: parse each dashboard response and walk it ----------
{
  const p = await b.newPage({ viewport: { width: 1100, height: 1000 } });
  const bodies = [];
  p.on('response', async (res) => { if (res.url().includes('/api/family/')) { try { bodies.push({ url: res.url().replace(BASE, ''), body: await res.text() }); } catch {} } });
  const ids = ['p3c-reach-a', 'p3c-reach-b', 'p3c-reach-c', ...Object.keys(tileNames).map((k) => 'p3c-now-' + k)];
  const seenPhones = new Set();
  const summary = {};
  for (const id of ids) {
    bodies.length = 0;
    await p.goto(BASE + '/family/residents/' + id);
    await sleep(1800);
    const dash = bodies.find((x) => x.url === `/api/family/residents/${id}/dashboard`);
    if (!dash) { check('family ' + id + ': dashboard response captured', false); continue; }
    const j = JSON.parse(dash.body);
    const { unknownKeys, badTypes, missingTop, phones } = auditFamilyPayload(j);
    check(`family ${id}: every key at every nesting level is on the allowlist`, unknownKeys.length === 0, unknownKeys.join(','));
    check(`family ${id}: every value has the allowed type (scalar leaf, object or array as specified)`, badTypes.length === 0, badTypes.join(','));
    check(`family ${id}: all 9 top-level keys present`, missingTop.length === 0, missingTop.join(','));
    check(`family ${id}: the only phone-like value is $.staff.phone`, phones.every((x) => x.path === '$.staff.phone') && phones.length <= 1, JSON.stringify(phones));
    phones.forEach((x) => seenPhones.add(x.normalized));
    const rendered = await p.locator('main').innerText();
    check(`family ${id}: rendered page has no 659000 number, alert-leg or reach wording`, !/659000|9000\s?0\d{3}|alert call|pressed 1|press of 1|nobody|dialled/i.test(rendered));
    summary[id] = { calls: j.calls.length, connected: j.calls.map((c) => c.connected) };
    if (id === 'p3c-now-pressed') await p.screenshot({ path: EV + '/family-dashboard-emergency.png' });
    if (id === 'p3c-reach-a') {
      const A = caseCalls.a;
      const connectedAt = (cid) => j.calls.find((c) => c.startedAt === A[cid].startedAt)?.connected;
      for (const [cid, want] of [['a-d1-dropped', false], ['a-d2-noanswer', false], ['a-d2-staff-noanswer', false], ['a-d3-reached', true], ['a-d4-gateway', false], ['a-d5-failed', false]]) check(`family p3c-reach-a: ${cid} connected=${want}`, connectedAt(cid) === want, String(connectedAt(cid)));
      check('family p3c-reach-a: pending call a-d0-pending is not listed', !j.calls.some((c) => c.startedAt === A['a-d0-pending'].startedAt));
    }
  }
  out.family = { summary, phonesSeenInFamilyPayloads: [...seenPhones] };
  check('family: the only phone in all payloads is the care team line +6561230000', JSON.stringify([...seenPhones]) === '["+6561230000"]', [...seenPhones].join(','));
  await p.close();
}

// ---------- 6 polling with a fake clock ----------
async function pollRun(residentKey, { seconds = 200, flipAt = null, failFrom = null, failUntil = null, flipOnRecovery = false }) {
  const ctx = await b.newContext({ viewport: { width: 1100, height: 900 } });
  const p = await ctx.newPage();
  await p.clock.install();
  let fakeT = 0;
  const reqs = [];
  const re = new RegExp('/api/residents/p3c-now-' + residentKey + '/calls/[^/]+$');
  const settle = (j) => ({ ...j, emergencyLegs: j.emergencyLegs.map((l) => ({ ...l, outcome: 'no_answer', settled: true })) });
  await p.route(re, async (route) => {
    const failing = failFrom !== null && fakeT >= failFrom && (failUntil === null || fakeT < failUntil);
    reqs.push({ t: fakeT, ok: !failing });
    if (failing) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"injected"}' });
    const res = await route.fetch();
    if ((flipAt !== null && fakeT >= flipAt) || (flipOnRecovery && failUntil !== null && fakeT >= failUntil)) return route.fulfill({ response: res, json: settle(await res.json()) });
    return route.fulfill({ response: res });
  });
  await p.goto(BASE + '/staff/residents');
  await p.clock.runFor(10);
  await sleep(1500);
  const tileText = () => p.evaluate((n) => { const a = [...document.querySelectorAll('article.residents-card')].find((x) => x.textContent.includes('Sample ' + n)); return a?.querySelector('.call-now [role=status]')?.textContent ?? null; }, tileNames[residentKey]);
  fakeT = 0;
  const first = reqs.length ? reqs.splice(0) : [];
  const transitions = [{ t: 0, text: await tileText() }];
  for (let s = 0; s < seconds; s++) {
    await p.clock.runFor(1000);
    fakeT += 1;
    await sleep(60);
    const text = await tileText();
    if (text !== transitions.at(-1).text) transitions.push({ t: fakeT, text });
  }
  await ctx.close();
  return { initialRequests: first, reqs, transitions };
}
const gaps = (rs) => rs.slice(1).map((x, i) => x.t - rs[i].t);
const poll = {};
poll.settled = await pollRun('none-answered', { seconds: 60 });
check('poll: ended call with all legs settled makes no further request in 60 s', poll.settled.reqs.length === 0, String(poll.settled.reqs.length));
poll.unsettledFollow = await pollRun('unsettled-done', { seconds: 200 });
{
  const t = poll.unsettledFollow.reqs.map((x) => x.t);
  check('poll: unsettled ended call is followed about 2 minutes then stops', t.length > 30 && t.at(-1) >= 110 && t.at(-1) <= 121, `last request at ${t.at(-1)} s, ${t.length} requests, none in the following ${200 - t.at(-1)} s`);
}
poll.flip = await pollRun('unsettled-done', { seconds: 90, flipAt: 40 });
{
  const t = poll.flip.reqs.map((x) => x.t);
  check('poll: stops after the response that shows every leg settled (flip at 40 s)', t.at(-1) >= 40 && t.at(-1) <= 44, `last request at ${t.at(-1)} s`);
}
poll.endedErrors = await pollRun('unsettled-done', { seconds: 200, failFrom: 10 });
{
  const ok = poll.endedErrors.reqs.filter((x) => !x.ok), t = poll.endedErrors.reqs.map((x) => x.t);
  check('poll: ended call, errors back off and nothing starts after the 2-minute window', ok.length >= 5 && t.at(-1) <= 121, `error gaps ${JSON.stringify(gaps(ok))}; last request at ${t.at(-1)} s`);
  check('poll: tile text unchanged through the errors (last good response kept)', poll.endedErrors.transitions.length === 1, JSON.stringify(poll.endedErrors.transitions));
}
// An active call whose requests fail after the first good response, then recover with a changed state.
poll.backoff = await pollRun('wip-ringing', { seconds: 200, failFrom: 1, failUntil: 100, flipOnRecovery: true });
{
  const rs = poll.backoff.reqs, bad = rs.filter((x) => !x.ok), good = rs.filter((x) => x.ok && x.t >= 100);
  const upToRecovery = rs.filter((x) => x.t >= 1 && (!x.ok || x === good[0]));
  const g = gaps(upToRecovery);
  check('poll: active call, error gaps follow 3, 6, 12, 24, 30, 30 s (±1 s clock step)', [3, 6, 12, 24, 30, 30].every((w, i) => Math.abs(g[i] - w) <= 1) , `error requests at ${JSON.stringify(bad.map((x) => x.t))}, first success at ${good[0]?.t}; gaps ${JSON.stringify(g)}`);
  check('poll: first success after the errors, then back to a 3 s cadence', good.length >= 4 && gaps(good).slice(0, 3).every((x) => x >= 2 && x <= 4), `recovered at ${good[0]?.t} s; then ${JSON.stringify(good.slice(0, 5).map((x) => x.t))}`);
  const tr = poll.backoff.transitions;
  const before = tr[0]?.text, after = tr.at(-1)?.text;
  check('poll: tile text before errors is the "alerting" text, unchanged during errors, changes only on the recovery response', tr.length === 2 && /alerting care contacts/.test(before) && /alert calls were not answered/.test(after) && tr[1].t >= good[0].t - 1 && tr[1].t <= good[0].t + 1, JSON.stringify(tr));
}
// A call that never loaded: no status text while requests fail, text appears at the first success.
poll.cold = await pollRun('wip-ringing', { seconds: 120, failFrom: 0, failUntil: 40 });
{
  const tr = poll.cold.transitions, ok = poll.cold.reqs.find((x) => x.ok);
  check('poll: before any good response the tile has no status text; it appears at the first success', tr[0].text === null && tr.length === 2 && /alerting care contacts/.test(tr[1].text) && Math.abs(tr[1].t - ok.t) <= 1, JSON.stringify(tr) + `; first success at ${ok?.t} s; error gaps ${JSON.stringify(gaps(poll.cold.reqs.filter((x) => !x.ok)))}`);
}
out.poll = poll;
await b.close();
console.log(JSON.stringify(out, null, 1));
console.log('\nASSERTIONS');
for (const a of assertions) console.log(`${a.pass ? 'PASS' : 'FAIL'}  ${a.name}${a.detail ? '  [' + a.detail + ']' : ''}`);
const failed = assertions.filter((a) => !a.pass).length;
console.log(`\n${assertions.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
