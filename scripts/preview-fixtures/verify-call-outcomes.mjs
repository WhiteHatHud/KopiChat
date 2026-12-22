// Phase 3C browser checks, run by hand against the local preview started with
// scripts/preview-fixtures/call-outcomes.mjs. Not part of npm run check; needs a Playwright install that is NOT a repo dependency:
//   PLAYWRIGHT_CORE_DIR=<dir containing node_modules/playwright-core>/ EVIDENCE_DIR=<out dir> node scripts/preview-fixtures/verify-call-outcomes.mjs
// Prints JSON; writes PNGs to EVIDENCE_DIR. Fake clock (page.clock) drives the polling checks; failures are injected with page.route.
import { createRequire } from 'node:module';
const r = createRequire(process.env.PLAYWRIGHT_CORE_DIR);
const { chromium } = r('playwright-core');
const BASE = 'http://127.0.0.1:5190';
const EV = process.env.EVIDENCE_DIR;
const out = {};
const b = await chromium.launch({ headless: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 1/2 case pages ----------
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
  }
  await p.close();
}

// ---------- 3/4 Call Now texts ----------
const tileTexts = {};
{
  const p = await b.newPage({ viewport: { width: 1100, height: 1000 } });
  await p.goto(BASE + '/staff/residents');
  await p.waitForSelector('.call-now [role=status]');
  await sleep(2500);
  const tiles = p.locator('article.residents-card');
  const n = await tiles.count();
  for (let i = 0; i < n; i++) {
    const t = tiles.nth(i);
    const name = (await t.locator('h2, h3').first().innerText()).trim();
    const st = await t.locator('.call-now [role=status]').allInnerTexts();
    if (st.length) tileTexts[name] = st[0];
  }
  out.tiles = tileTexts;
  for (const [name, file] of [['Auntie Delta','dropped'],['Auntie Hotel','answered-nopress'],['Uncle India','pressed'],['Uncle Golf','none-answered'],['Uncle Mike','wip-ringing'],['Auntie November','wip-unanswered'],['Uncle Oscar','wip-nobody']]) {
    const t = tiles.filter({ hasText: name }).first();
    await t.scrollIntoViewIfNeeded();
    await t.screenshot({ path: EV + '/callnow-' + file + '.png' });
  }
  await p.close();
}

// ---------- 5 family privacy ----------
{
  const p = await b.newPage({ viewport: { width: 1100, height: 1000 } });
  const bodies = [];
  p.on('response', async (res) => { if (res.url().includes('/api/')) { try { bodies.push({ url: res.url().replace(BASE, ''), body: await res.text() }); } catch {} } });
  const fam = {};
  for (const id of ['p3c-now-pressed', 'p3c-now-nobody', 'p3c-now-wip-ringing', 'p3c-reach-a']) {
    bodies.length = 0;
    await p.goto(BASE + '/family/residents/' + id);
    await sleep(2500);
    const text = await p.locator('main').innerText();
    const bad = ['emergencyLegs','emergencyNobodyRung','nobodyRung','"reach"','acknowledged','"placed"','"settled"','providerCallId','CAfixture','"to"','+65','659000','9000'];
    const rendered = bad.filter((s) => text.includes(s.replaceAll('"','')) && !['to'].includes(s.replaceAll('"','')));
    const net = bodies.filter((x) => x.url.startsWith('/api/family')).map((x) => ({ url: x.url, hits: bad.filter((s) => x.body.includes(s)) , phoneLike: /\+?65\s?9\d{3}\s?\d{4}|\b9000\d{4}\b/.test(x.body), bytes: x.body.length }));
    const callsKey = JSON.parse(bodies.find((x) => x.url.includes('/dashboard'))?.body ?? '{}');
    fam[id] = { renderedHits: rendered, net, calls: (callsKey.calls ?? []).length, callKeys: [...new Set((callsKey.calls ?? []).flatMap((c) => Object.keys(c)))], topKeys: Object.keys(callsKey) };
    if (id === 'p3c-now-pressed') await p.screenshot({ path: EV + '/family-dashboard-emergency.png' });
  }
  out.family = fam;
  await p.close();
}

// ---------- 6 polling with a fake clock ----------
async function pollRun(key, residentKey, { mode, seconds = 200, flipAt = null, failFrom = null, failUntil = null }) {
  const ctx = await b.newContext({ viewport: { width: 1100, height: 900 } });
  const p = await ctx.newPage();
  await p.clock.install();
  let fakeT = 0;
  const reqs = [];
  const re = new RegExp('/api/residents/p3c-now-' + residentKey + '/calls/[^/]+$');
  await p.route(re, async (route) => {
    reqs.push(fakeT);
    const failing = failFrom !== null && fakeT >= failFrom && (failUntil === null || fakeT < failUntil);
    if (failing) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"injected"}' });
    const res = await route.fetch();
    if (flipAt !== null && fakeT >= flipAt) {
      const j = await res.json();
      j.emergencyLegs = j.emergencyLegs.map((l) => ({ ...l, outcome: 'no_answer', settled: true }));
      return route.fulfill({ response: res, json: j });
    }
    return route.fulfill({ response: res });
  });
  await p.goto(BASE + '/staff/residents');
  await p.clock.runFor(10);
  await sleep(1500);
  fakeT = 0; reqs.length = 0;
  // the first poll fired at load; record it as t=0
  for (let s = 0; s < seconds; s++) {
    await p.clock.runFor(1000);
    fakeT += 1;
    await sleep(60);
  }
  const tile = p.locator('article.residents-card').filter({ hasText: 'Sample' });
  const text = await p.locator('article.residents-card', { hasText: { delta:'Delta', 'unsettled-done':'Lima', 'wip-ringing':'Mike', 'none-answered':'Golf' }[residentKey] }).locator('.call-now [role=status]').allInnerTexts();
  await ctx.close();
  return { reqs, text };
}
const poll = {};
poll.settled = await pollRun('settled', 'none-answered', { seconds: 60 });
poll.unsettledFollow = await pollRun('unsettled', 'unsettled-done', { seconds: 200 });
poll.flip = await pollRun('flip', 'unsettled-done', { seconds: 90, flipAt: 40 });
poll.ended_errors = await pollRun('ended_errors', 'unsettled-done', { seconds: 200, failFrom: 10 });
poll.backoff = await pollRun('backoff', 'wip-ringing', { seconds: 200, failFrom: 1, failUntil: 100 });
out.poll = poll;
await b.close();
console.log(JSON.stringify(out, null, 1));
