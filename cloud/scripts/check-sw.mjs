// web/sw.js API caching rules, run in a fake Service Worker scope (node:vm; no browser needed). npm test runs it.
//   - /api/admin/* and /api/me: never saved, never answered from a saved copy (the browser fetches them itself)
//   - a saved API answer is served only on a real network failure (offline, or a TypeError without a redirect)
//   - 401 / 403 / a redirect that leaves the origin (expired Access session): the saved copies are wiped
//   - a page load: the saved shell first (cache first); a 401 / 403 / login redirect on the check wipes shell + data
//   - app files: cache first from the shell
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'sw.js'), 'utf8');
const ORIGIN = 'https://meowsic.example.com';
let fails = 0, passes = 0;
const check = (ok, what) => { if (ok) passes++; else { fails++; console.log(`  FAIL ${what}`); } };

function scope() {
  const stores = new Map();
  class FakeCache {
    constructor() { this.m = new Map(); }
    async put(k, r) { this.m.set(typeof k === 'string' ? k : k.url, r); }
    async match(k, o = {}) { const u = typeof k === 'string' ? k : k.url; const cl = (r) => r?.clone?.() ?? r; if (!o.ignoreSearch) return cl(this.m.get(u)); for (const [x, r] of this.m) if (x.split('?')[0] === u.split('?')[0]) return cl(r); }
    async keys(k, o = {}) { return [...this.m.keys()].filter((x) => !k || (o.ignoreSearch ? x.split('?')[0] === (typeof k === 'string' ? k : k.url).split('?')[0] : x === k)).map((url) => ({ url })); }
    async delete(k) { return this.m.delete(typeof k === 'string' ? k : k.url); }
  }
  const caches = {
    async open(n) { if (!stores.has(n)) stores.set(n, new FakeCache()); return stores.get(n); },
    async delete(n) { return stores.delete(n); },
    async keys() { return [...stores.keys()]; },
  };
  const listeners = {};
  const net = { next: null, calls: [] };
  const fetch = async (req) => { net.calls.push(req); const f = net.next.shift(); return f(req); };
  // IndexedDB is missing here: the index calls fail and are caught, as on a browser that refuses it
  const indexedDB = { open() { const r = {}; setTimeout(() => { r.error = new Error('no idb'); r.onerror?.(); }); return r; } };
  const self = { addEventListener: (t, fn) => { listeners[t] = fn; }, navigator: { onLine: true }, registration: { scope: ORIGIN + '/' }, skipWaiting() {}, clients: { claim() {} } };
  const ctx = vm.createContext({ self, caches, fetch, indexedDB, location: { origin: ORIGIN }, Request, Response, Headers, URL, Blob, setTimeout, clearTimeout, console, Promise, JSON });
  vm.runInContext(SRC, ctx);
  async function get(path, { navigate = false } = {}) {
    const waits = [];
    let answer, answered = false;
    const request = navigate ? { url: ORIGIN + path, method: 'GET', mode: 'navigate' } : new Request(ORIGIN + path);
    const e = { request, respondWith(p) { answered = true; answer = p; }, waitUntil(p) { waits.push(p); } };
    listeners.fetch(e);
    const r = answered ? await answer.catch((err) => ({ thrown: err })) : null;
    await Promise.allSettled(waits);
    await new Promise((res) => setTimeout(res, 5));
    return { answered, r };
  }
  const data = async () => (stores.has('meowsic-data-v1') ? [...(await caches.open('meowsic-data-v1')).m.keys()] : []);
  return { self, net, get, data, caches };
}
const ok200 = (body) => () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const status = (n) => () => new Response('{}', { status: n });
const typeError = () => { throw new TypeError('Failed to fetch'); };
const opaqueRedirect = () => ({ type: 'opaqueredirect', status: 0, ok: false, redirected: false, headers: new Headers() });

const s = scope();
// 1. never saved: the admin's data and who-am-I
for (const p of ['/api/admin/badge', '/api/admin/usage', '/api/me']) {
  const { answered } = await s.get(p);
  check(!answered, `${p}: the SW leaves it to the browser (not cached, never from the cache)`);
}
check((await s.data()).length === 0, 'nothing saved for /api/admin or /api/me');

