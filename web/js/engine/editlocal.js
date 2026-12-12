// Edit notes with the browser engine (store engine mode 'browser'): the editor's three calls answered here instead
// of by the Mac, with the same answers (views/editnotes.js does not know the difference):
//   POST /items/{id}/editnotes/preview {ops, sha?, part?}  -> engine editnotes_preview on the score as it opened
//   POST /items/{id}/editnotes/clip    {ops, sha?, start, end, staves, part?}
//   POST /items/{id}/editnotes         {ops, mode, sha, xml?} -> Save
// The store keeps only the MusicXML (the cloud Worker):
//   GET  /api/items/{id}/musicxml          -> the text, header ETag
//   PUT  /api/items/{id}/musicxml          body = the text, If-Match: <etag> -> 200 {item?} + ETag | 412 (changed
//        meanwhile) | 423 (another editor holds the lock); X-Meowsic-What: what changed (URI-encoded, Activities)
//   POST /api/items {fromItemId, musicxmlText, version, title?, note?} -> a new version (Save as new, "(my edits)")
// Save into this score never ends in a dead-end 409 (as editsafe.py on the Mac): on 412 the ops are merged onto the
// score as it is now (editmerge.rebase, in the engine); what can't merge is kept in full as "<title> (my edits)".
// The score as the editor opened it (the base the ops replay on) is kept in IndexedDB per sha, 30 days, like the
// Mac's <data>/drafts/<item>/base-<sha>.musicxml, so a draft restored after a reload replays on the same text.
import { engine } from './engine.js';

const DB = 'meowsic-engine-bases', KEEP_MS = 30 * 86400e3;
let dbp = null;
const idb = () => (dbp ||= new Promise((res, rej) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore('b');
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
}));
const idbDo = async (mode, f) => { const db = await idb(); return new Promise((res, rej) => { const t = db.transaction('b', mode); const q = f(t.objectStore('b')); t.oncomplete = () => res(q?.result); t.onerror = t.onabort = () => rej(t.error); }); };
const mem = new Map(); // `${id}:${sha}` -> {text, etag, at}: this page's copies (IndexedDB may be unavailable)

async function keepBase(id, sha, text, etag) {
  const k = `${id}:${sha}`, v = { text, etag, at: Date.now() };
  mem.set(k, v);
  try {
    await idbDo('readwrite', (s) => s.put(v, k));
    const keys = await idbDo('readonly', (s) => s.getAllKeys());
    for (const key of keys) { const x = await idbDo('readonly', (s) => s.get(key)); if (x && Date.now() - x.at > KEEP_MS) await idbDo('readwrite', (s) => s.delete(key)); }
  } catch {}
}
async function base(id, sha) {
  const k = `${id}:${sha}`;
  if (mem.has(k)) return mem.get(k);
  try { const v = await idbDo('readonly', (s) => s.get(k)); if (v) { mem.set(k, v); return v; } } catch {}
  return null;
}

