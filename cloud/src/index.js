// Meowsic on Cloudflare: the Worker. It serves web/ (static assets, run_worker_first so every request is checked),
// the /api the web app already uses (same paths and JSON as the Mac server), the admin pages, request access, and
// the Mac helper API. See cloud/README.md.
import { HttpError, json, now, sameOrigin } from './http.js';
import { AuthError, authenticate, isDev, isLocalHost, verifyServiceToken } from './auth.js';
import { track } from './devices.js';
import { requestPage, postRequestAccess, getDecide, postDecide, TURNSTILE_ORIGIN } from './access.js';
import * as admin from './admin.js';
import * as lib from './library.js';
import * as scores from './scores.js';
import * as files from './files.js';
import * as edit from './editsafe.js';
import * as jobs from './jobs.js';
import * as mac from './mac.js';
import * as engineApi from './engineapi.js';
import { listActivity, undo, logEvent, finalize } from './undo.js';
import { notInCloud } from './maconly.js';
import { page, esc } from './html.js';
import { prune as pruneRate, hit, add } from './rate.js';
import { d1Write, WRITE_CAPS } from './quota.js';
import { withMeter, usage as r2Usage, blocked as r2Blocked, reconcile } from './meter.js';

const ID = '([^/]+)';
const r = (method, path, fn) => [method, new RegExp(`^${path}$`), fn];
const d = decodeURIComponent;