// 2. a normal API answer is saved; a real network failure gets the saved copy
s.net.next = [ok200({ items: [1] })];
let { r } = await s.get('/api/library');
check(r.status === 200 && (await s.data()).includes(ORIGIN + '/api/library'), '/api/library saved');
check(s.net.calls.at(-1).redirect === 'manual', 'API fetches do not follow redirects');
s.net.next = [typeError];
({ r } = await s.get('/api/library'));
check(r.status === 200 && JSON.parse(await r.text()).items?.[0] === 1, 'network failure (TypeError, online): the saved copy');
s.self.navigator.onLine = false;
s.net.next = [() => { throw new DOMException('aborted', 'AbortError'); }];
({ r } = await s.get('/api/library'));
check(r.status === 200, 'offline (navigator.onLine false): the saved copy');
s.self.navigator.onLine = true;
s.net.next = [() => { throw new DOMException('aborted', 'AbortError'); }];
({ r } = await s.get('/api/library'));
check(r.thrown, 'online, not a network failure: no saved copy');

// 3. an expired Access session: a redirect to the login host → signed out, saved copies wiped
s.net.next = [opaqueRedirect, typeError];
({ r } = await s.get('/api/library'));
check(r.status === 401 && JSON.parse(await r.text()).auth === 'signed-out', 'cross-origin redirect: 401 signed out, not the saved copy');
check((await s.data()).length === 0, 'cross-origin redirect: the data cache is cleared');
s.net.next = [typeError];
({ r } = await s.get('/api/library'));
check(r.status === 503, 'after the wipe a network failure has nothing saved (503 offline)');

// 4. a same-origin redirect (e.g. a trailing slash) still works and wipes nothing
s.net.next = [ok200({ items: [2] })]; await s.get('/api/library');
const follow = new Response('{"items":[3]}', { status: 200 });
Object.defineProperty(follow, 'redirected', { value: true }); Object.defineProperty(follow, 'url', { value: ORIGIN + '/api/library' });
s.net.next = [opaqueRedirect, () => follow];
({ r } = await s.get('/api/library/'));
check(r.status === 200 && (await s.data()).includes(ORIGIN + '/api/library'), 'same-origin redirect: followed, saved copies kept');
const away = new Response('<html>login</html>', { status: 200 });
Object.defineProperty(away, 'redirected', { value: true }); Object.defineProperty(away, 'url', { value: 'https://team.cloudflareaccess.com/cdn-cgi/access/login' });
s.net.next = [opaqueRedirect, () => away];
({ r } = await s.get('/api/library'));
check(r.status === 401 && (await s.data()).length === 0, 'redirect that ends on another origin: signed out, wiped');

// 5. 401 / 403: passed through, saved copies wiped
for (const n of [401, 403]) {
  s.net.next = [ok200({ items: [4] })]; await s.get('/api/library');
  s.net.next = [status(n)];
  ({ r } = await s.get('/api/library'));
  check(r.status === n && (await s.data()).length === 0, `${n}: answered as is, the data cache is cleared`);
  s.net.next = [typeError];
  ({ r } = await s.get('/api/library'));
  check(r.status === 503, `${n}: no saved copy afterwards`);
}

