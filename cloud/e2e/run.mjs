// End-to-end: headless Chrome against `wrangler dev --env dev --local` (local D1 / R2 in a temp folder, web/ served
// as assets). Synthetic data only. Steps: sign in with a test JWT (dev cookie CF_Authorization) → library loads in
// "server" mode against the Worker → upload a generated sheet image → open it → make a score, save a MusicXML
// change with If-Match (and see a stale save get 412) → open the score → a second device (iPhone) triggers exactly
// one captured new-device alert → the admin dashboard shows both devices. Everything is cleaned up at the end.
//   cd cloud && npm run e2e        (SHOTS=<dir> keeps screenshots)
import { spawn, execFileSync } from 'node:child_process';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import zlib from 'node:zlib';
import puppeteer from 'puppeteer-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLOUD = join(HERE, '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ADMIN = 'admin@example.com';
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

let failures = 0, passes = 0;
const cspErrors = [];
const check = (ok, what) => { if (ok) { passes++; console.log(`  ok   ${what}`); } else { failures++; console.log(`  FAIL ${what}`); } };

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// ---------- test key + JWT (like Access) ----------
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'e2e-key', alg: 'RS256', use: 'sig' }] });
const b64u = (b) => Buffer.from(b).toString('base64url');
function jwt(email) {
  const t = Math.floor(Date.now() / 1000);
  const body = `${b64u(JSON.stringify({ alg: 'RS256', kid: 'e2e-key', typ: 'JWT' }))}.${b64u(JSON.stringify({ aud: ['meowsic-dev-aud'], iss: 'https://meowsic-dev.local', email, iat: t, nbf: t, exp: t + 3600 }))}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey).toString('base64url')}`;
}

// ---------- a synthetic sheet image (PNG with stripes, no real music) ----------
function makePng(w = 240, h = 320) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const v = (y % 40 < 2) ? 30 : 250; raw.fill(v, y * (w * 3 + 1) + 1 + x * 3, y * (w * 3 + 1) + 4 + x * 3); } }
  const crc = (buf) => { let c, crcT = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c >>> 0; } let x = 0xffffffff; for (const b of buf) x = crcT[(x ^ b) & 255] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const XML = (step) => `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="3.1"><work><work-title>E2E tune</work-title></work><part-list><score-part id="P1"><part-name>Music</part-name></score-part></part-list><part id="P1"><measure number="1"><attributes><divisions>1</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes><note><pitch><step>${step}</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure></part></score-partwise>`;

const tmp = mkdtempSync(join(tmpdir(), 'meowsic-cf-e2e-'));
const envFile = join(tmp, 'dev.env');
writeFileSync(envFile, `DEV_JWKS='${jwks}'\n`);
let wrangler = null, browser = null;
const sh = (args) => execFileSync('npx', ['wrangler', ...args], { cwd: CLOUD, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sql = (q) => JSON.parse(sh(['d1', 'execute', 'DB', '--local', '--env', 'dev', '--persist-to', tmp, '--json', '--command', q]))[0].results;

async function main() {
  const port = await freePort();
  if (port === 5180) throw new Error('refusing the live port');
  const base = `http://localhost:${port}`;
  console.log(`e2e: wrangler dev on ${base}, state in ${tmp}`);
  sh(['d1', 'migrations', 'apply', 'DB', '--local', '--env', 'dev', '--persist-to', tmp]);
  wrangler = spawn('npx', ['wrangler', 'dev', '--env', 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', tmp, '--env-file', envFile, '--show-interactive-dev-session=false', '--log-level', 'warn'],
    { cwd: CLOUD, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let out = '';
  wrangler.stdout.on('data', (d) => { out += d; }); wrangler.stderr.on('data', (d) => { out += d; });
  for (let i = 0; ; i++) {
    try { const r = await fetch(`${base}/request-access`); if (r.status === 200) break; } catch {}
    if (i > 120) throw new Error('wrangler dev did not start:\n' + out.slice(-2000));
    await new Promise((r) => setTimeout(r, 500));
  }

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
  check(cspErrors.length === 0, `no CSP violations in the app (${cspErrors.slice(0, 2).join(' | ')})`);
}

try {
  await main();
} catch (e) {
  failures++;
  console.log('  FAIL', e.message);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (wrangler) { try { process.kill(-wrangler.pid, 'SIGTERM'); } catch {} await new Promise((r) => setTimeout(r, 800)); try { process.kill(-wrangler.pid, 'SIGKILL'); } catch {} }
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`e2e: ${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