// [method, path, (ctx) => Response]; ctx = {request, env, ctx, m (match), user}
const API = [
  r('GET', '/api/health', async ({ request, env, user }) => json({ ok: true, cloud: true, data: 'cloud', sha: env.BUILD_SHA || '', serverSha: env.BUILD_SHA || '', shell: await shellName(request, env), user: { email: user.email, admin: user.admin },
    notice: r2Blocked(await r2Usage(env)) })), // the app shows `notice` (a used-up R2 budget) at start
  r('GET', '/api/backup', ({ env }) => lib.getBackup(env)),
  r('GET', '/api/items', ({ request, env }) => lib.listItems(request, env)),
  r('POST', '/api/items', ({ request, env }) => lib.createItem(request, env)),
  r('POST', '/api/items/version', ({ request, env }) => lib.setVersions(request, env)),
  r('POST', '/api/items/trash', async ({ request, env }) => json(await lib.trash(request, env))),
  r('POST', '/api/items/restore', async ({ request, env }) => json(await lib.restore(request, env))),
  r('POST', '/api/items/purge', ({ request, env }) => lib.purge(request, env)),
  r('GET', `/api/items/${ID}`, async ({ env, m }) => json(await lib.mustItem(env, d(m[1])))),
  r('PATCH', `/api/items/${ID}`, ({ request, env, m }) => lib.patchItem(request, env, d(m[1]))),
  r('GET', `/api/items/${ID}/annotations`, ({ env, m }) => lib.allStrokes(env, d(m[1]))),
  r('GET', `/api/items/${ID}/annotations/${ID}`, ({ env, m }) => lib.getStrokes(env, d(m[1]), d(m[2]))),
  r('PUT', `/api/items/${ID}/annotations/${ID}`, ({ request, env, m }) => lib.putStrokes(request, env, d(m[1]), d(m[2]))),
  r('GET', `/api/items/${ID}/file/(.+)`, ({ request, env, m }) => files.itemFile(request, env, d(m[1]), m[2].split('/').map(d).join('/'))),
  r('GET', `/api/items/${ID}/pages/(\\d+)`, ({ request, env, m }) => files.itemPage(request, env, d(m[1]), m[2])),
  r('GET', `/api/items/${ID}/thumb/(\\d+)`, ({ request, env, m }) => files.itemThumb(request, env, d(m[1]), m[2])),
  r('GET', `/api/items/${ID}/vocal`, ({ request, env, m }) => files.itemVocal(request, env, d(m[1]))),
  r('GET', `/api/items/${ID}/musicxml`, ({ request, env, m }) => scores.getMusicXml(request, env, d(m[1]))),
  r('PUT', `/api/items/${ID}/musicxml`, ({ request, env, m }) => scores.putMusicXml(request, env, d(m[1]))),
  r('POST', `/api/items/${ID}/musicxml/revert`, ({ request, env, m }) => scores.revertMusicXml(request, env, d(m[1]))),
  r('GET', `/api/items/${ID}/simplepiano`, ({ env, m }) => engineApi.simplePianoInfo(env, d(m[1]))),
  r('GET', `/api/items/${ID}/check`, ({ env, m }) => engineApi.getCheck(env, d(m[1]))),
  r('GET', `/api/items/${ID}/editsession`, ({ env, m }) => edit.getSession(env, d(m[1]))),
  r('POST', `/api/items/${ID}/editsession`, ({ request, env, m }) => edit.startSession(request, env, d(m[1]))),
  r('POST', `/api/items/${ID}/editsession/end`, ({ request, env, m }) => edit.endSession(request, env, d(m[1]))),
  r('GET', `/api/items/${ID}/editnotes/draft`, ({ env, m }) => edit.listDrafts(env, d(m[1]))),
  r('POST', `/api/items/${ID}/editnotes/draft`, ({ request, env, m }) => edit.putDraft(request, env, d(m[1]))),
  r('DELETE', `/api/items/${ID}/editnotes/draft`, ({ request, env, m }) => edit.deleteDraft(request, env, d(m[1]))),
  r('GET', `/api/items/${ID}/editnotes/draft/${ID}`, ({ env, m }) => edit.getDraft(env, d(m[1]), d(m[2]))),
  r('POST', '/api/sheets', ({ request, env }) => files.uploadSheet(request, env)),
  r('GET', '/api/tags', ({ env }) => lib.listTags(env)),
  r('POST', '/api/tags', ({ request, env }) => lib.addTag(request, env)),
  r('POST', '/api/tags/set', ({ request, env }) => lib.setTags(request, env)),
  r('PATCH', '/api/tags/(.+)', ({ request, env, m }) => lib.renameTag(request, env, d(m[1]))),
  r('DELETE', '/api/tags/(.+)', ({ env, m }) => lib.deleteTag(env, d(m[1]))),
  r('GET', '/api/plays', ({ request, env }) => lib.listPlays(request, env)),
  r('POST', '/api/plays', ({ request, env }) => lib.logPlay(request, env)),
  r('POST', '/api/printed', ({ request, env }) => lib.markPrinted(request, env)),
  r('GET', '/api/settings', ({ env }) => lib.getSettings(env)),
  r('PUT', '/api/settings', ({ request, env }) => lib.putSettings(request, env)),
  r('GET', '/api/activity', ({ request, env }) => listActivity(request, env)),
  r('POST', '/api/activity', async ({ request, env }) => { const b = await (await import('./http.js')).readJson(request); if (!b.type) throw new HttpError(400, 'type is required'); await logEvent(env, b.type, b.title, b.detail); return json({ ok: true }, 201); }),
  r('POST', `/api/activity/${ID}/undo`, ({ request, env, m }) => undo(request, env, d(m[1]))),
  r('GET', '/api/jobs', ({ env }) => jobs.listJobs(env)),
  r('POST', '/api/jobs', ({ request, env }) => jobs.createJob(request, env)),
  r('POST', '/api/jobs/upload', ({ request, env }) => jobs.uploadJob(request, env)),
  r('GET', `/api/jobs/${ID}`, ({ env, m }) => jobs.getJob(env, d(m[1]))),
  r('POST', `/api/jobs/${ID}/cancel`, ({ env, m }) => jobs.cancelJob(env, d(m[1]))),
  r('POST', `/api/jobs/${ID}/dismiss`, ({ env, m }) => jobs.dismissJob(env, d(m[1]))),
  r('GET', '/api/feedback', ({ request, env }) => lib.listFeedback(request, env)),
  r('POST', '/api/feedback', ({ request, env }) => lib.addFeedback(request, env)),
  r('GET', `/api/feedback/${ID}`, ({ env, m }) => lib.getFeedback(env, d(m[1]))),
  r('PATCH', `/api/feedback/${ID}`, ({ request, env, m }) => lib.patchFeedback(request, env, d(m[1]))),
  r('DELETE', `/api/feedback/${ID}`, ({ env, m }) => lib.removeFeedback(env, d(m[1]))),
  r('GET', '/api/failures', ({ request, env }) => lib.listFailures(request, env)),
  r('POST', '/api/ai/autotag', ({ request, env }) => jobs.aiJob(request, env, 'autotag')),
  r('POST', '/api/ai/collections', ({ request, env }) => jobs.aiJob(request, env, 'collections')),
  r('GET', '/api/ai/status', () => json({ cloud: true, runsOn: 'mac', detail: 'The tag AI runs on the Mac: a job waits until the Mac helper takes it.' })),
  r('POST', `/api/failures/${ID}/retry`, ({ env, m }) => jobs.retryFailure(env, d(m[1]))),
  r('GET', '/api/admin/usage', ({ env, user }) => { needAdmin(user); return admin.usageJson(env); }),
  r('GET', '/api/admin/badge', ({ env, user }) => { needAdmin(user); return admin.badge(env); }),
  r('GET', '/api/admin/requests', ({ env, user }) => { needAdmin(user); return admin.requestsJson(env); }),
  r('POST', '/api/admin/requests', ({ request, env, user }) => { needAdmin(user); return admin.apiRequests(request, env, user); }),
  r('GET', '/api/admin/users', ({ env, user }) => { needAdmin(user); return admin.usersJson(env); }),
  r('POST', '/api/admin/users', ({ request, env, user }) => { needAdmin(user); return admin.apiUsers(request, env, user); }),
  r('GET', '/api/admin/devices', ({ request, env, user }) => { needAdmin(user); return admin.devicesJson(request, env); }),
  r('POST', '/api/admin/devices', ({ request, env, user }) => { needAdmin(user); return admin.apiDevices(request, env, user); }),
  r('GET', '/api/admin/mail', ({ request, env, user }) => { needAdmin(user); return admin.mailJson(request, env); }),
];

