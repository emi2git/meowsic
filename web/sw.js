// Meowsic offline: the app shell is cached so the library opens without the Mac; API answers and
// page / score files are cached as they are viewed and served from cache when the Mac is away.
// Saved copies are kept tidy: one copy per URL path (the newest ?v=), an index in IndexedDB with the
// size and last use of each, a size cap (least recently used go first), and a clean-up the app asks
// for after each sync with the Mac (items the Mac no longer has). The app shell is never touched.
// The app shell (every app file, SHELL_FILES) is cache-first: a launch reads it all from this device, no round trip
// per file (the cloud: each one passes Access + the Worker). Updates: any app file change changes sw.js (BUILD below,
// and SHELL is bumped), so the browser installs the new worker on the next page load (sw.js is fetched fresh:
// updateViaCache 'none'); it precaches the new files under the new SHELL, takes over, and js/update.js reloads the page
// once when /api/health says a shell / sha other than the page's <meta name="meowsic-build">.
const SHELL = 'meowsic-shell-v76', DATA = 'meowsic-data-v1';
// the browser engine's Pyodide (web/js/engine/, ~13 MB, versioned folder): fetched only when the engine first starts,
// then always from this cache (cache-first; a new Pyodide = a new folder name here). Kept across shell versions.
const PYODIDE = 'meowsic-pyodide-0.27.7', PYODIDE_PATH = '/vendor/pyodide/';
// made by scripts/web-shell.mjs (rerun it after changing any app file; npm test fails until then): every app file,
// precached at install, and a hash of their contents
const SHELL_FILES = ["./","css/app.css","css/beta.css","css/completeinfo.css","css/lyricmode.css","css/manage.css","css/midiedit.css","css/photoimport.css","icon-180.png","icon-512.png","icon.svg","index.html","js/adminbadge.js","js/app.js","js/audio.js","js/chordchart.js","js/chordplay.js","js/chords.js","js/conn.js","js/cropbox.js","js/device.js","js/easyscore.js","js/editdraft.js","js/engine/editlocal.js","js/engine/engine.js","js/engine/local.js","js/engine/meowsic-py.json","js/engine/pyboot.js","js/engine/worker.js","js/feedbackapi.js","js/hands.js","js/incomplete.js","js/macjob.js","js/midi.js","js/midiedit.js","js/mock.js","js/musicxml.js","js/notevalue.js","js/pager.js","js/quickfeedback.js","js/saved.js","js/scoremodel.js","js/sha256.js","js/sheet-art.js","js/store.js","js/swipe.js","js/syllables.js","js/tagchips.js","js/textinput.js","js/ui.js","js/ukepanel.js","js/update.js","js/views/actions.js","js/views/activity.js","js/views/add.js","js/views/admin.js","js/views/annotate.js","js/views/autotag.js","js/views/beta-keyboard.js","js/views/checkbars.js","js/views/chordsview.js","js/views/completeinfo.js","js/views/editnotes.js","js/views/failed.js","js/views/feedback.js","js/views/help.js","js/views/info.js","js/views/item.js","js/views/library.js","js/views/lyricmode.js","js/views/lyricspanel.js","js/views/maketags.js","js/views/manage.js","js/views/managekit.js","js/views/more.js","js/views/organize.js","js/views/pageeditor.js","js/views/photoimport.js","js/views/print.js","js/views/review.js","js/views/score.js","js/views/scoreeditor.js","js/views/sheet.js","js/views/simplepiano.js","js/views/verified.js","manifest.webmanifest","vendor/osmd.min.js"];
const BUILD = '549c338a2328';
// what the app-file rule (cache first) covers: the page's own files, never /api, /admin, /signout or /request-access
const APP_FILE = /^\/(index\.html|manifest\.webmanifest|icon[\w.-]*\.(png|svg)|(css|js|vendor)\/[^?#]+)$/;
const MB = 1024 * 1024, DEFAULT_CAP = 1024 * MB;

// install: the shell straight from the Mac (never the browser's HTTP cache), then take over at once
self.addEventListener('install', (e) => e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));
// activate: every other cache goes (older shells, anything unknown), so an old shell can never be served again
self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== DATA && k !== PYODIDE).map((k) => caches.delete(k))))
  .then(() => self.clients.claim())));

// no network and nothing saved: say so (the app tells this apart from a real server error)
const away = () => new Response(JSON.stringify({ offline: true }), { status: 503, headers: { 'Content-Type': 'application/json', 'X-Meowsic-Offline': '1' } });

