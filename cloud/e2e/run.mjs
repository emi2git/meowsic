// End-to-end: headless Chrome against `wrangler dev --env dev --local` (local D1 / R2 in a temp folder, web/ served
// as assets). Synthetic data only. Steps: sign in with a test JWT (dev cookie CF_Authorization) → library loads in
// "server" mode against the Worker → upload a generated sheet image → open it → make a score, save a MusicXML
// change with If-Match (and see a stale save get 412) → open the score → a second device (iPhone) triggers exactly
// one captured new-device alert → the admin dashboard shows both devices. Everything is cleaned up at the end.
//   cd cloud && npm run e2e        (SHOTS=<dir> keeps screenshots)
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { randomFillSync } from 'node:crypto';
import puppeteer from 'puppeteer-core';
import { CHROME, ADMIN, MAC_UA, IPHONE_UA, counts, check, freePort, devVars, freshD1, jwt, makePng, XML, wrangler, startWorker, stopGroup } from './lib.mjs';

const cspErrors = [];
// a short tune for the engine features: a staccato note (Simple piano), bar 2 waiting for a check, a C major chord
const XML_ENGINE = XML('C').replace('<score-partwise version="3.1">', '<score-partwise version="3.1"><identification><miscellaneous><miscellaneous-field name="meowsic-check-bars">2</miscellaneous-field></miscellaneous></identification>')
  .replace('<duration>4</duration><type>whole</type></note></measure>', '<duration>4</duration><type>whole</type><notations><articulations><staccato/></articulations></notations></note></measure>'
    + '<measure number="2"><note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note><note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note><note><chord/><pitch><step>G</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure>');

const tmp = mkdtempSync(join(tmpdir(), 'meowsic-cf-e2e-'));
const envFile = join(tmp, 'dev.env');
writeFileSync(envFile, devVars());
let worker = null, browser = null;
const sql = (q) => JSON.parse(wrangler(['d1', 'execute', 'DB', '--local', '--env', 'dev', '--persist-to', tmp, '--json', '--command', q]))[0].results;

