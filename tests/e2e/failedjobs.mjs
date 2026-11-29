// Failed jobs page (js/views/failed.js, server/meowsic/failures.py) against a test server (BASE) with temp data —
// never the real library. Makes three failures (a version job with no score, an AI score with a bad version, an
// empty audio upload), then on Mac, iPad Pro 13 and iPhone Air: the entry in Developer (left bar / More), rows
// newest first (time · source · name), open → stage + error + ids + folded traceback, Retry only where it can
// run, Retry → a new job and the row says how it went; no sideways scroll on the iPhone. SHOTS = screenshots.
import './live-guard.mjs'; // refuses the live app / library
import puppeteer from 'puppeteer-core';
import fs from 'fs';
import os from 'os';
import path from 'path';
const BASE = process.env.BASE || 'http://localhost:5390/';
const SHOTS = process.env.SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), 'failedjobs-'));
fs.mkdirSync(SHOTS, { recursive: true });
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const check = (n, c, x = '') => { c ? pass++ : fail++; console.log(c ? '  ok  ' : '  FAIL', n, c ? '' : x); };
const api = (p) => fetch(BASE + 'api' + p).then((r) => r.json());
const post = (p, body) => fetch(BASE + 'api' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const errs = [];
const MAC = { width: 1280, height: 900 };
const IPAD = { width: 1032, height: 1376, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
const PHONE = { width: 420, height: 912, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };

// ---- three failures, from three sources ----
const before = (await api('/failures')).total;
const j = await (await post('/jobs', { gen: true, title: 'FJ version', outputs: ['clear'] })).json();
for (let i = 0; i < 50 && (await api('/jobs/' + j.id)).status !== 'failed'; i++) await sleep(100);
check('AI score with a bad version refused', (await post('/items', { kind: 'score', ai: 1, title: 'FJ ai score', version: 'nope', musicxmlText: '<score-partwise/>' })).status === 400);
const fd = new FormData(); fd.append('file', new Blob([]), 'fj-empty.mp3');
check('empty audio upload refused', (await fetch(BASE + 'api/jobs/upload', { method: 'POST', body: fd })).status === 400);
const all = await api('/failures');
check('three failures recorded', all.total === before + 3, JSON.stringify(all.rows.map((r) => r.source)));
const ver = all.rows.find((r) => r.jobId === j.id);
check('job failure: source, stage, error, traceback, retry', ver && ver.source === 'version' && ver.stage && /fromItemId/.test(ver.error) && /Traceback/.test(ver.trace) && ver.canRetry, JSON.stringify(ver));

for (const [name, vp, short] of [['Mac', MAC, 'mac'], ['iPad Pro 13', IPAD, 'ipad'], ['iPhone Air', PHONE, 'iphone']]) {
  console.log(name);
  const page = await b.newPage(); await page.setViewport(vp);
  page.on('pageerror', (e) => errs.push(`${short}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/40\d|Failed to load resource/.test(m.text()) && errs.push(`${short}: ${m.text()}`));
  await page.goto(BASE + '#/library', { waitUntil: 'networkidle0' }); await sleep(400);
  if (vp === PHONE) {
    await page.click('#tab-more'); await sleep(200);
    const items = await page.$$eval('.menu button, .menu [role="menuitem"], .menu a', (es) => es.map((e) => e.textContent.trim()));
    check('iPhone More menu has Failed jobs after Feedback', items.indexOf('Failed jobs') === items.indexOf('Feedback') + 1, JSON.stringify(items));
    await page.evaluate(() => document.querySelector('.menu')?.remove());
    await page.goto(BASE + '#/failed', { waitUntil: 'networkidle0' });
  } else {
    const navs = await page.$$eval('#side nav a', (as) => as.map((a) => a.textContent.trim()));
    check('left bar: Failed jobs right after Feedback', navs.indexOf('Failed jobs') === navs.indexOf('Feedback') + 1, JSON.stringify(navs));
    await page.click('#side a[href="#/failed"]');
  }
  await sleep(600);
  check('page title', (await page.$eval('h1', (e) => e.textContent)) === 'Failed jobs');
  const rows = await page.$$eval('#fj-list details.fj-item', (ds) => ds.map((d) => ({ id: d.dataset.id, open: d.open, st: d.querySelector('.fb-st')?.textContent, first: d.querySelector('.fb-first')?.textContent })));
  check('rows newest first, closed, source + name', rows.length >= 3 && rows[0].st === 'Audio file' && rows[1].st === 'AI score' && rows[1].first === 'FJ ai score' && rows[2].first === 'FJ version' && rows.every((r) => !r.open), JSON.stringify(rows.slice(0, 3)));
  check('no icons in the rows', !(await page.$('#fj-list svg')));
  await page.click(`details[data-id="${ver.id}"] > summary`); await sleep(200);
  const body = await page.$eval(`details[data-id="${ver.id}"] .fb-body`, (e) => ({ text: e.textContent, trace: !!e.querySelector('details.fj-trace:not([open]) pre'), retry: !!e.querySelector('[data-a="retry"]') }));
  check('open: stage + error + job id + folded traceback + Retry', body.text.includes(ver.stage) && body.text.includes(ver.jobId) && /fromItemId/.test(body.text) && body.trace && body.retry, JSON.stringify(body));
  const up = rows[0].id;
  await page.click(`details[data-id="${up}"] > summary`); await sleep(200);
  check('empty upload: no Retry (no file to run again)', !(await page.$(`details[data-id="${up}"] [data-a="retry"]`)));
  if (vp === PHONE) check('iPhone: no sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: `${SHOTS}/failed-${short}.png` });
  if (vp === MAC) {
    await page.click(`details[data-id="${ver.id}"] [data-a="retry"]`);
    let line = '';
    for (let i = 0; i < 40 && !/failed again/.test(line); i++) { await sleep(250); line = await page.$eval(`details[data-id="${ver.id}"] .fb-body`, (e) => e.textContent).catch(() => ''); }
    check('Retry: a new job ran, the row says it failed again', /Retried — failed again/.test(line), line.slice(0, 200));
    const again = (await api('/failures')).rows.find((r) => r.id === ver.id);
    check('the retry job is linked', again.retryJob && again.retryJob !== ver.jobId && again.retryStatus === 'failed');
  }
  await page.close();
}
check('no page errors', !errs.length, errs.join('\n'));
await b.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