const MAC = [
  r('POST', '/api/mac/jobs/claim', ({ request, env }) => mac.claim(request, env)),
  r('GET', '/api/mac/files/(.+)', ({ request, env, m }) => mac.inputFile(request, env, m[1].split('/').map(d).join('/'))),
  r('POST', `/api/mac/jobs/${ID}/heartbeat`, ({ request, env, m }) => mac.heartbeat(request, env, d(m[1]))),
  r('PUT', `/api/mac/jobs/${ID}/files/${ID}`, ({ request, env, m }) => mac.putResult(request, env, d(m[1]), d(m[2]))),
  r('POST', `/api/mac/jobs/${ID}/done`, ({ request, env, m }) => mac.done(request, env, d(m[1]))),
  r('POST', `/api/mac/jobs/${ID}/failed`, ({ request, env, m }) => mac.failed(request, env, d(m[1]))),
];
const BACKUP = [
  r('GET', '/api/mac/backup/tables', ({ env }) => mac.backupTables(env)),
  r('GET', `/api/mac/backup/table/${ID}`, ({ request, env, m }) => mac.backupTable(request, env, d(m[1]))),
  r('GET', '/api/mac/backup/r2', ({ request, env }) => mac.backupR2List(request, env)),
  r('GET', '/api/mac/backup/meter', ({ env }) => mac.backupMeter(env)),
  r('GET', '/api/mac/backup/r2/(.+)', ({ request, env, m }) => mac.backupR2Get(request, env, m[1].split('/').map(d).join('/'))),
];

const ADMIN = [
  r('GET', '/admin', ({ env }) => admin.dashboard(env)),
  r('GET', '/admin/requests', ({ env }) => admin.requestsPage(env)),
  r('POST', '/admin/requests', ({ request, env, user }) => admin.postRequests(request, env, user)),
  r('GET', '/admin/users', ({ env }) => admin.usersPage(env)),
  r('POST', '/admin/users', ({ request, env, user }) => admin.postUsers(request, env, user)),
  r('GET', '/admin/devices', ({ request, env }) => admin.devicesPage(request, env)),
  r('POST', '/admin/devices', ({ request, env, user }) => admin.postDevices(request, env, user)),
  r('GET', '/admin/mail', ({ request, env }) => admin.mailPage(request, env)),
  r('GET', '/admin/decide', ({ request, env }) => getDecide(request, env)),
  r('POST', '/admin/decide', ({ request, env, user }) => postDecide(request, env, user)),
];

function needAdmin(user) { if (!user.admin) throw new HttpError(403, 'Admins only'); }

function match(table, method, path) {
  let pathHit = false;
  for (const [m, re, fn] of table) {
    const mm = re.exec(path);
    if (!mm) continue;
    pathHit = true;
    if (m === method || (method === 'HEAD' && m === 'GET')) return { fn, m: mm };
  }
  return pathHit ? { allow: true } : null;
}

