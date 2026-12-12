// The whole Cloudflare move, end to end, on this Mac only (local wrangler, temp folders, synthetic songs):
//   1. a library made by the real Mac server (scripts/dev-server, temp data): chord charts, a score + a version,
//      a 2-page sheet (generated PNGs), one item in the Trash
//   2. mac/export_to_cloud.py (default: the real cloud/migrations schema) → `wrangler d1 execute --local` +
//      `r2 object put --local` (the uploader with --apply --local) → `wrangler dev --env dev --local` on that state
//   3. headless Chrome (test JWT, as e2e/run.mjs): the library shows the songs, a score opens and is drawn
//   4. jobs through the app's API, run by mac/helper.py --once with stub engines (mac/tests/stub_engines): transcribe
//      by link, transcribe of an uploaded audio file, omr on the sheet, sing on the score → done, results open in the
//      app; a link to a non-allowed host is refused by the Worker, and the same link slipped into the queue is refused
//      by the helper; the Mac-only features queued as jobs (lyrics from the sheet, another version, AI tags, Simple
//      piano's main note, MIDI, Find chords, the Photos album) run by the helper too, their results open
//   5. mac/backup_cloud.py backup against the Worker → restore into a fresh local D1 → every table's rows + digest
//      match the Worker's D1
// Fresh helper / backup tokens per run (only their SHA-256 goes to the Worker, in the --env-file = .dev.vars).
// Everything is stopped and deleted at the end. Never the live library, port 5180, or anything remote.
//   cd cloud && npm run e2e:full          (KEEP=1 keeps the temp folder, SHOTS=<dir> keeps screenshots)
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { CHROME, ADMIN, MAC_UA, REPO, counts, check, freePort, devVars, freshD1, jwt, makePng, wrangler, startWorker, stopGroup, sleep } from './lib.mjs';

const PY = join(REPO, 'server', '.venv', 'bin', 'python');
const MAC = join(REPO, 'mac');
const LIVE = join(homedir(), 'Documents', 'Meowsic');
const TINY = readFileSync(join(MAC, 'tests', 'stub_engines', 'tiny.musicxml'), 'utf8');

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'meowsic-cf-full-')));
if (tmp.startsWith(LIVE)) throw new Error('refusing the live library');
const P = (...a) => join(tmp, ...a);
const state = P('state'), restoreState = P('restore-state');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const HELPER_TOKEN = randomBytes(32).toString('hex'), BACKUP_TOKEN = randomBytes(32).toString('hex');
let devServer = null, worker = null, browser = null;

const py = (args, env = {}, opts = {}) => {
  const r = spawnSync(PY, args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...macEnv, ...env }, maxBuffer: 64 << 20, timeout: 600_000, ...opts });
  return { code: r.status ?? 1, out: String(r.stdout || ''), err: String(r.stderr || '') };
};
// mac/ tools: their own state / log / temp folders here, test tokens (accepted for localhost only), no notifications
const macEnv = {
  MEOWSIC_STATE_DIR: P('mac-state'), MEOWSIC_MAC_LOG_DIR: P('mac-logs'), MEOWSIC_NO_NOTIFY: '1', MEOWSIC_PDF: '0',
  MEOWSIC_DATA: P('no-data'), MEOWSIC_LOG_NO_STDERR: '1', TMPDIR: P('mac-tmp'), WRANGLER_SEND_METRICS: 'false',
  MEOWSIC_HELPER_TOKEN: HELPER_TOKEN, MEOWSIC_BACKUP_TOKEN: BACKUP_TOKEN,
};
const d1 = (persist, q) => JSON.parse(wrangler(['d1', 'execute', 'DB', '--local', '--env', 'dev', '--persist-to', persist, '--json', '--command', q]))[0].results;