// a redirect on /api = the sign-in has run out: say so (the app's own 401 shape), never the saved copy
const signedOut = () => new Response(JSON.stringify({ detail: 'Please sign in again.', auth: 'signed-out' }), { status: 401, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
// never saved, never served from the cache: who is signed in, and every /api/admin answer (all users' emails, IPs)
const NEVER_SAVED = /^\/api\/(me|admin)(\/|$)/;

// ---------- the index: { url, path, base, item, kind, size, at } per saved copy ----------
let dbp;
const idb = () => (dbp ||= new Promise((res, rej) => {
  const r = indexedDB.open('meowsic-saved', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('entries', { keyPath: 'url' }).createIndex('base', 'base'); r.result.createObjectStore('meta'); };
  r.onsuccess = () => res(r.result); r.onerror = () => { dbp = null; rej(r.error); };
}));
const tx = async (store, mode, fn) => { const db = await idb(); return new Promise((res, rej) => { const t = db.transaction(store, mode); let out; Promise.resolve(fn(t.objectStore(store))).then((v) => { out = v; }); t.oncomplete = () => res(out); t.onerror = t.onabort = () => rej(t.error); }); };
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const allEntries = () => tx('entries', 'readonly', (s) => req(s.getAll()));
const getCap = async () => (await tx('meta', 'readonly', (s) => req(s.get('cap')))) || DEFAULT_CAP;

// the cache key: retry markers (?r=) dropped, so a retried picture is the same saved copy
function keyOf(u) { const url = new URL(u); url.searchParams.delete('r'); return url.href; }
// one URL "slot": the path plus every parameter except the version (?v=) — older versions share it
function baseOf(u) { const url = new URL(u); url.searchParams.delete('r'); url.searchParams.delete('v'); url.searchParams.sort(); return url.pathname + '?' + url.searchParams; }
function describe(u) {
  const p = new URL(u).pathname, m = p.match(/^\/api\/items\/([^/]+)(\/.*)?$/);
  const rest = m?.[2] || '';
  const kind = /^\/pages\/\d+$/.test(rest) || /\.(png|jpe?g|webp|gif|heic)$/i.test(rest) ? 'page' : /^\/thumb\//.test(rest) ? 'thumb'
    : /musicxml|\.mxl$|\.mid/i.test(rest) ? 'score' : 'data';
  return { path: p, item: m && m[1] !== 'book' && m[1] !== 'trash' && m[1] !== 'purge' && m[1] !== 'restore' ? decodeURIComponent(m[1]) : null, kind };
}

// a fresh answer from the Mac: save it, drop older versions of the same slot, note size + use, then keep under the cap
async function save(url, r) {
  const key = keyOf(url), base = baseOf(url), blob = await r.blob();
  const c = await caches.open(DATA);
  const h = new Headers(r.headers); h.delete('Content-Encoding'); h.delete('Content-Length');
  await c.put(key, new Response(blob, { status: r.status, statusText: r.statusText, headers: h }));
  const older = await tx('entries', 'readwrite', async (s) => {
    const gone = (await req(s.index('base').getAll(base))).filter((x) => x.url !== key);
    for (const x of gone) s.delete(x.url);
    s.put({ url: key, base, ...describe(key), size: blob.size, at: Date.now() });
    return gone;
  });
  for (const x of older) await c.delete(x.url);
  scheduleCap();
}
// served from the saved copy (offline): it was used just now
const touch = (key) => tx('entries', 'readwrite', async (s) => { const e = await req(s.get(key)); if (e) { e.at = Date.now(); s.put(e); } }).catch(() => {});

let capTimer;
function scheduleCap() { clearTimeout(capTimer); capTimer = setTimeout(() => enforceCap().catch(() => {}), 500); }
// over the cap: least recently used go first; the copy used last always stays
async function enforceCap(cap) {
  cap ??= await getCap();
  const all = (await allEntries()).sort((a, b) => a.at - b.at);
  let total = all.reduce((n, x) => n + (x.size || 0), 0), gone = 0;
  const c = await caches.open(DATA);
  for (let i = 0; i < all.length - 1 && total > cap; i++) {
    await c.delete(all[i].url); await tx('entries', 'readwrite', (s) => s.delete(all[i].url));
    total -= all[i].size || 0; gone++;
  }
  return gone;
}

// the index and the cache agree: copies saved before the index existed get their size (used: long ago)
async function reconcile() {
  const c = await caches.open(DATA), keys = await c.keys(), have = new Set(keys.map((k) => k.url));
  const idx = new Map((await allEntries()).map((x) => [x.url, x]));
  const add = [];
  for (const k of keys) if (!idx.has(k.url)) { const r = await c.match(k); const b = r ? await r.blob() : null; add.push({ url: k.url, base: baseOf(k.url), ...describe(k.url), size: b?.size || 0, at: 0 }); }
  await tx('entries', 'readwrite', (s) => { for (const x of add) s.put(x); for (const u of idx.keys()) if (!have.has(u)) s.delete(u); });
  // two versions of one slot from before the index: keep the newest (highest ?v=)
  const bySlot = new Map();
  for (const x of await allEntries()) (bySlot.get(x.base) || bySlot.set(x.base, []).get(x.base)).push(x);
  const drop = [];
  for (const list of bySlot.values()) if (list.length > 1) { list.sort((a, b) => (+new URL(b.url).searchParams.get('v') || 0) - (+new URL(a.url).searchParams.get('v') || 0) || b.at - a.at); drop.push(...list.slice(1)); }
  await removeAll(drop);
}
async function removeAll(list) {
  if (!list.length) return 0;
  const c = await caches.open(DATA);
  for (const x of list) await c.delete(x.url);
  await tx('entries', 'readwrite', (s) => { for (const x of list) s.delete(x.url); });
  return list.length;
}

// after a sync: items = [{ id, files: [names the item still has] }] — everything else of an item goes
async function clean(items) {
  await reconcile();
  const live = new Map(items.map((x) => [x.id, new Set(x.files || [])]));
  const drop = (await allEntries()).filter((x) => {
    if (!x.item) return false;
    if (!live.has(x.item)) return true;
    const f = x.path.match(/^\/api\/items\/[^/]+\/file\/(.+)$/);
    return f ? !live.get(x.item).has(decodeURIComponent(f[1])) : false;
  });
  const n = await removeAll(drop);
  return { removed: n, evicted: await enforceCap() };
}
async function stats(withUrls) {
  await reconcile();
  const all = await allEntries(), by = { page: [0, 0], thumb: [0, 0], score: [0, 0], data: [0, 0] };
  for (const x of all) { const k = by[x.kind] || by.data; k[0]++; k[1] += x.size || 0; }
  const out = { count: all.length, size: all.reduce((n, x) => n + (x.size || 0), 0), by, cap: await getCap() };
  if (withUrls) out.urls = all.map((x) => ({ url: x.url, at: x.at, size: x.size }));
  return out;
}
// signed out for good (a page load or an API call answered 401 / 403 for the sign-in, or sent to the login host): the
// saved library and the saved shell go, so the next page load reaches the network (the login or the Worker's 403 page)
const wipe = () => Promise.all([clearAll(), caches.delete(SHELL)]).catch(() => {});
async function clearAll() {
  await caches.delete(DATA);
  await tx('entries', 'readwrite', (s) => s.clear());
}

// the page itself, fetched again into this shell (js/update.js asks before it reloads for a new sha: the files are the
// same, only the page's stamp moved on). Never an error, a redirect or a 401 / 403 answer.
const ROOT = () => new URL('./', self.registration.scope).href;
async function refreshPage() {
  const r = await fetch(new Request(ROOT(), { cache: 'reload', redirect: 'manual' }));
  if (r.ok && r.status === 200 && r.type !== 'opaqueredirect') { await (await caches.open(SHELL)).put(ROOT(), r); return true; }
  return false;
}
// a redirect answered: does it stay on this origin (a trailing slash) or go to the login host (signed out)?
async function leavesOrigin(url) {
  try { const f = await fetch(url); return f.redirected && new URL(f.url).origin !== location.origin || f.status === 401 || f.status === 403; }
  catch { return true; } // a cross-origin login page refuses the fetch (CORS)
}
// a 401 / 403 from the cloud Worker carries {auth}: the sign-in or the access is gone (wipe all); any other only the data
const authLost = (r) => r.clone().json().then((b) => !!b?.auth, () => false);

// the app asks: { op: 'stats' | 'clean' | 'clear' | 'page' | 'cap', ... } — the answer goes back on the port
self.addEventListener('message', (e) => {
  const m = e.data || {}, port = e.ports[0];
  if (m.op === 'skipWaiting') return void self.skipWaiting(); // js/update.js: a new worker waiting → run it now
  if (!m.op || !port) return;
  const run = { stats: () => stats(m.urls), clean: () => clean(m.items || []), clear: clearAll, page: () => refreshPage(), cap: async () => { await tx('meta', 'readwrite', (s) => s.put(m.bytes, 'cap')); return { evicted: await enforceCap(m.bytes) }; } }[m.op];
  if (!run) return port.postMessage({ error: 'unknown op' });
  e.waitUntil(run().then((v) => port.postMessage({ ok: true, value: v }), (err) => port.postMessage({ error: String(err) })));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // "is the Mac there?" must never be answered from the cache
  if (url.pathname === '/api/health') return;
  // who-am-I and the admin's data (every user's email and IP) are never saved and never served from a saved copy
  if (NEVER_SAVED.test(url.pathname)) return;
  // the cloud's admin pages (/admin…: a page load there is sent on to the app's #/admin) and sign out: straight to the
  // network, never the saved shell (an answered redirect must reach the browser as it is)
  if (/^\/(admin|signout)(\/|$)/.test(url.pathname)) return;
  // API + item files: network first (fresh when the Mac is there), cache when it isn't.
  // Pages by number (/pages/n?v=…): an older saved copy of the same page beats no page.
  // Redirects are not followed here (redirect: 'manual'): a redirect on /api is the sign-in (an expired Access
  // session sends one to the login host), and so are 401 / 403. Those wipe the saved copies and are never answered
  // from them; the saved copy is only for a real network failure (offline, or a fetch that failed without a redirect).
  if (url.pathname.startsWith('/api/')) {
    const page = /^\/api\/items\/[^/]+\/pages\/\d+$/.test(url.pathname), key = keyOf(e.request.url);
    e.respondWith((async () => {
      let r;
      try { r = await fetch(new Request(e.request, { redirect: 'manual' })); }
      catch (err) {
        if (self.navigator?.onLine !== false && err?.name !== 'TypeError') throw err; // not a network failure
        const c = await caches.open(DATA);
        let hit = key, saved = await c.match(key);
        if (!saved && page) { const k = (await c.keys(key, { ignoreSearch: true }))[0]; if (k) { hit = k.url; saved = await c.match(k); } }
        if (!saved) return away();
        e.waitUntil(touch(hit));
        return saved;
      }
      if (r.type === 'opaqueredirect') {
        // a same-origin redirect (e.g. a trailing slash on the Mac) is followed as before; one that leaves the
        // origin (the Access login) or fails = signed out
        let f = null;
        try { f = await fetch(e.request); } catch {}
        if (f && !f.redirected) r = f;
        else if (f && new URL(f.url).origin === location.origin && f.status !== 401 && f.status !== 403) return f;
        else { e.waitUntil(wipe()); return signedOut(); }
      }
      if (r.status === 401 || r.status === 403) { e.waitUntil(authLost(r).then((all) => (all ? wipe() : clearAll())).catch(() => {})); return r; }
      if (r.ok && r.status === 200) e.waitUntil(save(e.request.url, r.clone()).catch(() => {}));
      return r;
    })());
    return;
  }
  // Pyodide: cache first (big, never changes under one name)
  if (url.pathname.includes(PYODIDE_PATH)) {
    e.respondWith(caches.open(PYODIDE).then(async (c) => (await c.match(e.request, { ignoreSearch: true }))
      || fetch(e.request).then((r) => { if (r.ok && r.status === 200) e.waitUntil(c.put(e.request, r.clone()).catch(() => {})); return r; })));
    return;
  }
  // the page itself: the saved shell at once (saved under './', whatever ?query / path it was opened with), checked
  // with the network meanwhile: a 200 is kept for the next start (same files: a change of any app file comes with a
  // new sw.js); 401 / 403 (the cloud: a removed user or a revoked device) or a redirect to the login host wipe the
  // saved shell + library, so the next load shows the Worker's page / the login (the open app says so too: its API
  // calls get the same answer). Nothing saved yet (first start, after a wipe): the network as it answers.
  if (e.request.mode === 'navigate') {
    const root = ROOT();
    e.respondWith((async () => {
      const shell = await caches.open(SHELL);
      const saved = (await shell.match(root)) || (await shell.match('index.html'));
      if (saved) {
        e.waitUntil((async () => {
          let r;
          try { r = await fetch(e.request); } catch { return; } // offline: the saved shell is all there is
          if (r.type === 'opaqueredirect') { if (await leavesOrigin(e.request.url)) await wipe(); return; }
          if (r.status === 401 || r.status === 403) return wipe();
          if (r.ok && r.status === 200) await shell.put(root, r);
        })().catch(() => {}));
        return saved;
      }
      try {
        const r = await fetch(e.request);
        if (r.ok && r.status === 200) e.waitUntil(shell.put(root, r.clone()).catch(() => {}));
        else if (r.status === 401 || r.status === 403) await wipe(); // passed through unchanged: its Clear-Site-Data wipes the rest
        return r;
      } catch { return away(); }
    })());
    return;
  }
  // app files (SHELL_FILES, the piano samples): cache first from this shell (precached at install); a file not there yet
  // comes from the network once and is kept. ?v= cache busters are ignored (the shell itself is versioned).
  if (APP_FILE.test(url.pathname)) {
    e.respondWith(caches.open(SHELL).then(async (c) => (await c.match(e.request, { ignoreSearch: true }))
      || fetch(e.request).then((r) => { if (r.ok && r.status === 200) e.waitUntil(c.put(e.request, r.clone()).catch(() => {})); return r; }, () => away())));
    return;
  }
  // anything else on this origin: network first; only this shell's cache as fallback (never an older one)
  e.respondWith(fetch(e.request).then((r) => { if (r.ok) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); } return r; })
    .catch(() => caches.open(SHELL).then((c) => c.match(e.request)).then((r) => r || away())));
});