// writes that don't change the library list (no new cache generation)
const NO_GEN = /\/(editsession(\/end)?|editnotes\/draft(\/[^/]+)?)$|^\/api\/(feedback|plays|admin)(\/|$)/;

// ---------- security headers ----------
const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'geolocation=(), payment=(), usb=(), interest-cohort=()',
};
const CSP_JSON = "default-src 'none'; frame-ancestors 'none'";
const CSP_PAGE = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const CSP_REQUEST = `default-src 'none'; script-src ${TURNSTILE_ORIGIN}; frame-src ${TURNSTILE_ORIGIN}; connect-src ${TURNSTILE_ORIGIN}; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`;
// 'wasm-unsafe-eval' only for the score engine's Web Worker and Pyodide (F11): a worker runs under its own script's
// CSP, so the app page itself never may compile WebAssembly
const WASM_SCRIPTS = /^\/(js\/engine\/|vendor\/pyodide\/)/;
const appCsp = (hashes, wasm = false) => `default-src 'self'; script-src 'self'${wasm ? " 'wasm-unsafe-eval'" : ''}${hashes.map((h) => ` '${h}'`).join('')}; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`;

let htmlHashes = { etag: null, hashes: [] };
async function inlineHashes(html, etag) {
  if (etag && htmlHashes.etag === etag && htmlHashes.hashes.length) return htmlHashes.hashes;
  const hashes = [];
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    const dg = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(m[1]));
    hashes.push('sha256-' + btoa(String.fromCharCode(...new Uint8Array(dg))));
  }
  htmlHashes = { etag, hashes };
  return hashes;
}

// What the app runs (web/js/update.js): the shell cache name from web/sw.js (e.g. meowsic-shell-v73) + BUILD_SHA (an
// optional var: `wrangler deploy --var BUILD_SHA:$(git rev-parse --short HEAD)`). /api/health says it, and index.html
// carries it in <meta name="meowsic-build">, so an open app or a Home Screen app on an older shell updates itself.
let shellCache = '';
export async function shellName(request, env) {
  if (shellCache) return shellCache;
  try {
    const r = await env.ASSETS.fetch(new Request(new URL('/sw.js', request.url)));
    shellCache = (await r.text()).match(/meowsic-shell-v\d+/)?.[0] || '';
  } catch {}
  return shellCache;
}
const stamp = async (html, request, env) => {
  const shell = await shellName(request, env);
  const v = `${shell} ${String(env.BUILD_SHA || '').replace(/[^\w.-]/g, '')}`.trim();
  return shell ? html.replace('<meta name="meowsic-build" content="">', `<meta name="meowsic-build" content="${v}">`) : html;
};

function withHeaders(res, csp, extra = {}) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries({ ...BASE_HEADERS, ...extra })) h.set(k, v);
  if (!h.has('Content-Security-Policy') && csp) h.set('Content-Security-Policy', csp);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// How long a browser may keep a static file (every request still passes the sign-in check first: run_worker_first).
// Long-lived (a year, immutable; private: never a shared cache): vendor/ (osmd, the piano samples, Pyodide in its
// versioned folder), fonts and icons, which change only under a new name or ?v=. A vendor file that must change keeps
// a new name (the app's service worker refetches its precache with cache: 'reload' anyway). The page, sw.js, the app's
// JS / CSS and the manifest: no-cache (revalidated; the service worker's shell cache is what makes launches fast).
const LONG_LIVED = /^\/(vendor\/|fonts\/|icon[\w.-]*\.(png|svg)$|[\w.-]+\.(woff2?|ttf|otf)$)/;
const IMMUTABLE = 'private, max-age=31536000, immutable';
export const cacheControlFor = (path) => (LONG_LIVED.test(path) ? IMMUTABLE : 'no-cache');