// ---------- 1. a library made by the real Mac server ----------
async function buildLibrary() {
  const data = P('lib');
  mkdirSync(data);
  devServer = spawn(PY, [join(REPO, 'scripts', 'dev-server'), '--data', data], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: { ...process.env, MEOWSIC_PDF: '0' } });
  let out = '';
  devServer.stdout.on('data', (d) => { out += d; }); devServer.stderr.on('data', (d) => { out += d; });
  let url = null;
  for (let i = 0; i < 120 && !url; i++) { url = /Server: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out)?.[1]; if (!url) await sleep(250); }
  if (!url) throw new Error('dev-server did not start: ' + out.slice(-800));
  if (/:5180\//.test(url)) throw new Error('refusing the live port');
  const post = async (path, body) => {
    const r = await fetch(url + 'api/' + path, body instanceof FormData ? { method: 'POST', body } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`dev-server ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  const lib = {};
  lib.chords = await post('items', { kind: 'chords', title: "E2E chords 'one'", text: '[C]la [G]la', source: 'pasted', tags: ['Test'] });
  lib.score = await post('items', { kind: 'score', title: 'E2E score', musicxmlText: TINY, tags: ['Test'] });
  lib.version = await post('items', { fromItemId: lib.score.id, musicxmlText: TINY, version: 'lead' });
  const fd = new FormData();
  fd.append('files', new Blob([makePng(240, 320, 40)], { type: 'image/png' }), 'p1.png');
  fd.append('files', new Blob([makePng(240, 320, 37)], { type: 'image/png' }), 'p2.png');
  fd.append('title', 'E2E sheet');
  lib.sheet = (await post('sheets', fd)).item;
  const gone = await post('items', { kind: 'chords', title: 'E2E trashed', text: '[D]x', source: 'pasted' });
  await post('items/trash', { ids: [gone.id] });
  await stopGroup(devServer); devServer = null;
  cpSync(data, P('copy'), { recursive: true }); // the exporter reads a COPY, like the cutover step
  return lib;
}

// ---------- 2. export → local D1 + R2 ----------
function exportAndLoad() {
  const ex = py([join(MAC, 'export_to_cloud.py'), 'export', '--data', P('copy'), '--out', P('export')]);
  const rep = existsSync(P('export', 'report.json')) ? JSON.parse(readFileSync(P('export', 'report.json'), 'utf8')) : {};
  check(ex.code === 0 && rep.verify?.ok && rep.tables?.item_file, `export with the cloud/migrations schema: verify ok, item_file filled (${JSON.stringify(rep.verify)})`);
  freshD1(state);
  for (const f of rep.sqlFiles || []) wrangler(['d1', 'execute', 'DB', '--local', '--env', 'dev', '--persist-to', state, '--file', P('export', f), '--yes']);
  wrangler(['d1', 'execute', 'DB', '--local', '--env', 'dev', '--persist-to', state, '--command', "UPDATE cloud_meta SET value=value+1 WHERE key='gen'"]);
  const up = py([join(MAC, 'export_to_cloud.py'), 'upload', '--out', P('export'), '--bucket', 'meowsic-dev-files', '--apply', '--local',
    '--config', join(REPO, 'cloud', 'wrangler.toml'), '--env', 'dev', '--persist-to', state, '--meter-d1', 'DB'], { WRANGLER: join(REPO, 'cloud', 'node_modules', '.bin', 'wrangler') });
  const upr = up.code === 0 ? JSON.parse(up.out) : { err: (up.err || up.out).slice(-600) };
  check(up.code === 0 && upr.uploaded === rep.files.count && rep.files.count >= 4, `R2 upload (--apply --local): ${JSON.stringify(upr)}`);
  const n = d1(state, 'SELECT (SELECT COUNT(*) FROM item) AS items, (SELECT COUNT(*) FROM item_file) AS files')[0];
  check(n.items === rep.tables.item.rows && n.files === rep.files.count, `local D1 holds the export (${JSON.stringify(n)})`);
  // never pay: the exporter printed its plan and added its uploads to the R2 meter (the Worker did not see them)
  const mt = d1(state, "SELECT (SELECT bytes FROM r2_stored WHERE id=1) AS bytes, (SELECT SUM(class_a) FROM r2_usage) AS a")[0];
  check(/R2 upload plan: .* objects/.test(up.err || '') && mt.bytes === rep.files.bytes && mt.a === rep.files.count, `the exporter's plan + meter (${JSON.stringify(mt)}, ${rep.files.bytes} bytes)`);
  return rep;
}

// ---------- 3–4. the app + jobs ----------
const helperOnce = () => py([join(MAC, 'helper.py'), '--once', '--url', base], { MEOWSIC_HELPER_STUB_ENGINES: P('engines') }, { timeout: 300_000 });
let base = '';

function stubEngines() {
  cpSync(join(MAC, 'tests', 'stub_engines'), P('engines'), { recursive: true });
  for (const k of ['transcribe', 'omr']) { mkdirSync(P('engines', k, '.venv', 'bin'), { recursive: true }); symlinkSync(PY, P('engines', k, '.venv', 'bin', 'python')); }
  for (const d of ['mac-state', 'mac-logs', 'mac-tmp', 'no-data']) mkdirSync(P(d), { recursive: true });
  // the Photos album the photos job reads (MEOWSIC_FAKE_PHOTOS: never the real Photos library): two synthetic pages
  mkdirSync(P('engines', 'photos', 'SHEET'), { recursive: true });
  writeFileSync(P('engines', 'photos', 'SHEET', 'a.png'), makePng(240, 320, 33));
  writeFileSync(P('engines', 'photos', 'SHEET', 'b.png'), makePng(240, 320, 37)); // = a page of the library's sheet: skipped
}

async function main() {
  console.log(`full e2e: temp ${tmp}`);
  stubEngines();
  const lib = await buildLibrary();
  check(lib.sheet?.pageFiles?.length === 2 && lib.version?.id, 'library made by the Mac server (dev-server, temp data)');
  const rep = exportAndLoad();

  const port = await freePort();
  writeFileSync(P('dev.vars'), devVars({ MAC_HELPER_TOKEN_SHA256: sha256(HELPER_TOKEN), MAC_BACKUP_TOKEN_SHA256: sha256(BACKUP_TOKEN) }));
  const w = await startWorker({ port, persist: state, envFile: P('dev.vars') });
  worker = w.proc; base = w.base;
  console.log(`full e2e: wrangler dev on ${base}`);

  // 3. the library in the browser
  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--disable-audio-output', '--no-first-run'] });
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setUserAgent(MAC_UA);
  await page.setViewport({ width: 1200, height: 860 });
  await ctx.setCookie({ name: 'CF_Authorization', value: jwt(ADMIN), domain: 'localhost', path: '/', httpOnly: true });
  page.on('pageerror', (e) => console.log('  page error:', String(e.message).slice(0, 200)));
  const shot = async (name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `full-${name}.png`) }); };
  const api = (path, init) => page.evaluate(async (path, init) => { const r = await fetch(path, init); const t = await r.text(); let b; try { b = JSON.parse(t); } catch { b = t; } return { status: r.status, body: b }; }, path, init || {});
  const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const resync = () => page.evaluate(async () => { const m = await import('/js/store.js'); await m.store.resync(); });
  const opensScore = async (id) => {
    await resync();
    await page.goto(`${base}/#/item/${id}`, { waitUntil: 'networkidle0' });
    return page.waitForFunction(() => document.querySelectorAll('#osmd svg').length > 0, { timeout: 20000 }).then(() => true).catch(() => false);
  };

  await page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#main', { timeout: 10000 });
  const st = await page.evaluate(async () => { const m = await import('/js/store.js'); return { mode: m.store.mode, cloud: m.store.cloud, titles: m.store.items().map((i) => i.title) }; });
  const want = ["E2E chords 'one'", 'E2E score', 'E2E sheet'];
  check(st.mode === 'server' && st.cloud && want.every((t) => st.titles.includes(t)) && !st.titles.includes('E2E trashed'),
    `the library (server mode, cloud) has the exported songs, not the trashed one (${st.titles.length} items)`);
  check(await page.evaluate(() => document.body.innerText.includes('E2E sheet')), 'the library list shows the exported sheet');
  await shot('1-library');
  check(await opensScore(lib.score.id), 'an exported score opens and is drawn');
  await page.goto(`${base}/#/item/${lib.sheet.id}`, { waitUntil: 'networkidle0' });
  const img = await page.waitForFunction(() => { const i = document.querySelector('#page-row img'); return i && i.complete && i.naturalWidth > 0 ? i.naturalWidth : false; }, { timeout: 15000 }).then((h) => h.jsonValue()).catch(() => null);
  check(img === 240, 'an exported sheet opens and its page shows (from R2)');
  await shot('2-sheet');

  // 4. jobs through the app's API
  const link = await post('/api/jobs', { kind: 'transcribe', title: 'E2E link song', url: 'https://youtu.be/e2eFull001', outputs: ['original', 'lead'], artist: 'E2E band' });
  const omr = await post('/api/jobs', { kind: 'omr', fromItemId: lib.sheet.id });
  const sing = await post('/api/jobs', { kind: 'sing', fromItemId: lib.score.id });
  const upload = await page.evaluate(async () => {
    const fd = new FormData();
    const file = new File([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 1, 2, 3, 4])], 'e2e-audio.m4a', { type: 'audio/mp4' });
    fd.append('file', file);
    fd.append('title', 'E2E audio song'); fd.append('outputs', 'original');
    // the app's own hashing (web/js/sha256.js, as store.uploadJob does): the Worker does not hash uploads
    const { sha256Hex } = await import('/js/sha256.js');
    const r = await fetch('/api/jobs/upload', { method: 'POST', body: fd, headers: { 'X-Content-Sha256': await sha256Hex(file) } });
    return { status: r.status, body: await r.json() };
  });
  check([link, omr, sing, upload].every((r) => r.status === 201 && r.body.status === 'queued'), `4 jobs queued from the app (${[link, omr, sing, upload].map((r) => r.status).join(', ')})`);
  const evil = await post('/api/jobs', { kind: 'transcribe', title: 'E2E evil', url: 'https://evil.example.com/watch?v=1' });
  check(evil.status === 400, `a link to a non-allowed host is refused by the Worker (${evil.status})`);
  // the Mac-only features through the queue (cloudflare-features): lyrics, another version, AI tags, Simple piano's
  // main note, MIDI, Find chords, the Photos album
  const lyr = await post('/api/jobs', { kind: 'lyrics', fromItemId: lib.score.id, sheetId: lib.sheet.id });
  const ver = await post('/api/jobs', { kind: 'version', fromItemId: lib.score.id, outputs: ['lead'] });
  const tags = await post('/api/ai/autotag', { ids: [lib.score.id, lib.sheet.id] });
  const spm = await post('/api/jobs', { kind: 'simplepiano', fromItemId: lib.score.id, settings: { main: true, level: 0 } });
  const midi = await post('/api/jobs', { kind: 'midi', fromItemId: lib.score.id });
  const chs = await post('/api/jobs', { kind: 'chords', op: 'search', q: 'stub song' });
  const pho = await post('/api/jobs', { kind: 'photos', album: 'SHEET' });
  check([lyr, ver, spm, midi, chs, pho].every((r) => r.status === 201 && r.body.status === 'queued') && tags.status === 201 && tags.body.job?.kind === 'tags',
    `7 Mac-only feature jobs queued (${[lyr, ver, tags, spm, midi, chs, pho].map((r) => r.status).join(', ')})`);
  // the same hostile link slipped into the queue (as if the Worker were bypassed): the helper must refuse it
  d1(state, `INSERT INTO job(id, kind, title, source, outputs, status, log, started_at, params) VALUES ('job-e2e-evil', 'transcribe', 'E2E evil', 'x', '["original"]', 'queued', '[]', ${Date.now() + 1000}, '{"url":"https://evil.example.com/youtube.com/watch?v=1","outputs":["original"]}')`);
  const seen = await api('/api/jobs/job-e2e-evil');
  check(seen.status === 200 && seen.body.status === 'queued', 'the slipped-in job is in the Worker queue');

  const runs = [];
  for (let i = 0; i < 16; i++) {
    const r = helperOnce();
    runs.push(r.code);
    if (r.code !== 0) console.log('  helper:', (r.err || r.out).slice(-800));
    const left = (await api('/api/jobs')).body.filter((j) => j.status === 'queued' || j.status === 'running');
    if (!left.length) break;
  }
  check(runs.every((c) => c === 0), `mac/helper.py --once ran ${runs.length} times, exit codes ${runs.join(',')}`);
  const job = async (id) => (await api(`/api/jobs/${id}`)).body;
  const jl = await job(link.body.id), jo = await job(omr.body.id), js = await job(sing.body.id), ju = await job(upload.body.id), je = await job('job-e2e-evil');
  const why = (j) => `${j.status}: ${(j.log || []).map((x) => x.msg).slice(-2).join(' / ')}`;
  check(jl.status === 'done' && jl.result?.length === 2, `transcribe by link: done, 2 scores (${why(jl)})`);
  check(ju.status === 'done' && ju.result?.length === 1, `transcribe of an uploaded audio file: done (${why(ju)})`);
  check(jo.status === 'done' && jo.result?.length === 1, `omr on the exported sheet: done (${why(jo)})`);
  check(js.status === 'done', `sing on the exported score: done (${why(js)})`);
  check(je.status === 'failed' && /Refused by the Mac: link is not from an allowed site/.test(JSON.stringify(je.log)), `the slipped-in hostile link is refused by the helper (${why(je)})`);
  const jy = await job(lyr.body.id), jv = await job(ver.body.id), jt = await job(tags.body.job.id), jsp = await job(spm.body.id), jm = await job(midi.body.id), jc = await job(chs.body.id), jp = await job(pho.body.id);
  check(jy.status === 'done' && jy.result?.length === 1, `lyrics from the sheet: done, a new version (${why(jy)})`);
  check(jv.status === 'done' && jv.result?.length === 1, `another version (arrange.py): done (${why(jv)})`);
  check(jt.status === 'done' && Array.isArray(jt.result?.suggestions) && jt.result.suggestions.some((x) => x.id === lib.score.id), `AI tags on the Mac (stub model): suggestions (${why(jt)})`);
  check(jsp.status === 'done' && jsp.result?.length === 1, `Simple piano, main note only: done (${why(jsp)})`);
  check(jm.status === 'done' && jm.result?.midi === `${lib.score.id}.mid`, `MIDI made again: done (${why(jm)})`);
  check(jc.status === 'done' && jc.result?.results?.[0]?.title === 'Stub song', `Find chords (stub site answers): done (${why(jc)})`);
  check(jp.status === 'done' && jp.result?.ids?.length >= 1, `the Photos album (fake album): ${jp.result?.ids?.length} new sheet(s) (${why(jp)})`);
  if (jy.status === 'done') {
    const it = (await api(`/api/items/${jy.result[0]}`)).body, src = (await api(`/api/items/${lib.score.id}`)).body;
    const mx = await api(`/api/items/${it.id}/musicxml`);
    check(it.groupId && it.groupId === src.groupId && (it.tags || []).includes('Lyrics added') && /<lyric\b/.test(String(mx.body)), 'the lyrics version is in the score\'s song group, tagged, with words');
    check(await opensScore(it.id), 'the lyrics version opens and is drawn');
  }
  if (jv.status === 'done') {
    const it = (await api(`/api/items/${jv.result[0]}`)).body;
    check(it.version === 'lead' && it.groupId === (await api(`/api/items/${lib.score.id}`)).body.groupId, `the new version is "lead" in the same group (${it.version})`);
    check(await opensScore(it.id), 'the new version opens and is drawn');
  }
  if (jsp.status === 'done') check(((await api(`/api/items/${jsp.result[0]}`)).body.tags || []).includes('Simple piano'), 'the main-note version is tagged Simple piano');
  if (jp.status === 'done' && jp.result.ids.length) {
    const sh = (await api(`/api/items/${jp.result.ids[0]}`)).body;
    check(sh.kind === 'sheet' && sh.pages === 1, `the album's new photo is a sheet; the one already in the library (same sha256) is left out (${sh.pages} page)`);
    const again = await post('/api/jobs', { kind: 'photos', album: 'SHEET' });
    helperOnce();
    const ja = await job(again.body.id);
    check(ja.status === 'done' && ja.result?.ids?.length === 0, `a second look at the album adds nothing (${why(ja)})`);
  }
  // the app's own AI tag screen polls the job (autotag.js aiCall)
  await page.evaluate(async (id) => { const { aiCall } = await import('/js/views/autotag.js'); window.__ai = aiCall('/ai/autotag', { ids: [id] }); }, lib.score.id);
  await sleep(1500);
  helperOnce();
  const ui = await page.evaluate(() => Promise.race([window.__ai, new Promise((r) => setTimeout(() => r({ timeout: true }), 20000))]));
  check(Array.isArray(ui?.suggestions) && ui.suggestions.length === 1, `the app's AI tag call (autotag.js aiCall) gets the Mac's suggestions (${JSON.stringify(ui).slice(0, 120)})`);
  const fails = (await api('/api/failures')).body;
  check((fails.rows || []).some((f) => f.jobId === 'job-e2e-evil' && f.canRetry), 'the refusal is in Failed jobs');

  // results in the app
  if (jl.status === 'done') {
    const it = (await api(`/api/items/${jl.result[0]}`)).body;
    check(it.kind === 'score' && it.sourceUrl === 'https://youtu.be/e2eFull001' && it.artist === 'E2E band' && it.midi, `the link's score has its source, artist and MIDI (${it.version}, ${it.source})`);
    const mx = await api(`/api/items/${it.id}/musicxml`);
    check(mx.status === 200 && String(mx.body).includes('Transcribed by Meowsic'), "its MusicXML (the runner's own credits) is in R2");
    check(await opensScore(it.id), 'the transcribed score opens in the app and is drawn');
    await shot('3-transcribed');
  }
  if (jo.status === 'done') {
    const it = (await api(`/api/items/${jo.result[0]}`)).body;
    const chk = await api(`/api/items/${it.id}/file/original.check.json`);
    const pic = await page.evaluate(async (u) => { const r = await fetch(u); const b = new Uint8Array(await r.arrayBuffer()); return r.status === 200 && b[0] === 0xff && b[1] === 0xd8; }, `/api/items/${it.id}/file/original.check-p1.jpg`);
    check(chk.status === 200 && chk.body.pages?.[0]?.file === 'original.check-p1.jpg' && pic, `the sheet's score keeps its Check bars data + page picture (${chk.status})`);
    check(await opensScore(it.id), 'the score read from the sheet opens and is drawn');
  }
  if (js.status === 'done') {
    const it = (await api(`/api/items/${lib.score.id}`)).body;
    const v = await page.evaluate(async (id) => (await fetch(`/api/items/${id}/vocal`, { headers: { Range: 'bytes=0-7' } })).status, lib.score.id);
    check(it.vocalAudio === `${lib.score.id} vocal.m4a` && v === 206, `the score has its sung audio (vocal ${v})`);
  }
  const leftovers = existsSync(P('mac-tmp', 'meowsic-helper')) ? readdirSync(P('mac-tmp', 'meowsic-helper')) : [];
  check(!leftovers.length, `the helper left no temp folders (${leftovers.length})`);
  const hlog = existsSync(P('mac-logs', 'helper.log')) ? readFileSync(P('mac-logs', 'helper.log'), 'utf8') : '';
  check(!/E2E (link|audio) song|E2E score|E2E sheet/.test(hlog), 'the helper log has no titles');
  await browser.close(); browser = null;

  // 5. backup → restore into a fresh local D1 → compare with the Worker's D1
  const b = py([join(MAC, 'backup_cloud.py'), 'backup', '--dest', P('backup'), '--url', base]);
  const br = b.code === 0 ? JSON.parse(b.out) : { err: (b.err || b.out).slice(-600) };
  check(b.code === 0 && br.ok, `backup_cloud.py backup: ${JSON.stringify(br).slice(0, 300)}`);
  check(br.r2?.objects >= rep.files.count + 6 && br.r2?.downloaded === br.r2?.objects, `the backup pulled every R2 object (${br.r2?.objects}: the export's ${rep.files.count} + job inputs / results / new items)`);
  const v = py([join(MAC, 'backup_cloud.py'), 'verify', '--dest', P('backup')]);
  check(v.code === 0, 'backup_cloud.py verify');
  const cfg = join(REPO, 'cloud', 'wrangler.toml');
  const r = py([join(MAC, 'backup_cloud.py'), 'restore', '--dest', P('backup'), '--d1-local', 'DB', '--config', cfg, '--env', 'dev', '--persist-to', restoreState],
    { WRANGLER: join(REPO, 'cloud', 'node_modules', '.bin', 'wrangler') });
  const rr = r.code === 0 ? JSON.parse(r.out) : { err: (r.err || r.out).slice(-600) };
  check(r.code === 0 && rr.ok, `restore into a fresh local D1: ${rr.ok ? Object.keys(rr.rows).length + ' tables' : JSON.stringify(rr).slice(0, 400)}`);
  // the Worker's D1 now vs the restored one (the browser is closed; the backup's own requests write only the R2 meter:
  // its downloads are Class B reads, counted after the D1 dump, so r2_usage is compared on its own below)
  const cmp = py([join(REPO, 'cloud', 'e2e', 'd1compare.py'), state, restoreState, '--skip', 'r2_usage']);
  const cr = cmp.code === 0 ? JSON.parse(cmp.out) : { err: (cmp.err || cmp.out).slice(-400) };
  const rows = cr.tables ? Object.values(cr.tables).reduce((n, t) => n + (t.a?.[0] || 0), 0) : 0;
  check(cmp.code === 0 && cr.ok, `restored D1 = the Worker's D1: ${cr.tables ? Object.keys(cr.tables).length : 0} tables, ${rows} rows, digests ${cr.ok ? 'equal' : 'DIFFER: ' + JSON.stringify(cr.mismatch || cr.err)}`);
  // the restored D1 knows its migrations: `wrangler d1 migrations apply` has nothing to do (and does not fail on
  // 0003's ALTER TABLE, which it would if d1_migrations were missing)
  const migNames = (p) => d1(p, 'SELECT name FROM d1_migrations ORDER BY id').map((x) => x.name).join(',');
  check(migNames(restoreState) === migNames(state) && migNames(state).includes('0003_'), `the restored D1 has d1_migrations (${migNames(restoreState)})`);
  let applied = null;
  try { applied = wrangler(['d1', 'migrations', 'apply', 'DB', '--local', '--env', 'dev', '--persist-to', restoreState]); } catch (e) { applied = 'FAILED: ' + String(e.stderr || e.message).slice(-300); }
  check(/No migrations to apply/i.test(applied || ''), `wrangler d1 migrations apply on the restored D1: nothing to apply (${String(applied).trim().split('\n').pop().slice(0, 160)})`);
  const live = d1(state, 'SELECT month, class_a, class_b FROM r2_usage'), back = d1(restoreState, 'SELECT month, class_a, class_b FROM r2_usage');
  check(live.length === back.length && back.every((b) => { const l = live.find((x) => x.month === b.month); return l && l.class_a === b.class_a && l.class_b - b.class_b === br.r2.downloaded; }),
    `the R2 meter: the backup's ${br.r2.downloaded} downloads are its only change (${JSON.stringify(live)} vs ${JSON.stringify(back)})`);
}

try {
  await main();
} catch (e) {
  counts.failures++;
  console.log('  FAIL', e.stack || e.message);
} finally {
  if (browser) await browser.close().catch(() => {});
  await stopGroup(worker);
  await stopGroup(devServer);
  if (process.env.KEEP) console.log(`kept ${tmp}`); else rmSync(tmp, { recursive: true, force: true });
}
console.log(`full e2e: ${counts.passes} passed, ${counts.failures} failed`);
process.exit(counts.failures ? 1 : 0);