export const fail = (status, detail) => Object.assign(new Error(detail), { status });
const enc = (id) => encodeURIComponent(id);
export async function getScore(id, session) {
  const r = await fetch(`/api/items/${enc(id)}/musicxml`, { cache: 'no-store', headers: session ? { 'X-Edit-Session': session } : {} });
  if (!r.ok) throw fail(r.status, r.status === 404 ? 'No MusicXML' : `Could not load the score (${r.status})`);
  return { text: await r.text(), etag: r.headers.get('ETag') };
}
export async function putScore(id, text, etag, session, what, act) {
  const r = await fetch(`/api/items/${enc(id)}/musicxml`, {
    method: 'PUT', body: text,
    headers: { 'Content-Type': 'application/vnd.recordare.musicxml+xml', ...(etag ? { 'If-Match': etag } : {}), ...(session ? { 'X-Edit-Session': session } : {}), 'X-Meowsic-What': encodeURIComponent(what || 'notes were edited'), ...(act ? { 'X-Meowsic-Act': act } : {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 412) return { stale: true };
  if (!r.ok) throw fail(r.status, typeof j.detail === 'string' ? j.detail : `Not saved (${r.status})`);
  return { ...j, etag: r.headers.get('ETag') || j.etag || null };
}
export async function newVersion(it, text, { title, note, session, version, made } = {}) {
  const r = await fetch('/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(session ? { 'X-Edit-Session': session } : {}) },
    body: JSON.stringify({ fromItemId: it.id, musicxmlText: text, version: version || it.version || 'original', ...(title ? { title } : {}), ...(note ? { note } : {}), ...(made ? { made } : {}) }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail(r.status, typeof j.detail === 'string' ? j.detail : `Not saved (${r.status})`);
  return j.item || j;
}

// the text the ops are made on: the score as the editor opened it (sha), else the score now (kept as a base)
async function textFor(id, body, session) {
  if (body.sha) {
    const b = await base(id, body.sha);
    if (b) return b;
    if (body.ops?.length) throw fail(409, 'The score as the editor opened it is no longer kept in this browser — your edits are kept as a draft; open Edit notes again to restore them');
  }
  const cur = await getScore(id, session);
  const sha = await engine.sha(cur.text);
  if (body.sha && body.sha !== sha) throw fail(409, 'The score as the editor opened it is no longer kept in this browser — your edits are kept as a draft; open Edit notes again to restore them');
  await keepBase(id, sha, cur.text, cur.etag);
  return cur;
}

const ROUTE = /^\/items\/([^/]+)\/editnotes(\/preview|\/clip)?$/;
export const handles = (path) => ROUTE.test(path);

// post(path, body) as views/editnotes.js calls the Mac -> the same answer
export async function localPost(path, body = {}, { session, item } = {}) {
  const [, rawId, kind] = path.match(ROUTE);
  const id = decodeURIComponent(rawId);
  if (kind === '/preview') return engine.editnotes((await textFor(id, body, session)).text, body.ops || [], body.part ?? null);
  if (kind === '/clip') return engine.clip((await textFor(id, body, session)).text, body.ops || [], body.start, body.end, body.staves, body.part ?? null);
  return save(id, body, session, item);
}

async function save(id, body, session, it) {
  const ops = body.ops || [];
  if (!ops.length) throw fail(422, 'Nothing was changed');
  it = it || { id };
  const b = body.sha ? await base(id, body.sha) : await getScore(id, session); // no sha: the score now (as the Mac)
  // the score exactly as the user saw it in the editor (no base: the editor's own copy)
  let full;
  if (b) full = await engine.apply(b.text, ops);
  else if (typeof body.xml === 'string' && body.xml.trimStart().startsWith('<')) full = { xml: body.xml, what: 'notes were edited', incomplete: [] };
  else throw fail(409, 'The score as the editor opened it is no longer kept in this browser, so the edits could not be replayed. Nothing was lost: they are kept as a draft — open Edit notes again to restore them');
  if (body.mode === 'new') {
    const item = await newVersion(it, full.xml, { note: `New score, ${full.what} (the score it came from is untouched)`, session });
    return { ok: true, mode: 'new', item, incomplete: full.incomplete };
  }
  if (b) {
    const put = await putScore(id, full.xml, b.etag, session, full.what);
    if (!put.stale) return { ok: true, mode: 'this', item: put.item || { ...it, updatedAt: Date.now() }, sha: full.sha, check: full.check, incomplete: full.incomplete };
  } else {
    const put = await putScore(id, full.xml, null, session, full.what); // no base to merge from: the editor's copy
    if (!put.stale) return { ok: true, mode: 'this', item: put.item || { ...it, updatedAt: Date.now() }, check: [], incomplete: [] };
  }
  // 412: changed meanwhile -> merge onto the score now (a few tries if it keeps changing under us)
  for (let tries = 0; tries < 3; tries++) {
    const cur = await getScore(id, session);
    const m = await engine.rebase(b.text, cur.text, ops);
    const out = { ok: true, mode: 'this', merged: true, applied: m.applied.length, failed: m.failed.length };
    let final = cur;
    if (m.applied.length) {
      const put = await putScore(id, m.xml, cur.etag, session, `${m.what} (merged with a newer change)`);
      if (put.stale) continue;
      out.item = put.item || { ...it, updatedAt: Date.now() };
      final = { text: m.xml };
    }
    if (m.failed.length) {
      const title = `${it.title || 'Score'} (my edits)`;
      const copy = await newVersion(it, full.xml, { title, session, note: `Your edits in full (${full.what}), kept as a new version because the score was changed meanwhile and ${m.failed.length} of ${ops.length} edits could not be merged` });
      out.copy = copy;
      out.message = m.applied.length
        ? `This score was changed meanwhile. ${m.applied.length} of ${ops.length} edits were merged into it; all your edits are also kept in full as "${copy.title || title}".`
        : `This score was changed meanwhile and your edits could not be merged into it — they are kept in full as "${copy.title || title}". This score is unchanged.`;
    } else out.message = 'Saved — merged with a newer change to this score.';
    out.item ||= it;
    const p = await engine.editnotes(final.text, [], null);
    return { ...out, sha: p.sha, check: p.check, incomplete: p.incomplete };
  }
  throw fail(409, 'This score keeps changing on another device — your edits are kept as a draft; try Save again in a moment');
}