async function asset(request, env) {
  let res = await env.ASSETS.fetch(request);
  // a page answered 304 (If-None-Match) has no body: its inline scripts' hashes (the CSP) need the HTML, so ask again
  // without the condition (index.html is no-cache anyway); never a CSP without the hashes (blocked inline scripts)
  if (res.status === 304 && /text\/html/.test(res.headers.get('content-type') || '') || (res.status === 304 && /(^|\/)$|\.html$/.test(new URL(request.url).pathname))) {
    const h = new Headers(request.headers); h.delete('if-none-match'); h.delete('if-modified-since');
    res = await env.ASSETS.fetch(new Request(request.url, { method: request.method, headers: h }));
  }
  const type = res.headers.get('content-type') || '';
  const path = new URL(request.url).pathname;
  // static files: their browser-cache lifetime (errors keep what the assets said)
  if (!type.includes('text/html') && (res.status === 200 || res.status === 304)) {
    const h = new Headers(res.headers); h.set('Cache-Control', cacheControlFor(path));
    res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }
  // scripts get the app's policy too: a Web Worker (the Pyodide engine, web/js/engine/worker.js) runs under its own
  // script's CSP and needs 'wasm-unsafe-eval'; other assets get the strict one
  if (/javascript/.test(type)) return withHeaders(res, appCsp([], WASM_SCRIPTS.test(new URL(request.url).pathname)));
  if (!type.includes('text/html')) return withHeaders(res, CSP_JSON.replace("default-src 'none'", "default-src 'self'"));
  const html = await stamp(await res.text(), request, env);
  const hashes = await inlineHashes(html, res.headers.get('etag'));
  const h = new Headers(res.headers);
  h.set('Cache-Control', 'no-cache'); h.delete('Content-Length');
  return withHeaders(new Response(html, { status: res.status, headers: h }), appCsp(hashes));
}

// A removed user or a revoked device that loads a page: the app's copy on this device is wiped. Clear-Site-Data
// "cache", "cookies" (the sign-in cookies, Access's too), and an inline script for the storage: localStorage, the
// saved library (Cache Storage, IndexedDB) and the service worker. Not "storage" in the header: the app's service
// worker passes the page load through (sw.js) and Chrome then waits for ever for the worker it is told to remove
// (the reload hangs); the script does the same and also runs where Clear-Site-Data does not (older Safari).
const WIPE_JS = "(async()=>{try{localStorage.clear();sessionStorage.clear()}catch(e){}try{for(const k of await caches.keys())await caches.delete(k)}catch(e){}"
  + "try{for(const r of await navigator.serviceWorker.getRegistrations())await r.unregister()}catch(e){}"
  + "try{const n=new Set(['meowsic-saved','meowsic-editdrafts']);for(const d of (await indexedDB.databases?.())||[])n.add(d.name);for(const x of n)indexedDB.deleteDatabase(x)}catch(e){}})()";
let wipeHash = '';
async function wiped(r) {
  wipeHash ||= 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(WIPE_JS)))));
  const html = (await r.text()).replace('</main>', `</main><script>${WIPE_JS}</script>`);
  const h = new Headers(r.headers);
  h.set('Clear-Site-Data', '"cache", "cookies"'); h.set('Cache-Control', 'no-store');
  h.set('Content-Security-Policy', `${CSP_PAGE}; script-src '${wipeHash}'`);
  return new Response(html, { status: r.status, headers: h });
}

async function errorResponse(e, request) {
  const url = new URL(request.url);
  const wantsHtml = !url.pathname.startsWith('/api/') && (request.headers.get('accept') || '').includes('text/html');
  if (e instanceof AuthError) {
    if (wantsHtml) {
      const r = page('Meowsic', `<h1>Meowsic</h1><div class="card"><p>${esc(e.message)}</p><p><a href="/request-access">Request access</a></p></div>`, { status: e.status });
      return e.reason === 'revoked' ? wiped(r) : r;
    }
    return json({ detail: e.message, auth: e.reason }, e.status);
  }
  if (e instanceof HttpError) {
    if (wantsHtml) {
      const r = page('Meowsic', `<h1>${e.status}</h1><div class="card"><p>${esc(typeof e.detail === 'string' ? e.detail : e.detail?.message || 'Error')}</p></div>`, { status: e.status });
      return e.extra?.auth === 'device-revoked' ? wiped(r) : r;
    }
    return json({ detail: e.detail, ...e.extra }, e.status);
  }
  // never log bodies (lyrics, titles): only the error kind and the path shape
  console.error('meowsic-cloud error', e?.name || 'Error', String(e?.message || '').slice(0, 200), url.pathname.replace(/\/[^/]+-[a-z0-9]{7}\b/g, '/:id'));
  return json({ detail: 'Something went wrong on the server.' }, 500);
}

// Per user per day: at most WRITE_CAPS.writes writes (API writes + devices.js rows) and WRITE_CAPS.bytes uploaded
// (quota.js; keeps one account from using up the free plan's D1 writes / R2 operations for everyone).
export { WRITE_CAPS };

