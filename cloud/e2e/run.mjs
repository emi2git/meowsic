// End-to-end: headless Chrome against `wrangler dev --env dev --local` (local D1 / R2 in a temp folder, web/ served
// as assets). Synthetic data only. Steps: sign in with a test JWT (dev cookie CF_Authorization) → library loads in
// "server" mode against the Worker → upload a generated sheet image → open it → make a score, save a MusicXML
// change with If-Match (and see a stale save get 412) → open the score → a second device (iPhone) triggers exactly
// one captured new-device alert → the admin dashboard shows both devices. Everything is cleaned up at the end.
//   cd cloud && npm run e2e        (SHOTS=<dir> keeps screenshots)
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { randomFillSync } from 'node:crypto';
import puppeteer from 'puppeteer-core';
import { CLOUD, CHROME, ADMIN, MAC_UA, IPHONE_UA, counts, check, freePort, devVars, freshD1, jwt, makePng, XML, wrangler, startWorker, stopGroup } from './lib.mjs';

const cspErrors = [];
const document_has_old_badge = (html) => html.includes('id="admin-badge"');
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
    page.on('console', (m) => { if (/Content Security Policy/i.test(m.text()) && !/^\/admin(\/|$)/.test(new URL(page.url()).pathname)) cspErrors.push(m.text().slice(0, 160)); });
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
    // the static key file (web/request-access/key.json, git-ignored, made at setup) wins over the Worker's dev key
    const keyFile = join(CLOUD, '..', 'web', 'request-access', 'key.json');
    const wantKey = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, 'utf8')).siteKey : '1x00000000000000000000AA';
    check(await page.$eval('#turnstile', (e) => e.dataset.key) === wantKey, `Chrome: the widget is rendered with the site key (${existsSync(keyFile) ? 'key.json' : 'from the Worker'})`);
    await page.type('input[name=email]', 'asker@example.com');
    let navigated = false;
    page.once('framenavigated', (f) => { if (f === page.mainFrame()) navigated = true; });
    await page.click('button[type=submit]');
    const said = await page.waitForFunction(() => document.getElementById('ra-msg')?.textContent || false, { timeout: 10000 }).then((h) => h.jsonValue()).catch(() => '');
    check(said.includes('If this address can be invited') && !navigated, 'Chrome: the form is sent with fetch and the uniform reply shows on the page (a refresh sends nothing again)');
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
  // Play: the iOS unlock clip (audio.js mediaUnlock) is a blob: URL; a data: clip is refused by media-src (silent iOS)
  await A.page.evaluate(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`)); });
  await A.page.click('#sc-play');
  await new Promise((r) => setTimeout(r, 1500));
  const playCsp = await A.page.evaluate(() => { const v = window.__csp; document.querySelector('#sc-play')?.click(); return v; });
  const cspBefore = cspErrors.length;
  const control = await A.page.evaluate(async () => { const n = window.__csp.length; new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=').play().catch(() => {}); await new Promise((r) => setTimeout(r, 500)); return window.__csp.length - n; });
  await new Promise((r) => setTimeout(r, 200));
  cspErrors.splice(cspBefore); // the control's own (expected) violation
  check(playCsp.length === 0 && control === 1, `Play: no CSP violation (${playCsp.join(', ') || 'none'}; a data: clip would be refused: ${control})`);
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
  // another device has Edit notes open on this score (a live session with a draft): "being edited on another device",
  // never the Restore / Discard sheet
  await A.page.evaluate(async (id) => {
    const h = { 'Content-Type': 'application/json' };
    await fetch(`/api/items/${id}/editsession`, { method: 'POST', headers: h, body: JSON.stringify({ session: 'other-device-1' }) });
    await fetch(`/api/items/${id}/editnotes/draft`, { method: 'POST', headers: h, body: JSON.stringify({ session: 'other-device-1', ops: [{ op: 'pitch', refs: ['x'], by: 1 }], n: 1 }) });
  }, sc.id);
  await A.page.goto(`${base}/#/item/${sc.id}`, { waitUntil: 'networkidle0' });
  await A.page.waitForFunction(() => document.querySelectorAll('#osmd svg').length > 0, { timeout: 20000 }).catch(() => {});
  await A.page.evaluate(() => document.querySelector('.save-note')?.remove()); // the Save's note from before
  await A.page.click('#sc-edit');
  const other = await A.page.waitForFunction(() => { const t = document.querySelector('.save-note')?.textContent || ''; return /another device/.test(t) ? t : false; }, { timeout: 90000 }).then((h) => h.jsonValue()).catch(() => '');
  const restoreSheet = await A.page.evaluate(() => !!document.querySelector('.np-restore'));
  check(/being edited on another device \(since \d\d:\d\d\)/.test(other) && !restoreSheet && !(await A.page.$('.notes-panel')), `Edit notes: another device's open editor is "being edited on another device" (${other.slice(0, 90)})`);
  const locked = await A.page.evaluate(async (id) => (await (await fetch(`/api/items/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"title":"x"}' })).json()).detail, sc.id);
  check(/opened (just now|\d+ min ago)/.test(locked) && !/UTC/.test(locked), `the 423 text gives no UTC time (${locked.slice(0, 70)})`);
  await A.page.evaluate(async (id) => {
    await fetch(`/api/items/${id}/editsession/end`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session: 'other-device-1' }) });
    await fetch(`/api/items/${id}/editnotes/draft`, { method: 'DELETE' });
    document.querySelector('.save-note')?.remove();
  }, sc.id);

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

  // 5. the admin screen: a browser opening /admin lands inside the app (#/admin), the side menu stays, Admin is on
  await A.page.goto(`${base}/admin`, { waitUntil: 'networkidle0' });
  await A.page.waitForSelector('#adm-body .adm-table', { timeout: 10000 });
  const inApp = await A.page.evaluate(() => ({ hash: location.hash, path: location.pathname, side: getComputedStyle(document.getElementById('side')).display !== 'none' && document.getElementById('side').getBoundingClientRect().width > 100,
    on: document.querySelector('#side a.nav.on')?.id, tags: !!document.querySelector('#side a[href="#/tags"]'), stats: !!document.querySelector('#side a[href="#/stats"]'), h1: document.querySelector('#main .top h1')?.textContent,
    tabs: [...document.querySelectorAll('.adm-tabs button')].map((b) => b.textContent) }));
  check(inApp.path === '/' && inApp.hash === '#/admin' && inApp.side && inApp.on === 'side-admin' && inApp.tags && inApp.stats && inApp.h1 === 'Admin'
    && inApp.tabs.join() === 'Usage,Requests,Users,Devices,Mail', `/admin opens the Admin screen inside the app, the side menu visible with Admin on (${JSON.stringify(inApp)})`);
  const dash = await A.page.$eval('#adm-body', (e) => e.textContent);
  check(dash.includes('Mac · Chrome') && dash.includes('iPhone · Safari') && dash.includes(ADMIN), 'the dashboard shows who + both devices');
  const look = await A.page.evaluate(() => { const c = document.querySelector('#adm-body .card'); const cs = getComputedStyle(c); const ref = getComputedStyle(document.body); return { font: cs.fontFamily === ref.fontFamily, radius: cs.borderRadius, bg: cs.backgroundColor }; });
  check(look.font && look.radius === '18px', `the admin cards use the app's font and cards (${JSON.stringify(look)})`);
  await shot(A.page, '5-dashboard');
  // the R2 meter (never pay): stored GB vs the 7 GB cap, Class A / B this month vs their caps, the reset date
  const meter = await A.page.evaluate(() => {
    const cells = (sel) => [...document.querySelectorAll(`${sel} td`)].map((td) => td.textContent.trim());
    return { title: document.querySelector('#r2-meter')?.textContent || '', stored: cells('tr.r2-stored'), a: cells('tr.r2-class').slice(0, 3), b: cells('tr.r2-class:last-of-type'),
      note: document.querySelector('#r2-note')?.textContent || '' };
  });
  const reset = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  check(/never pay/.test(meter.title) && meter.stored[2] === '7.00 GB' && meter.a[2] === '400,000' && meter.b[2] === '4,000,000'
    && Number(meter.b[1].replace(/,/g, '')) > 0 && meter.note.includes(reset), `the admin page shows the R2 meter (${JSON.stringify(meter).slice(0, 300)})`);
  // every tab inside the app; dark theme follows the app
  for (const [tab, sel, want] of [['users', '#adm-add', ADMIN], ['devices', '.adm-table', 'iPhone · Safari'], ['mail', '.adm-mail, #adm-body .card', 'new device for']]) {
    await A.page.click(`.adm-tabs button[data-tab="${tab}"]`);
    const ok = await A.page.waitForFunction((t, s, w) => location.hash === `#/admin/${t}` && document.querySelector(`#adm-body ${s.split(', ')[0]}`) && document.getElementById('adm-body').textContent.includes(w) && !!document.querySelector('#side-admin.on'),
      { timeout: 10000 }, tab, sel, want).then(() => true).catch(() => false);
    check(ok, `Admin → ${tab}: loads inside the app, side menu still on Admin`);
  }
  await A.page.evaluate(() => { localStorage.setItem('meowsic-theme', 'dark'); document.documentElement.dataset.theme = 'dark'; });
  const darkBg = await A.page.$eval('#adm-body .card', (e) => getComputedStyle(e).backgroundColor);
  check(darkBg === 'rgb(34, 39, 47)', `the admin screen follows the dark theme (${darkBg})`);
  await A.page.evaluate(() => { localStorage.setItem('meowsic-theme', 'light'); document.documentElement.dataset.theme = 'light'; });
  // the alert's link (/admin/devices?device=…) opens the Devices tab with that device highlighted
  const devId = /\/admin\/devices\?device=([0-9a-f]{32})/.exec(after.at(-1)?.body || '')?.[1];
  await A.page.goto(`${base}/admin/devices?device=${devId}`, { waitUntil: 'networkidle0' });
  const hi = await A.page.waitForFunction(() => document.querySelector('#adm-body tr.hi')?.textContent || false, { timeout: 10000 }).then((h) => h.jsonValue()).catch(() => '');
  check(/iPhone · Safari/.test(hi), "the alert's device link opens Admin → Devices with that device highlighted");
  await A.page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  const usage = await A.page.evaluate(async () => (await (await fetch('/api/admin/usage')).json()).devices.length);
  check(usage === 2, 'the usage API lists both devices');
  // 6. Sign out on device B: the app's local copy is wiped (Clear-Site-Data), then it is signed out
  await B.page.evaluate(() => localStorage.setItem('meowsic-e2e-private', '1'));
  await B.page.goto(`${base}/`, { waitUntil: 'networkidle0' });
  check(await B.page.evaluate(() => !!document.querySelector('#side a#side-signout.nav[href="/signout"]')), 'Sign out is a side menu entry (cloud only)');
  // on the iPhone (tab bar): More → Account → Sign out; the in-app confirm, then the POST /signout
  await B.page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await B.page.reload({ waitUntil: 'networkidle0' });
  await B.page.click('#tab-more');
  const moreB = await B.page.$$eval('.menu button span, .menu .mhead', (e) => e.map((x) => x.textContent));
  check(moreB.includes('Account') && moreB.includes('Sign out') && moreB.some((t) => /^Admin/.test(t)), `iPhone (an admin): More menu has Account → Admin, Sign out (${moreB.join(', ')})`);
  const so = await B.page.evaluateHandle(() => [...document.querySelectorAll('.menu button')].find((b) => b.textContent.includes('Sign out')));
  await so.click();
  await B.page.waitForSelector('.modal [data-ok]', { timeout: 5000 });
  await Promise.all([B.page.waitForNavigation({ waitUntil: 'networkidle0' }), B.page.click('.modal [data-ok]')]);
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
  const badge = await A.page.waitForFunction((n) => { const a = document.getElementById('side-admin'); const i = a?.querySelector('i'); return i && !i.hidden && i.textContent.includes(String(n)) ? { text: a.textContent.trim(), href: a.getAttribute('href'), cls: a.className } : false; },
    { timeout: 10000 }, api.total).then((h) => h.jsonValue()).catch(() => null);
  check(api.requests === 2 && badge?.href === '#/admin' && /\bnav\b/.test(badge.cls) && !document_has_old_badge(await A.page.content()), `the side menu's Admin entry shows ${api.total} new (2 requests + ${api.newDevices} new devices), a normal menu entry to #/admin (${JSON.stringify(badge)})`);
  // Requests inside the app: Approve shows the invite + the Access step; Reject asks first
  await A.page.click('#side-admin');
  await A.page.waitForSelector('.adm-tabs', { timeout: 10000 });
  await A.page.click('.adm-tabs button[data-tab="requests"]');
  await A.page.waitForSelector('button[data-req="req-e2e-1"][data-action="approve"]', { timeout: 10000 });
  // the admin screen at iPad and iPhone widths (screenshots for a person to look at)
  const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const sizes = [['ipad', IPAD_UA, { width: 820, height: 1180, isMobile: true, hasTouch: true }], ['iphone', IPHONE_UA, { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }]];
  for (const [name, ua, vp] of sizes) {
    const P = await A.ctx.newPage();
    await P.setUserAgent(ua); await P.setViewport(vp);
    for (const tab of ['', 'requests', 'devices']) {
      await P.goto(`${base}/#/admin${tab ? '/' + tab : ''}`, { waitUntil: 'networkidle0' });
      await P.waitForSelector('#adm-body .card', { timeout: 10000 });
      const lay = await P.evaluate(() => ({ over: document.documentElement.scrollWidth - innerWidth, side: getComputedStyle(document.getElementById('side')).display !== 'none', tab: getComputedStyle(document.getElementById('tabbar')).display !== 'none', main: document.getElementById('main').getBoundingClientRect().width }));
      if (!tab) check(lay.over <= 0 && (name === 'iphone' ? lay.tab : lay.side), `Admin at ${name} width: no page overflow, the app's ${name === 'iphone' ? 'tab bar' : 'side menu'} stays (${JSON.stringify(lay)})`);
      await shot(P, `8-admin-${name}${tab ? '-' + tab : ''}`);
      if (process.env.ADMIN_SHOTS) await P.screenshot({ path: join(process.env.ADMIN_SHOTS, `admin-${name}${tab ? '-' + tab : ''}.png`), fullPage: false });
    }
    if (name === 'iphone') {
      await P.click('#tab-more');
      const more = await P.$$eval('.menu button span, .menu .mhead', (e) => e.map((x) => x.textContent));
      check(more.some((t) => /^Admin/.test(t)) && more.includes('Sign out'), `iPhone More menu: Admin + Sign out (${more.join(', ')})`);
      if (process.env.ADMIN_SHOTS) await P.screenshot({ path: join(process.env.ADMIN_SHOTS, 'admin-iphone-more-menu.png') });
    }
    await P.close();
  }
  await A.page.click('button[data-req="req-e2e-1"][data-action="approve"]');
  const inv = await A.page.waitForFunction(() => document.querySelector('#adm-invite')?.textContent || false, { timeout: 10000 }).then((h) => h.jsonValue()).catch(() => '');
  check(inv.includes('someone@example.com') && sql("SELECT status FROM users WHERE email='someone@example.com'")[0]?.status === 'active', 'Admin → Requests → Approve: the user is let in and the invite to send is shown');
  await A.page.click('.modal [data-close]');
  await A.page.waitForSelector('button[data-req="req-e2e-2"][data-action="reject"]', { timeout: 10000 });
  await A.page.click('button[data-req="req-e2e-2"][data-action="reject"]');
  await A.page.waitForSelector('.modal [data-ok]', { timeout: 5000 });
  await A.page.click('.modal [data-ok]');
  const rej = await A.page.waitForFunction(() => !document.querySelector('button[data-req="req-e2e-2"]') || false, { timeout: 10000 }).then(() => true).catch(() => false);
  check(rej && sql("SELECT status FROM access_requests WHERE id='req-e2e-2'")[0]?.status === 'rejected', 'Admin → Requests → Reject (after the in-app confirm)');
  await A.page.evaluate(async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); }); // the SW's fetches skip interception
  await A.page.setRequestInterception(true);
  const deny = (r) => (r.url().endsWith('/api/admin/badge') ? r.respond({ status: 403, contentType: 'application/json', body: '{"detail":"admins only"}' }) : r.continue());
  A.page.on('request', deny);
  await A.page.reload({ waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 800));
  const hidden = await A.page.evaluate(() => { const i = document.querySelector('#side-admin i'); return !i || i.hidden ? true : i.outerHTML; });
  check(hidden === true, `the Admin entry's count is hidden when /api/admin/badge answers 403 (${hidden})`);
  A.page.off('request', deny);
  await A.page.setRequestInterception(false);

  // 9. a normal user (not admin): no /api/admin/badge call; the Mac-only screens say "needs the Mac app"; no Import
  // backup, Clean up now or Keyboard; the cloud wording (not "the Mac")
  sql("INSERT OR IGNORE INTO users(email, role, status, created_at, note) VALUES ('member@example.com', 'user', 'active', 0, 'e2e')");
  const memberCtx = await browser.createBrowserContext();
  const M = await memberCtx.newPage();
  await M.setUserAgent(MAC_UA); await M.setViewport({ width: 1200, height: 860 });
  await memberCtx.setCookie({ name: 'CF_Authorization', value: jwt('member@example.com'), domain: 'localhost', path: '/', httpOnly: true });
  M.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspErrors.push(m.text().slice(0, 160)); });
  const asked = [];
  M.on('request', (q) => { if (q.url().includes('/api/admin/')) asked.push(q.url()); });
  await M.goto(`${base}/#/library`, { waitUntil: 'networkidle0' });
  await new Promise((r) => setTimeout(r, 600));
  const ui = await M.evaluate(() => ({ kb: !!document.querySelector('#side a[href="#/beta/keyboard"]'), badge: !!document.getElementById('admin-badge') || !!document.getElementById('side-admin') || !!document.querySelector('#side a[href="#/admin"]'), signout: !!document.getElementById('side-signout') }));
  await M.goto(`${base}/#/admin`, { waitUntil: 'networkidle0' });
  const memberAdmin = await M.evaluate(() => document.getElementById('adm-body')?.textContent || '');
  await M.goto(`${base}/#/settings`, { waitUntil: 'networkidle0' });
  const st = await M.evaluate(() => ({ head: document.querySelector('.settings .card h2')?.textContent.trim(), imp: !!document.querySelector('#st-import'), text: document.querySelector('.settings')?.textContent || '' }));
  await M.goto(`${base}/#/manage`, { waitUntil: 'networkidle0' });
  const mg = await M.evaluate(() => ({ msg: document.querySelector('#mg-maconly')?.textContent || '', cards: [...document.querySelectorAll('.mg-card h2')].map((h) => h.textContent) }));
  await M.goto(`${base}/#/manage/pages`, { waitUntil: 'networkidle0' });
  const fix = await M.evaluate(() => document.querySelector('#mg-maconly')?.textContent || '');
  await M.goto(`${base}/#/activity`, { waitUntil: 'networkidle0' });
  const clean = await M.evaluate(() => !!document.querySelector('#ac-clean'));
  check(asked.length === 0 && !ui.badge, `a normal user: no Admin entry, never calls /api/admin (${asked.length})`);
  check(ui.signout && /Admins only/.test(memberAdmin), `a normal user: Sign out in the side menu; #/admin says Admins only (${memberAdmin.slice(0, 60)})`);
  const memberDirect = await M.evaluate(async () => (await fetch('/api/admin/users')).status);
  check(memberDirect === 403, `a normal user calling /api/admin/users directly: 403 (${memberDirect})`);
  check(!ui.kb && st.head === 'Cloud connection' && !st.imp && !/Mac connection/.test(st.text) && !clean, `cloud: no Keyboard, Import backup or Clean up now; Settings says "Cloud connection" (${JSON.stringify({ ...st, text: undefined, clean })})`);
  check(/need the Mac app/.test(mg.msg) && mg.cards.join() === 'Trash' && /need the Mac app/.test(fix), `cloud: Manage library says what needs the Mac app, only Trash is offered (${mg.cards.join()})`);
  // 10. Add sheet music in the cloud: photos only; a sheet already in the library says why ("Added 0 sheets" never
  // hides it, a 409 detail object is its message); storage full: one period
  const pngPath = join(tmp, 'dup.png'); writeFileSync(pngPath, makePng());
  const addOne = async () => {
    await M.goto(`${base}/#/add-sheets`, { waitUntil: 'networkidle0' });
    const inp = await M.waitForSelector('#files', { timeout: 10000 });
    const accept = await M.$eval('#files', (e) => e.accept);
    await inp.uploadFile(pngPath);
    await M.waitForFunction(() => { const b = document.querySelector('#rv-add'); return b && !b.disabled; }, { timeout: 10000 });
    await M.click('#rv-add');
    const t = await M.waitForFunction(() => { const e = document.querySelector('#toast'); return e && !e.hidden && /Added|Not added|Nothing/.test(e.textContent) ? e.textContent : false; }, { timeout: 15000 }).then((h) => h.jsonValue()).catch(() => '');
    return { accept, t };
  };
  const dup = await addOne();
  check(dup.accept === 'image/*' && /^Not added — Dup: These pages are already in the library\.$/.test(dup.t), `Add sheet music: images only; a page already in the library says so (${JSON.stringify(dup)})`);
  const had = sql('SELECT bytes FROM r2_stored WHERE id=1')[0].bytes;
  sql('UPDATE r2_stored SET bytes=7000000000 WHERE id=1');
  writeFileSync(pngPath, makePng(240, 320, 37));
  const full = await addOne();
  sql(`UPDATE r2_stored SET bytes=${had} WHERE id=1`);
  check(/^Not added — Dup: Meowsic's file storage is full .*ask the admin\.$/.test(full.t) && !/\.\./.test(full.t), `storage full: the 507 text, one period (${full.t})`);
  // 11. a used-up read budget at start: the notice shows (it was sent before app.js listened)
  const month = new Date().toISOString().slice(0, 7);
  const usedB = sql(`SELECT class_b FROM r2_usage WHERE month='${month}'`)[0]?.class_b ?? 0;
  sql(`INSERT INTO r2_usage(month, class_a, class_b) VALUES ('${month}', 0, 4000000) ON CONFLICT(month) DO UPDATE SET class_b=4000000`);
  await M.goto(`${base}/#/library`, { waitUntil: 'networkidle0' });
  await M.reload({ waitUntil: 'domcontentloaded' }); // a fresh start (a hash change alone would not reload)
  const notice = await M.waitForFunction(() => { const e = document.querySelector('#toast'); return e && !e.hidden && /budget of file reads/.test(e.textContent) ? e.textContent : false; }, { timeout: 10000 }).then((h) => h.jsonValue()).catch(() => '');
  sql(`UPDATE r2_usage SET class_b=${usedB} WHERE month='${month}'`);
  check(!!notice, `the read budget at its cap: the start notice shows (${notice.slice(0, 60)})`);
  // 12. the member is removed: the open app says "Access removed"; a reload (through the app's service worker) shows
  // the 403 at once and the device is wiped (storage, saved library, service worker, sign-in cookie)
  await M.waitForFunction(() => navigator.serviceWorker.controller, { timeout: 15000 }).catch(() => {});
  if (!(await M.evaluate(() => !!navigator.serviceWorker.controller))) await M.reload({ waitUntil: 'networkidle0' });
  await M.goto(`${base}/#/item/${sc.id}`, { waitUntil: 'networkidle0' });
  await M.waitForFunction(() => document.querySelectorAll('#osmd svg').length > 0, { timeout: 20000 }).catch(() => {});
  const had2 = await M.evaluate(async () => ({ ctl: !!navigator.serviceWorker.controller, caches: (await caches.keys()).length, ls: localStorage.length }));
  sql("UPDATE users SET status='revoked' WHERE email='member@example.com'");
  await M.evaluate(async () => { location.hash = '#/library'; await (await import('/js/store.js')).store.resync(); });
  const banner = await M.waitForFunction(() => { const b = document.getElementById('conn-banner'); return b && !b.hidden ? b.textContent : false; }, { timeout: 5000 }).then((h) => h.jsonValue()).catch(() => '');
  check(/^Access removed — Access for this account was removed\.Reload$/.test(banner), `the open app says access was removed (${banner})`);
  const t0 = Date.now();
  const rr = await M.reload({ waitUntil: 'load', timeout: 15000 }).catch(() => null);
  await new Promise((r) => setTimeout(r, 1500));
  const gone = await M.evaluate(async () => ({ text: document.body.innerText, caches: (await caches.keys()).length, ls: localStorage.length, sw: (await navigator.serviceWorker.getRegistrations()).length })).catch(() => null);
  const ck = (await memberCtx.cookies()).map((c) => c.name);
  check(had2.ctl && had2.caches > 0 && had2.ls > 0 && rr?.status() === 403 && Date.now() - t0 < 10000 && /Access for this account was removed/.test(gone?.text || '')
    && gone.caches === 0 && gone.ls === 0 && gone.sw === 0 && !ck.includes('CF_Authorization'), `a revoked user's reload: the 403 page at once, the device wiped (${JSON.stringify({ before: had2, status: rr?.status(), ms: Date.now() - t0, ...gone, text: undefined, cookies: ck })})`);
  await memberCtx.close();
  // 13. self-update: the page carries the shell /api/health says; a page on an older shell reloads itself once
  await A.page.goto(`${base}/#/library`, { waitUntil: 'networkidle0' });
  await A.page.reload({ waitUntil: 'networkidle0' });
  const upd = await A.page.evaluate(async () => {
    const h = await (await fetch('/api/health')).json();
    const u = await import('/js/update.js');
    const same = { meta: document.querySelector('meta[name="meowsic-build"]').content, shell: h.shell, build: { ...u.build } };
    u.build.shell = 'meowsic-shell-v1'; // as if this page were an old Home Screen copy
    sessionStorage.removeItem('meowsic-reloaded-for');
    u.check();
    return same;
  });
  const reloaded = await A.page.waitForFunction(() => window.__meowsicReloading !== true && sessionStorage.getItem('meowsic-reloaded-for'), { timeout: 20000 }).then((h) => h.jsonValue()).catch(() => null);
  check(/^meowsic-shell-v\d+$/.test(upd.shell) && upd.meta === upd.shell && upd.build.shell === upd.shell && reloaded?.startsWith(upd.shell),
    `self-update: index.html says ${upd.meta}, health ${upd.shell}; an older page reloads for it (${reloaded})`);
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