// 6. a page load: the saved shell at once (cache first); the network check meanwhile. A 401 / 403 there (the cloud: a
// removed user or a revoked device) wipes the saved shell + library, so the next load gets the Worker's page as is.
const html = (t, n = 200) => () => new Response(`<html>${t}</html>`, { status: n, headers: { 'Content-Type': 'text/html' } });
const shellKeys = async () => (await s.caches.keys()).filter((k) => /^meowsic-shell-v/.test(k));
for (const n of [401, 403]) {
  s.net.next = [html('app')];
  ({ r } = await s.get('/', { navigate: true }));
  check(r.status === 200 && (await shellKeys()).length === 1, `navigation ${n}: nothing saved → the network, the shell is saved`);
  s.net.next = [ok200({ items: [5] })]; await s.get('/api/library');
  s.net.next = [html('Access for this account was removed.', n)];
  ({ r } = await s.get('/', { navigate: true }));
  check(r.status === 200 && /app/.test(await r.text()), `navigation ${n}: the saved shell at once (no round trip)`);
  check((await shellKeys()).length === 0 && (await s.data()).length === 0, `navigation ${n} (checked meanwhile): the saved shell and data are wiped`);
  s.net.next = [html('Access for this account was removed.', n)];
  ({ r } = await s.get('/', { navigate: true }));
  check(r.status === n && /removed/.test(await r.text()), `navigation ${n}: the next load gets the answer as is`);
}
// a server error (5xx) on the check keeps the saved shell; a 200 there replaces it (same files, a newer stamp)
s.net.next = [html('app')]; await s.get('/', { navigate: true });
s.net.next = [status(502)];
({ r } = await s.get('/', { navigate: true }));
check(r.status === 200 && /app/.test(await r.text()) && (await shellKeys()).length === 1, 'navigation, check 502: the saved shell, kept');
s.net.next = [html('app v2')];
({ r } = await s.get('/', { navigate: true }));
check(/app<\/html>/.test(await r.text()), 'navigation: the saved page is served, not the network one');
s.net.next = [typeError];
({ r } = await s.get('/', { navigate: true }));
check(/app v2/.test(await r.text()), 'the check\'s 200 is the next start\'s page; offline: the saved shell');
// an Access session that ran out: the check is sent to the login host → wiped
s.net.next = [opaqueRedirect, typeError];
({ r } = await s.get('/', { navigate: true }));
check(r.status === 200 && (await shellKeys()).length === 0, 'navigation, check redirected off-origin (login): the saved shell is wiped');

// 6b. app files: cache first from the shell (no network when saved); a missing one comes from the network and is kept
s.net.next = [html('app')]; await s.get('/', { navigate: true });
const js = () => new Response('export const a = 1;', { status: 200, headers: { 'Content-Type': 'text/javascript' } });
s.net.next = [() => Object.assign(js(), {})];
const calls0 = s.net.calls.length;
({ r } = await s.get('/js/app.js'));
check(r.status === 200 && s.net.calls.length === calls0 + 1, 'app file not saved yet: from the network');
({ r } = await s.get('/js/app.js'));
check(r.status === 200 && s.net.calls.length === calls0 + 1 && /export/.test(await r.text()), 'app file saved: from the cache, no network');
({ r } = await s.get('/js/app.js?v=3'));
check(r.status === 200 && s.net.calls.length === calls0 + 1, 'app file with a ?v= cache buster: the saved copy');
s.net.next = [typeError];
({ r } = await s.get('/js/nothing.js'));
check(r.status === 503, 'app file neither saved nor reachable: 503 offline');
check(/const SHELL_FILES = \["\.\/",[^\n]*"js\/app\.js"/.test(SRC) && /const BUILD = '[0-9a-f]{12}'/.test(SRC), 'sw.js precaches the app files (SHELL_FILES, BUILD by scripts/web-shell.mjs)');
// an API 401 / 403 for the sign-in ({auth}) wipes the saved shell too; another 401 / 403 only the data
s.net.next = [() => new Response(JSON.stringify({ detail: 'removed', auth: 'revoked' }), { status: 403, headers: { 'Content-Type': 'application/json' } })];
({ r } = await s.get('/api/library'));
check(r.status === 403 && (await shellKeys()).length === 0, 'API 403 {auth}: the saved shell is wiped (a reload reaches the Worker)');
s.net.next = [html('app')]; await s.get('/', { navigate: true });
s.net.next = [status(403)];
({ r } = await s.get('/api/library'));
check(r.status === 403 && (await shellKeys()).length === 1, 'API 403 without {auth}: the saved shell stays');

// 7. /admin… and /signout page loads go straight to the network (the Worker sends /admin on to the app's #/admin with
// a redirect, which must reach the browser as it is, never the saved shell)
for (const p of ['/admin', '/admin/devices?device=ab', '/signout']) {
  const { answered } = await s.get(p, { navigate: true });
  check(!answered, `navigation ${p}: not answered by the service worker`);
}

// 8. the shell version moved on (a changed sw.js must reach the devices)
check(/meowsic-shell-v(\d+)/.test(SRC) && Number(SRC.match(/meowsic-shell-v(\d+)/)[1]) >= 75, 'SW version bumped (v75+)');

console.log(`check-sw: ${passes} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