// Refuse before routing: a setup that still has placeholders (fail closed), dev keys off localhost, a host other than
// the configured one, and encoded path tricks (%2f, %5c, %2e%2e, backslash) on any path.
function preflight(request, env) {
  if (isDev(env) && !isLocalHost(request)) return json({ detail: 'Refused: development mode only runs on localhost.' }, 403);
  if (Object.values(env).some((v) => typeof v === 'string' && v.includes('REPLACE_'))) return json({ detail: 'Not set up yet (wrangler.toml still has REPLACE_ values).' }, 503);
  // the owner / admin email is never in the repo (public): a wrangler secret, or .dev.vars made by the test runners
  if (!/^[^@\s]+@[^@\s]+$/.test(String(env.OWNER_EMAIL || '')) || !/^[^@\s]+@[^@\s]+$/.test(String(env.ADMIN_EMAIL || ''))) return json({ detail: 'Not set up yet (OWNER_EMAIL / ADMIN_EMAIL secrets).' }, 503);
  if (!isDev(env)) {
    if (!env.PUBLIC_ORIGIN) return json({ detail: 'Not set up yet (PUBLIC_ORIGIN).' }, 503);
    if (new URL(request.url).host !== new URL(env.PUBLIC_ORIGIN).host) return json({ detail: 'Unknown host' }, 421);
  }
  const raw = request.url.replace(/^[a-z]+:\/\/[^/]*/i, '').split('?')[0];
  if (/%2f|%5c|%2e%2e|\\|%00/i.test(raw) || /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(raw)) return json({ detail: 'Bad path' }, 400);
  return null;
}

// GET /signout: a page with one button; POST: wipe this device's copy of the library (Clear-Site-Data: the app's
// localStorage, IndexedDB, Service Worker caches, cookies), then Access's own logout.
function signOut(request, env, method) {
  if (method === 'GET') return withHeaders(page('Sign out · Meowsic', `<h1>Sign out</h1><div class="card"><p>This removes Meowsic's saved copy of the
library from this device (offline copy, drafts, settings) and signs you out.</p><form method="post" action="/signout"><button class="danger">Sign out and clear this device</button></form></div>`), CSP_PAGE);
  if (method !== 'POST') return json({ detail: 'Method not allowed' }, 405);
  if (!sameOrigin(request)) throw new HttpError(403, 'Cross-site request refused');
  const to = isDev(env) ? '/request-access' : '/cdn-cgi/access/logout';
  return withHeaders(new Response(null, { status: 303, headers: { Location: to, 'Clear-Site-Data': '"cache", "cookies", "storage"', 'Cache-Control': 'no-store' } }), CSP_PAGE);
}

// CSRF (F1): every /api write must come from the app's own origin (Origin = PUBLIC_ORIGIN, or Sec-Fetch-Site:
// same-origin when a browser sends no Origin), and carry JSON, except the few routes that take another body type.
const BODY_TYPES = [
  [/^\/api\/(sheets|jobs\/upload)$/, /^multipart\/form-data\b/],
  [/^\/api\/items\/[^/]+\/musicxml$/, /^(application\/vnd\.recordare\.musicxml\+xml|application\/xml|text\/xml)\b/],
  [/^\/api\/items\/[^/]+\/editsession\/end$/, /^text\/plain\b/], // navigator.sendBeacon when the page closes
];
export function checkWrite(request, env, path) {
  const origin = request.headers.get('origin');
  const own = isDev(env) ? new URL(request.url).origin : new URL(env.PUBLIC_ORIGIN).origin;
  const ok = origin ? origin === own : request.headers.get('sec-fetch-site') === 'same-origin';
  if (!ok) throw new HttpError(403, 'Cross-site request refused');
  // a body needs a Content-Length (F2): the per-user byte cap counts it, and the runtime holds the body to it
  if (request.headers.has('transfer-encoding') || (request.body && !request.headers.has('content-length'))) throw new HttpError(411, 'Content-Length is required');
  if (!(Number(request.headers.get('content-length') || 0) > 0)) return;
  const ct = (request.headers.get('content-type') || '').toLowerCase().trim();
  if (/^application\/json\b/.test(ct)) return;
  if (BODY_TYPES.some(([p, t]) => p.test(path) && t.test(ct))) return;
  throw new HttpError(415, 'This request needs Content-Type: application/json');
}

