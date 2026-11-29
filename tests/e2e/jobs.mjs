// real job runners through the UI (server on :5190, temp data)
import './live-guard.mjs'; // refuses the live app / library
import puppeteer from 'puppeteer-core';
import fs from 'fs';
import os from 'os';
import path from 'path';
const BASE = process.env.BASE || 'http://localhost:5190/';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new' });
const page = await b.newPage(); await page.setViewport({ width: 1440, height: 900 });
const errs = []; page.on('pageerror', (e) => errs.push(e.message));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const check = (n, c, x = '') => { c ? pass++ : fail++; console.log(c ? '  ok  ' : '  FAIL', n, c ? '' : x); };
const api = (p, o) => fetch(BASE + 'api' + p, o).then((r) => r.json());
const xml = fs.readFileSync(new URL('../../server/tests/fixtures/lead-sheet.musicxml', import.meta.url), 'utf8');
const sc = await api('/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'score', title: 'Memory', version: 'original', tags: ['Original'], musicxmlText: xml }) });
await page.goto(BASE + '#/item/' + sc.id, { waitUntil: 'networkidle0' }); await sleep(4000);
// the score ⋯ has no "Make another version…" any more: the version job is started as it made it
const oldJobs = new Set((await api('/jobs')).map((j) => j.id)); const scoresBefore = (await api('/items?kind=score')).length;
await page.evaluate(async (id) => {
  const { store } = await import('./js/store.js');
  const it = store.get(id);
  store.addJob({ gen: true, fromItemId: it.id, title: it.title, artist: it.artist, tags: it.tags.filter((t) => !['Lead sheet', 'Simple Piano', 'Original'].includes(t)), tune: it.tune, key: it.key,
    source: `From the score “${it.title}”`, sourceUrl: it.sourceUrl || '', outputs: ['lead', 'clear'], output: 'Lead sheet + Simple Piano' });
}, sc.id);
let done = null; const t0 = Date.now();
for (let i = 0; i < 120 && !done; i++) { await sleep(1000); const js = await api('/jobs'); done = js.find((j) => !oldJobs.has(j.id) && j.kind === 'version' && ['done', 'failed'].includes(j.status)); }
check('version job finishes', done?.status === 'done', JSON.stringify(done?.log?.slice(-2)));
console.log('   version job took', Math.round((Date.now() - t0) / 1000), 's');
const all = await api('/items?kind=score'); const items = (done?.result || []).map((id) => all.find((x) => x.id === id));
check('lead + clear became two new score items', items.map((x) => x?.version).sort().join() === 'clear,lead', items.map((x) => x?.version).join());
await page.goto(BASE + '#/add-score', { waitUntil: 'networkidle0' }); await sleep(1500);
check('finished jobs are not listed on Add score (they live in Activities)', !(await page.$eval('#sf-jobs', (e) => e.textContent)).includes('Memory'));
await page.goto(BASE + '#/library?kind=score', { waitUntil: 'networkidle0' }); await sleep(800);
check('library shows them', (await page.$$eval('#lib-rows tr.row', (e) => e.length)) === Math.min(50, scoresBefore + 2));
const lead = items.find((x) => x.version === 'lead');
await page.goto(BASE + '#/item/' + lead.id, { waitUntil: 'networkidle0' }); await sleep(4000);
check('lead sheet draws', (await page.$$('#osmd svg')).length > 0);
// transcription of a 20 s clip via upload
await page.goto(BASE + '#/add-score', { waitUntil: 'networkidle0' }); await sleep(800);
await page.click('#sf-src [data-s="file"]');
// the clip is made here (it used to be a file in one old session's scratchpad, gone since): a 20 s tune of
// plucked tones, 16-bit mono WAV
const clip = (() => {
  const sr = 22050, secs = 20, n = sr * secs, data = Buffer.alloc(44 + n * 2);
  const tune = [60, 62, 64, 65, 67, 65, 64, 62, 60, 64, 67, 72, 67, 64, 60, 55, 57, 59, 60, 60];
  for (let i = 0; i < n; i++) {
    const t = i / sr, k = Math.floor(t * 2) % tune.length, f = 440 * 2 ** ((tune[k] - 69) / 12), age = t % 0.5;
    const v = Math.exp(-age * 6) * (Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(4 * Math.PI * f * t) + 0.2 * Math.sin(6 * Math.PI * f * t)) * 0.4;
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2);
  }
  data.write('RIFF', 0); data.writeUInt32LE(36 + n * 2, 4); data.write('WAVEfmt ', 8); data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(sr, 24); data.writeUInt32LE(sr * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(n * 2, 40);
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-clip-')), 'clip.wav');
  fs.writeFileSync(p, data);
  return p;
})();
const fi = await page.$('#sf-audio'); await fi.uploadFile(clip); await sleep(300);
await page.click('#sf-go');
let tj = null; const t1 = Date.now();
for (let i = 0; i < 300 && !(tj && ['done', 'failed'].includes(tj.status)); i++) { await sleep(2000); tj = (await api('/jobs')).find((j) => !oldJobs.has(j.id) && j.kind === 'transcribe'); }
check('transcription job finishes', tj?.status === 'done', JSON.stringify(tj?.log?.slice(-3)));
console.log('   transcription took', Math.round((Date.now() - t1) / 1000), 's');
let gone = false; for (let i = 0; i < 20 && !gone; i++) { await sleep(500); gone = await page.$eval('#sf-jobs', (e) => e.hidden && !e.textContent.trim()); }
check('finished transcription leaves Add score', gone, await page.$eval('#sf-jobs', (e) => e.textContent));
console.log(`\n${pass} passed, ${fail} failed`); console.log(errs.length ? 'errors:\n' + errs.join('\n') : 'no page errors');
await b.close();