// a valid PNG of noise (does not compress): the size of a phone photo
function noisyPng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  randomFillSync(raw);
  for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0;
  const crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; }
  const crc = (buf) => { let x = 0xffffffff; for (const b of buf) x = crcT[(x ^ b) & 255] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

async function main() {
  const port = await freePort();
  console.log(`e2e: wrangler dev on port ${port}, state in ${tmp}`);
  freshD1(tmp);
  const w = await startWorker({ port, persist: tmp, envFile });
  worker = w.proc;
  const base = w.base;

  browser = await puppeteer.launch({ executablePath: CHROME, headless: 'new', args: ['--disable-audio-output', '--no-first-run'] });
  const token = jwt(ADMIN);
  const open = async (ua) => {
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setUserAgent(ua);
    await page.setViewport({ width: 1200, height: 860 });
    await ctx.setCookie({ name: 'CF_Authorization', value: token, domain: 'localhost', path: '/', httpOnly: true });
    page.on('console', (m) => { if (/Content Security Policy/i.test(m.text()) && !page.url().includes('/admin')) cspErrors.push(m.text().slice(0, 160)); });
    page.on('pageerror', (e) => console.log('  page error:', String(e.message).slice(0, 200)));
    return { ctx, page };
  };
  // ---------- request access: a static page (no Worker run, headers from web/_headers); only the POST runs the Worker
  {
    console.log('request access (static page)');
    const g = await fetch(`${base}/request-access`, { redirect: 'manual' });
    check(g.status === 307 && g.headers.get('location') === '/request-access/', '/request-access → /request-access/ (asset redirect)');
    const r = await fetch(`${base}/request-access/`);
    const html = await r.text();
    check(r.status === 200 && html.includes('id="turnstile"') && !html.includes('data-sitekey'), 'the static page is served (not the Worker-rendered one)');
    const csp = r.headers.get('content-security-policy') || '';
    check(csp.includes("script-src 'self' https://challenges.cloudflare.com") && csp.includes("frame-ancestors 'none'") && r.headers.get('x-frame-options') === 'DENY'
      && r.headers.get('x-content-type-options') === 'nosniff' && /max-age=31536000/.test(r.headers.get('strict-transport-security') || ''), 'static page: security headers from web/_headers');
    const miss = await fetch(`${base}/request-access/nothing-here`);
    check(miss.status === 404 && (miss.headers.get('content-security-policy') || '').includes("default-src 'none'"), 'a missing file below /request-access/: 404 from the assets, with headers');
    const key = await (await fetch(`${base}/api/request-access`)).json();
    check(key.siteKey === '1x00000000000000000000AA', 'GET /api/request-access: the site key (dev: no static key.json)');
    // Chrome: the widget gets the key and the form posts (Turnstile itself stubbed: no network in tests)
    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    const errs = [];
    page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) errs.push(m.text().slice(0, 160)); });
    await page.setRequestInterception(true);
    page.on('request', (q) => {
      if (q.url().startsWith('https://challenges.cloudflare.com/turnstile/v0/api.js')) {
        return q.respond({ status: 200, contentType: 'text/javascript', body: "self.turnstile = { render(el, o) { el.dataset.key = o.sitekey; const i = document.createElement('input'); i.type = 'hidden'; i.name = 'cf-turnstile-response'; i.value = 'stub'; el.append(i); } };" });
      }
      q.continue();
    });
    await page.goto(`${base}/request-access`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#turnstile[data-key]', { timeout: 10000 }).catch(() => {});
    check(await page.$eval('#turnstile', (e) => e.dataset.key) === '1x00000000000000000000AA', 'Chrome: the widget is rendered with the site key');
    await page.type('input[name=email]', 'asker@example.com');
    await Promise.all([page.waitForNavigation(), page.click('button[type=submit]')]);
    check((await page.content()).includes('If this address can be invited'), 'Chrome: the form posts to the Worker and gets the uniform reply');
    check(errs.length === 0, `request page: no CSP errors${errs.length ? ': ' + errs[0] : ''}`);
    const rows = sql("SELECT COUNT(*) AS n FROM access_requests WHERE email='asker@example.com'");
    check(rows[0].n === 1, 'the request is stored once');
    sql("DELETE FROM access_requests WHERE email='asker@example.com'"); // the admin badge check below counts its own
    await ctx.close();
  }

  const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) }); };

  // 1. device A (Mac): sign in, the library loads against the Worker
  const A = await open(MAC_UA);
  const res = await A.page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  check(res.status() === 200, 'app page loads after sign-in');
  check((res.headers()['content-security-policy'] || '').includes("frame-ancestors 'none'"), 'app page has the CSP');
  const mode = await A.page.evaluate(async () => { const m = await import('/js/store.js'); return { mode: m.store.mode, cloud: m.store.cloud, items: m.store.items().length }; });
  check(mode.mode === 'server' && mode.cloud === true, `store runs in server mode against the Worker (${JSON.stringify(mode)})`);
  await A.page.waitForSelector('#main', { timeout: 10000 });
  await shot(A.page, '1-library');

  // 2. upload a synthetic sheet image (multipart, the same request add.js sends) and open it
  const png = makePng().toString('base64');
  const up = await A.page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const fd = new FormData();
    fd.append('files', new File([bytes], 'e2e-page.png', { type: 'image/png' }));
    fd.append('title', 'E2E sheet'); fd.append('tags', '[]'); fd.append('last_modified', JSON.stringify([Date.now()]));
    const r = await fetch('/api/sheets', { method: 'POST', body: fd });
    return { status: r.status, body: await r.json() };
  }, png);
  check(up.status === 201 && up.body.item?.pages === 1, `sheet uploaded (${up.status})`);
  const sheetId = up.body.item.id;
  await A.page.evaluate(async () => { const m = await import('/js/store.js'); await m.store.resync(); });
  await A.page.goto(`${base}/#/item/${sheetId}`, { waitUntil: 'networkidle0' });
  const img = await A.page.waitForFunction(() => { const i = document.querySelector('#page-row img'); return i && i.complete && i.naturalWidth > 0 ? { w: i.naturalWidth, src: i.getAttribute('src') } : false; }, { timeout: 15000 }).then((h) => h.jsonValue()).catch(() => null);
  check(img && img.w === 240, `the sheet opens and its page image shows (${JSON.stringify(img)})`);
  await shot(A.page, '2-sheet');

  // 3. a score: create, save a change with If-Match, a stale save gets 412, then open it
  const sc = await A.page.evaluate(async (xml) => {
    const r = await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'score', title: 'E2E score', musicxmlText: xml }) });
    return r.json();
  }, XML('C'));
  const save = await A.page.evaluate(async (id, xml) => {
    const g = await fetch(`/api/items/${id}/musicxml`);
    const etag = g.headers.get('etag');
    const p1 = await fetch(`/api/items/${id}/musicxml`, { method: 'PUT', headers: { 'Content-Type': 'application/vnd.recordare.musicxml+xml', 'If-Match': etag }, body: xml.replace('<step>C</step>', '<step>E</step>') });
    const p2 = await fetch(`/api/items/${id}/musicxml`, { method: 'PUT', headers: { 'Content-Type': 'application/vnd.recordare.musicxml+xml', 'If-Match': etag }, body: xml.replace('<step>C</step>', '<step>G</step>') });
    const now = await (await fetch(`/api/items/${id}/musicxml`)).text();
    return { etag: !!etag, p1: p1.status, p2: p2.status, saved: now.includes('<step>E</step>') };
  }, sc.id, XML('C'));
  check(save.etag && save.p1 === 200 && save.p2 === 412 && save.saved, `MusicXML saved with If-Match; the stale save got 412 (${JSON.stringify(save)})`);
  await A.page.evaluate(async () => { const m = await import('/js/store.js'); await m.store.resync(); });
  await A.page.goto(`${base}/#/item/${sc.id}`, { waitUntil: 'networkidle0' });
  const drawn = await A.page.waitForFunction(() => document.querySelectorAll('#osmd svg').length > 0, { timeout: 20000 }).then(() => true).catch(() => false);
  check(drawn, 'the score opens and is drawn');
  // F11: Back is a click handler now (the CSP blocks javascript: URLs), and the page itself gets no 'wasm-unsafe-eval'
  const backOk = await A.page.evaluate(async () => {
    const before = location.hash;
    document.querySelector('.item-top .back').click();
    await new Promise((r) => setTimeout(r, 600));
    return { before, after: location.hash };
  });
  check(backOk.before.startsWith('#/item/') && !backOk.after.startsWith('#/item/' + backOk.before.split('/')[2]), `Back works in cloud mode (${backOk.before} → ${backOk.after})`);
  check(!(res.headers()['content-security-policy'] || '').includes('wasm-unsafe-eval'), "the app page's CSP has no 'wasm-unsafe-eval'");
  await A.page.goto(`${base}/#/item/${sc.id}`, { waitUntil: 'networkidle0' });
  await A.page.waitForFunction(() => document.querySelectorAll('#osmd svg').length > 0, { timeout: 20000 }).catch(() => {});
  await shot(A.page, '3-score');
  const acts = await A.page.evaluate(async () => (await (await fetch('/api/activity')).json()).filter((a) => a.type === 'edit-notes').length);
  check(acts === 1, 'the save is in Activities with an Undo');

  // 3b. Edit notes runs in the browser engine (branch cloudflare-engine) and saves through the Worker (GET + ETag, PUT + If-Match)
  const editPosts = [];
  A.page.on('request', (r) => { if (/\/editnotes(\/preview|\/clip)?$/.test(r.url()) && r.method() === 'POST') editPosts.push(r.url()); });
  check((await A.page.evaluate(async () => (await import('/js/store.js')).store.engineMode)) === 'browser', 'the cloud puts Edit notes in browser engine mode');
  await A.page.click('#sc-edit');
  const ready = await A.page.waitForFunction(() => window.__editNotes && !window.__editNotes.busy && window.__editNotes.notes?.length, { timeout: 90000 }).then(() => true).catch(() => false);
  check(ready, 'Edit notes opens (Pyodide engine loads under the Worker CSP)');
  if (ready) {
    const ref = await A.page.evaluate(() => window.__editNotes.notes.find((n) => !n.rest).ref);
    await A.page.evaluate((r) => window.__editNotes.run({ op: 'pitch', refs: [r], by: 1 }), ref);
    await A.page.waitForFunction(() => !window.__editNotes.busy && window.__editNotes.step >= 1, { timeout: 30000 });
    await A.page.click('.notes-panel [data-a="save"]'); await new Promise((r) => setTimeout(r, 300));
    await A.page.evaluate(() => document.querySelector('.np-save [data-mode="this"]').click());
    const closed = await A.page.waitForFunction(() => !document.querySelector('.notes-panel'), { timeout: 30000 }).then(() => true).catch(() => false);
    const stored = await A.page.evaluate(async (id) => (await (await fetch(`/api/items/${id}/musicxml`)).text()), sc.id);
    check(closed && stored.includes('<step>F</step>') && editPosts.length === 0, `the engine's edit is saved in R2 and no editnotes request reached the Worker (${editPosts.length})`);
    const lock = await A.page.evaluate(async (id) => (await (await fetch(`/api/items/${id}/editsession`)).json()).active, sc.id);
    check(!lock, 'the edit session ended after Save');
  }
  await shot(A.page, '3b-edited');

  // 3c. Simple piano, Check bars, lyrics by hand and chords from notes run in the browser engine too (engine/local.js):
  // each saves with GET + ETag → PUT + If-Match, an Activities row of its own (24 h Undo); none reaches the Worker's 501
  const engineCalls = [];
  A.page.on('response', (r) => { if (/\/(simplepiano\/preview|lyrics(\/preview)?|score-chords)$/.test(r.url()) || (/\/(simplepiano|check|credit)$/.test(r.url()) && r.request().method() === 'POST')) engineCalls.push(`${r.request().method()} ${r.status()}`); });
  const sp = await A.page.evaluate(async (xml) => (await (await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'score', title: 'E2E engine', musicxmlText: xml }) })).json()), XML_ENGINE);
  await A.page.evaluate(async () => { const m = await import('/js/store.js'); await m.store.resync(); });
  await A.page.goto(`${base}/#/item/${sp.id}`, { waitUntil: 'networkidle0' });
  await A.page.waitForFunction(() => document.querySelectorAll('#osmd svg').length > 0, { timeout: 20000 }).catch(() => {});
  // Simple piano through its menu: Remove staccato → the preview → Save to this score
  await A.page.click('#sc-simple');
  await A.page.waitForSelector('.sp-panel [data-k="staccato"]', { timeout: 15000 });
  await A.page.click('.sp-panel [data-k="staccato"]');
  const spReady = await A.page.waitForFunction(() => { const b = document.querySelector('.sp-panel [data-a="this"]'); return b && !b.disabled; }, { timeout: 90000 }).then(() => true).catch(() => false);
  check(spReady, 'Simple piano previews in the engine (Remove staccato)');
  if (spReady) {
    await A.page.click('.sp-panel [data-a="this"]');
    await A.page.waitForFunction(() => !document.querySelector('.sp-panel'), { timeout: 30000 }).catch(() => {});
  }
  const spState = await A.page.evaluate(async (id) => ({ xml: await (await fetch(`/api/items/${id}/musicxml`)).text(), acts: (await (await fetch('/api/activity')).json()).filter((a) => a.type === 'simple-piano').map((a) => a.id) }), sp.id);
  check(!spState.xml.includes('<staccato') && spState.acts.length === 1, `Simple piano saved into the score with its own Activities row (${spState.acts.length})`);
  await shot(A.page, '3c-simplepiano');
  // Undo (24 h) brings the staccato back
  const spUndo = await A.page.evaluate(async (id, act) => { const u = await (await fetch(`/api/activity/${act}/undo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json(); return { ok: u.ok, xml: await (await fetch(`/api/items/${id}/musicxml`)).text() }; }, sp.id, spState.acts[0]);
  check(spUndo.ok && spUndo.xml.includes('<staccato'), 'Undo of the Simple piano save puts the score back');
  // a Simple piano copy as a new version (tag + version 'clear')
  const spNew = await A.page.evaluate(async (id) => { const { localApi } = await import('/js/engine/local.js'); return localApi('POST', `/items/${id}/simplepiano`, { staccato: true, mode: 'new' }); }, sp.id);
  check(spNew?.mode === 'new' && spNew.item?.version === 'clear' && (spNew.item?.tags || []).includes('Simple piano'), 'Simple piano saves a new "clear" version with its tag');
  // Check bars: bar 2 waits; GET …/check is the Worker's (no data kept: {none}); Looks right runs in the engine
  const cb = await A.page.evaluate(async (id) => {
    const { localApi } = await import('/js/engine/local.js');
    const data = await (await fetch(`/api/items/${id}/check`)).json();
    const r = await localApi('POST', `/items/${id}/check`, { bar: 2, action: 'ok' });
    let again = null; try { await localApi('POST', `/items/${id}/check`, { bar: 2, action: 'ok' }); } catch (e) { again = e.status; }
    const xml = await (await fetch(`/api/items/${id}/musicxml`)).text();
    const acts = (await (await fetch('/api/activity')).json()).filter((a) => a.type === 'bar-check').length;
    return { none: data.none, open: r.open, again, marked: xml.includes('meowsic-check-bars'), acts };
  }, sp.id);
  check(cb.none === true && Array.isArray(cb.open) && cb.open.length === 0 && cb.again === 409 && !cb.marked && cb.acts === 1, `Check bars: Looks right saved in the engine, bar 2 no longer waits (${JSON.stringify(cb)})`);
  // lyrics by hand: the melody, then one syllable per note (counts only; nothing is printed)
  const ly = await A.page.evaluate(async (id) => {
    const { localApi } = await import('/js/engine/local.js');
    const m = await localApi('GET', `/items/${id}/lyrics`);
    const notes = m.notes.map((n) => ({ ref: n.ref, text: 'la' }));
    const pv = await localApi('POST', `/items/${id}/lyrics/preview`, { verse: '1', notes });
    const r = await localApi('POST', `/items/${id}/lyrics`, { verse: '1', notes, mode: 'this' });
    const xml = await (await fetch(`/api/items/${id}/musicxml`)).text();
    const act = (await (await fetch('/api/activity')).json()).find((a) => a.type === 'lyrics-fit');
    return { n: m.notes.length, pv: (pv.match(/<lyric\b/g) || []).length, saved: (xml.match(/<lyric\b/g) || []).length, mode: r.mode, detail: act?.detail };
  }, sp.id);
  check(ly.n > 0 && ly.pv === ly.n && ly.saved === ly.n && ly.mode === 'this' && /syllable/.test(ly.detail || ''), `lyrics by hand saved in the engine (${ly.saved} of ${ly.n} notes; Activities: ${ly.detail})`);
  // chords from notes (the ukulele panel's list) in the engine
  const ch = await A.page.evaluate(async (id) => { const { localApi } = await import('/js/engine/local.js'); return localApi('GET', `/items/${id}/score-chords`); }, sp.id);
  check(ch && ['notes', 'symbols'].includes(ch.from) && ch.chords.includes('C'), `chords from notes in the engine (${JSON.stringify(ch)})`);
  // score credits (Claude-only tool on the Mac): the engine's creditxml, saved as its own Activities row
  const cr = await A.page.evaluate(async (id) => {
    const { localApi } = await import('/js/engine/local.js');
    const dry = await localApi('POST', `/items/${id}/credit`, { dryRun: true });
    const r = await localApi('POST', `/items/${id}/credit`, {});
    const again = await localApi('POST', `/items/${id}/credit`, {});
    const xml = await (await fetch(`/api/items/${id}/musicxml`)).text();
    return { dry: dry.files.length, act: !!r.activity, again: again.files.length, by: xml.includes(`<creator type="arranger">${r.by}</creator>`) };
  }, sp.id);
  check(cr.dry === 1 && cr.act && cr.again === 0 && cr.by, `score credits brought up to date in the engine (${JSON.stringify(cr)})`);
  // 3d. what needs the Mac queues a job instead of a 501: Simple piano's main note, Find chords, the Photos album
  await A.page.goto(`${base}/#/item/${sp.id}`, { waitUntil: 'networkidle0' });
  await A.page.waitForFunction(() => document.querySelectorAll('#osmd svg').length > 0, { timeout: 20000 }).catch(() => {});
  await A.page.click('#sc-simple');
  await A.page.waitForSelector('.sp-panel [data-k="main"]', { timeout: 15000 });
  await A.page.click('.sp-panel [data-k="main"]');
  const mainUi = await A.page.waitForFunction(() => { const n = document.querySelector('.sp-panel [data-a="new"]'); return n && !n.disabled && /on the Mac/.test(document.querySelector('#sp-count').textContent)
    ? { thisOff: document.querySelector('.sp-panel [data-a="this"]').disabled } : false; }, { timeout: 60000 }).then((h) => h.jsonValue()).catch(() => null);
  check(mainUi?.thisOff === true, 'Simple piano: main note only says it is made on the Mac; only Save as new is offered');
  if (mainUi) await A.page.click('.sp-panel [data-a="new"]');
  const queued = async (kind) => A.page.waitForFunction(async (k) => (await (await fetch('/api/jobs')).json()).find((j) => j.kind === k && j.status === 'queued') || false, { timeout: 15000 }, kind).then((h) => h.jsonValue()).catch(() => null);
  const spJob = await queued('simplepiano');
  check(spJob?.gen === true, `Save as new queued a simplepiano job for the Mac (${spJob?.id})`);
  await A.page.goto(`${base}/#/add-chords`, { waitUntil: 'networkidle0' });
  await A.page.waitForSelector('#cs-q', { timeout: 10000 });
  await A.page.type('#cs-q', 'grace');
  await A.page.keyboard.press('Enter');
  const chJob = await queued('chords');
  const waiting = await A.page.waitForFunction(() => /Waiting for the Mac/.test(document.querySelector('#cs-results')?.textContent || ''), { timeout: 10000 }).then(() => true).catch(() => false);
  check(chJob && waiting, 'Find chords queues a chords job and shows it waits for the Mac');
  await A.page.goto(`${base}/#/add-sheets`, { waitUntil: 'networkidle0' });
  await A.page.waitForSelector('#pi-go', { timeout: 10000 });
  await A.page.click('#pi-go');
  const phJob = await queued('photos');
  check(phJob?.title?.includes('SHEET'), 'Add sheet music queues a photos job for the Mac (album SHEET)');
  await A.page.evaluate(async () => { for (const j of (await (await fetch('/api/jobs')).json()).filter((x) => x.status === 'queued')) await fetch(`/api/jobs/${j.id}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); return true; });
  check(engineCalls.length === 0, `no engine feature reached the Worker (${engineCalls.join(', ')})`);

  // 4. device B (iPhone, a fresh browser = new device cookie) → one captured alert
  const before = sql("SELECT COUNT(*) AS n FROM email_log WHERE kind='new-device'")[0].n;
  const B = await open(IPHONE_UA);
  const rb = await B.page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  check(rb.status() === 200, 'second device signs in');
  await B.page.goto(`${base}/#/library`, { waitUntil: 'networkidle0' });
  const after = sql("SELECT subject, body FROM email_log WHERE kind='new-device' ORDER BY id");
  check(after.length === before + 1, `exactly one new-device alert for the second device (${before} → ${after.length})`);
  check(/iPhone · Safari/.test(after.at(-1)?.body || '') && /\/admin\/devices\?device=[0-9a-f]{32}/.test(after.at(-1)?.body || ''), 'the alert names the device and links to revoke it');
  await shot(B.page, '4-iphone');

  // 5. the admin dashboard shows both devices
  await A.page.goto(`${base}/admin`, { waitUntil: 'networkidle0' });
  const dash = await A.page.content();
  check(dash.includes('Mac · Chrome') && dash.includes('iPhone · Safari') && dash.includes(ADMIN), 'the dashboard shows who + both devices');
  await shot(A.page, '5-dashboard');
  // the R2 meter (never pay): stored GB vs the 7 GB cap, Class A / B this month vs their caps, the reset date
  const meter = await A.page.evaluate(() => {
    const cells = (sel) => [...document.querySelectorAll(`${sel} td`)].map((td) => td.textContent.trim());
    return { title: document.querySelector('#r2-meter')?.textContent || '', stored: cells('tr.r2-stored'), a: cells('tr.r2-class').slice(0, 3), b: cells('tr.r2-class:last-of-type'),
      note: document.querySelector('#r2-meter + table + p')?.textContent || '' };
  });
  const reset = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  check(/never pay/.test(meter.title) && meter.stored[2] === '7.00 GB' && meter.a[2] === '400,000' && meter.b[2] === '4,000,000'
    && Number(meter.b[1].replace(/,/g, '')) > 0 && meter.note.includes(reset), `the admin page shows the R2 meter (${JSON.stringify(meter).slice(0, 300)})`);
  await A.page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  const usage = await A.page.evaluate(async () => (await (await fetch('/api/admin/usage')).json()).devices.length);
  check(usage === 2, 'the usage API lists both devices');
  // 6. Sign out on device B: the app's local copy is wiped (Clear-Site-Data), then it is signed out
  await B.page.evaluate(() => localStorage.setItem('meowsic-e2e-private', '1'));
  await B.page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  check(await B.page.evaluate(() => [...document.querySelectorAll('a[href="/signout"]')].length > 0), 'Sign out is in the sidebar (cloud only)');
  await B.page.goto(`${base}/signout`, { waitUntil: 'networkidle0' });
  await Promise.all([B.page.waitForNavigation({ waitUntil: 'networkidle0' }), B.page.click('form[action="/signout"] button')]);
  const left = await B.page.evaluate(() => localStorage.getItem('meowsic-e2e-private'));
  const cookies = await B.ctx.cookies();
  check(left === null && !cookies.some((c) => c.name === 'CF_Authorization'), 'Sign out cleared the device (storage + sign-in cookie)');
  // 7. a sheet page over 2 MB (the Worker hashes only small pages): add.js sends each page's SHA-256 (sha256.js)
  const bigPng = noisyPng(1000, 900).toString('base64');
  const big = await A.page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'big-page.png', { type: 'image/png' });
    const form = () => { const fd = new FormData(); fd.append('files', file); fd.append('title', 'E2E big sheet'); fd.append('tags', '[]'); fd.append('last_modified', JSON.stringify([Date.now()])); return fd; };
    const bare = await fetch('/api/sheets', { method: 'POST', body: form() });
    const { filesShaHeaders } = await import('/js/sha256.js');
    const r = await fetch('/api/sheets', { method: 'POST', body: form(), headers: await filesShaHeaders([file]) });
    const body = await r.json();
    const back = r.ok ? await (await fetch(`/api/items/${body.item.id}/pages/1`)).arrayBuffer() : new ArrayBuffer(0);
    return { size: file.size, bare: bare.status, status: r.status, pages: body.item?.pages, back: back.byteLength };
  }, bigPng);
  check(big.size > 2 * 1024 * 1024 && big.bare === 428 && big.status === 201 && big.pages === 1 && big.back === big.size,
    `a ${(big.size / 1048576).toFixed(1)} MB page: 428 without its SHA-256, 201 with the app's X-Files-Sha256, the same bytes back (${JSON.stringify(big)})`);
  const addSrc = await A.page.evaluate(async () => (await (await fetch('/js/views/add.js')).text()).includes('filesShaHeaders'));
  check(addSrc, 'Add sheet music (add.js) sends the pages\' SHA-256s in the cloud');

  // 8. the admin badge: pending access requests + new devices, links to /admin; hidden on 403 / failure
  sql(`INSERT INTO access_requests(id, email, at, nonce) VALUES ('req-e2e-1', 'someone@example.com', ${Date.now()}, 'n1'), ('req-e2e-2', 'other@example.com', ${Date.now()}, 'n2')`);
  const api = await A.page.evaluate(async () => (await fetch('/api/admin/badge')).json());
  await A.page.goto(`${base}/#/library`, { waitUntil: 'networkidle0' });
  await A.page.reload({ waitUntil: 'networkidle0' });
  const badge = await A.page.waitForFunction((n) => { const a = document.getElementById('admin-badge'); return a && !a.hidden && a.textContent.includes(String(n)) ? { text: a.textContent, href: a.getAttribute('href') } : false; },
    { timeout: 10000 }, api.total).then((h) => h.jsonValue()).catch(() => null);
  check(api.requests === 2 && badge?.href === '/admin', `the admin badge shows ${api.total} new (2 requests + ${api.newDevices} new devices) and links to /admin (${JSON.stringify(badge)})`);
  await A.page.evaluate(async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); }); // the SW's fetches skip interception
  await A.page.setRequestInterception(true);
  const deny = (r) => (r.url().endsWith('/api/admin/badge') ? r.respond({ status: 403, contentType: 'application/json', body: '{"detail":"admins only"}' }) : r.continue());
  A.page.on('request', deny);
  await A.page.reload({ waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 800));
  const hidden = await A.page.evaluate(() => { const a = document.getElementById('admin-badge'); return !a || a.hidden ? true : a.outerHTML; });
  check(hidden === true, `the badge is hidden when /api/admin/badge answers 403 (${hidden})`);
  A.page.off('request', deny);
  await A.page.setRequestInterception(false);
  check(cspErrors.length === 0, `no CSP violations in the app (${cspErrors.slice(0, 2).join(' | ')})`);
}

try {
  await main();
} catch (e) {
  counts.failures++;
  console.log('  FAIL', e.message);
} finally {
  if (browser) await browser.close().catch(() => {});
  await stopGroup(worker);
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`e2e: ${counts.passes} passed, ${counts.failures} failed`);
process.exit(counts.failures ? 1 : 0);