async function writeCap(request, env, user) {
  const day = 86400_000, k = `w:${user.email}`;
  if (!(await hit(env, `${k}:n`, WRITE_CAPS.writes, day))) throw new HttpError(429, 'Too many changes today. Please try again tomorrow.');
  const len = Number(request.headers.get('content-length') || 0);
  if (len > 0 && !(await add(env, `${k}:b`, len, WRITE_CAPS.bytes, day))) throw new HttpError(429, 'Too much uploaded today. Please try again tomorrow.');
  if (/^application\/json\b/i.test(request.headers.get('content-type') || '')) await d1Write(env, user.email, len); // JSON ends in D1 (F6)
}

async function handle(request, env, ctx) {
  const pre = preflight(request, env);
  if (pre) return withHeaders(pre, CSP_JSON);
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  // open: request access (Access Bypass policy on these two paths). The page itself is static (web/request-access/,
  // served without the Worker: wrangler.toml run_worker_first); the Worker answers /request-access only where no static
  // asset is in front of it (unit tests). GET /api/request-access = the Turnstile site key, for a deploy without the
  // static web/request-access/key.json (dev; SETUP step 7).
  if (path === '/request-access') {
    if (method !== 'GET') return json({ detail: 'Method not allowed' }, 405);
    return withHeaders(requestPage(env), CSP_REQUEST);
  }
  if (path === '/api/request-access') {
    if (method === 'GET') return withHeaders(json({ siteKey: env.TURNSTILE_SITE_KEY || '' }), CSP_JSON);
    if (method !== 'POST') return json({ detail: 'Method not allowed' }, 405);
    const res = await postRequestAccess(request, env);
    return withHeaders(res, (res.headers.get('content-type') || '').includes('html') ? CSP_REQUEST : CSP_JSON);
  }

  // the Mac helper: bearer token, no Access login. Outside dev it must also have come through the /api/mac Access
  // application (Service Auth with the helper's service token): Access then adds a signed JWT, verified here
  // (auth.js verifyServiceToken: the Mac app's AUD, common_name = the service token's Client ID). A request that did
  // not pass that application (F7: e.g. a path normalised by workerd from an open path) has no such JWT and is refused
  // before the bearer token is even looked at. Dev (localhost) has no Access.
  if (path.startsWith('/api/mac/')) {
    if (!isDev(env)) await verifyServiceToken(request, env);
    const scope = await mac.macScope(request, env);
    const backup = path.startsWith('/api/mac/backup/');
    if ((backup && scope !== 'backup') || (!backup && scope !== 'jobs')) throw new HttpError(403, `This token's scope is ${scope}`);
    const hit = match(backup ? BACKUP : MAC, method, path);
    if (!hit) throw new HttpError(404, 'Not found');
    if (hit.allow) throw new HttpError(405, 'Method not allowed');
    return withHeaders(await hit.fn({ request, env, ctx, m: hit.m }), CSP_JSON);
  }

  // sign out works even for a removed user or a revoked device (it only wipes this browser), so before sign-in (F5)
  if (path === '/signout') return signOut(request, env, method);
  const isWrite = method !== 'GET' && method !== 'HEAD';
  if (isWrite && path.startsWith('/api/')) checkWrite(request, env, path);

  // everything else: Access JWT + users allowlist, then the device
  const user = await authenticate(request, env);
  const isApi = path.startsWith('/api/');
  const isAdmin = path === '/admin' || path.startsWith('/admin/');
  const navigation = request.headers.get('sec-fetch-mode') === 'navigate' || (request.headers.get('accept') || '').includes('text/html');
  // a top-level page load (not a fetch, not a frame): the only kind of request that may make a device row
  const dest = request.headers.get('sec-fetch-dest');
  const topLevel = method === 'GET' && !isApi && navigation && (dest ? dest === 'document' : true);
  let device = null;
  if (isApi || isAdmin || navigation) device = await track(request, env, ctx, user, { quiet: isApi && !isWrite, navigation: topLevel });
  const finish = (res) => { if (device?.setCookie) { const h = new Headers(res.headers); h.append('Set-Cookie', device.setCookie); return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h }); } return res; };

  if (isAdmin) {
    needAdmin(user);
    // a browser opening an admin page (a bookmark, a link in a mail): the admin screen inside the app (#/admin), with
    // the app's menu. /admin/decide (the signed one-time link) and every POST stay server pages.
    const sub = path === '/admin' ? '' : path.slice('/admin/'.length);
    if (method === 'GET' && topLevel && request.headers.get('sec-fetch-mode') === 'navigate' && ['', 'requests', 'users', 'devices', 'mail'].includes(sub)) {
      const dev = url.searchParams.get('device');
      const to = `/#/admin${sub ? '/' + sub : ''}${dev && /^[0-9a-f]{1,64}$/i.test(dev) ? `?device=${dev}` : ''}`;
      return finish(withHeaders(new Response(null, { status: 303, headers: { Location: to, 'Cache-Control': 'no-store' } }), CSP_PAGE));
    }
    const hit = match(ADMIN, method, path);
    if (!hit) throw new HttpError(404, 'Not found');
    if (hit.allow) throw new HttpError(405, 'Method not allowed');
    return finish(withHeaders(await hit.fn({ request, env, ctx, m: hit.m, user }), CSP_PAGE));
  }
  if (isApi) {
    const hit = match(API, method, path);
    if (hit?.fn) {
      if (method !== 'GET' && method !== 'HEAD') await writeCap(request, env, user);
      await edit.lockByPath(request, env, path);
      const res = await hit.fn({ request, env, ctx, m: hit.m, user });
      if (method !== 'GET' && method !== 'HEAD' && res.status < 400 && !NO_GEN.test(path)) await lib.bumpGen(env);
      return finish(withHeaders(res, CSP_JSON));
    }
    const other = notInCloud(method, path);
    if (other) return finish(withHeaders(other, CSP_JSON));
    if (hit?.allow) throw new HttpError(405, 'Method not allowed');
    throw new HttpError(404, 'Not found');
  }
  return finish(await asset(request, env));
}

// ---------- cron (daily): prune and finalize ----------
export async function daily(env) {
  const t = now();
  const DAY = 86400_000;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM visits WHERE last < ?').bind(t - 90 * DAY),
    env.DB.prepare('DELETE FROM email_log WHERE at < ?').bind(t - 90 * DAY),
    env.DB.prepare('DELETE FROM r2_gone WHERE at < ?').bind(t - DAY),
    env.DB.prepare('DELETE FROM edit_session WHERE beat_at < ?').bind(t - DAY),
    env.DB.prepare("UPDATE access_requests SET status='expired', nonce='' WHERE status='pending' AND at < ?").bind(t - 30 * DAY),
    env.DB.prepare(`UPDATE job SET status='failed', done_at=?1, lease_until=NULL, log=json_insert(log, '$[#]', json_object('t', ?1, 'msg', 'Failed: the Mac stopped working on it ${3} times'))
      WHERE status='running' AND lease_until < ?1 AND attempts >= 3`).bind(t),
  ]);
  await pruneRate(env);
  const old = (await env.DB.prepare('SELECT item_id, session FROM edit_draft WHERE saved_at < ?').bind(t - 30 * DAY).all()).results;
  for (const x of old) { await env.FILES.delete(`drafts/${x.item_id}/${x.session}.musicxml`); await env.DB.prepare('DELETE FROM edit_draft WHERE item_id=? AND session=?').bind(x.item_id, x.session).run(); }
  const ended = (await env.DB.prepare("SELECT id FROM job WHERE status IN ('done','failed','cancelled') AND done_at BETWEEN ? AND ?").bind(t - 10 * DAY, t - 3 * DAY).all()).results;
  for (const j of ended) await lib.deletePrefix(env, `jobs/${j.id}/`);
  await finalize(env);
  try { await reconcile(env); } catch (e) { console.error('meowsic-cloud reconcile', e?.name || 'Error', String(e?.message || '').slice(0, 200)); }
}

export default {
  async fetch(request, rawEnv, ctx) {
    // R2 only through the meter (src/meter.js): every call counted, refused past the caps
    const { env, meter } = withMeter(rawEnv);
    try { return await handle(request, env, ctx); }
    catch (e) { return withHeaders(await errorResponse(e, request), CSP_JSON.replace("'none'; frame", "'none'; style-src 'unsafe-inline'; frame")); }
    finally { try { await meter.settle(); } catch {} }
  },
  async scheduled(event, rawEnv, ctx) {
    const { env, meter } = withMeter(rawEnv);
    ctx.waitUntil(daily(env).finally(() => meter.settle().catch(() => {})));
  },
};
