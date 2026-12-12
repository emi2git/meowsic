// Edit sessions (the 423 lock) and Edit notes drafts — same rules as server/meowsic/editsafe.py:
// an editor's session lives while its heartbeat is younger than 2 minutes; meanwhile every other API write to that
// item gets 423 Locked unless it carries an active session id of that item in X-Edit-Session.
// Drafts: D1 edit_draft (ops) + R2 drafts/<item>/<session>.musicxml (the edited result).
import { HttpError, json, now, readJson, readText, LIMITS } from './http.js';

export const TTL_MS = 120_000;
export const EDIT_HEADER = 'x-edit-session';
const SID = /^[A-Za-z0-9_-]{4,64}$/;
const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PATH = /^\/api\/(?:items|sheets)\/([^/]+)(\/.*)?$/;
const NOT_ITEMS = new Set(['version', 'trash', 'restore', 'purge', 'book']);
const FREE = /^\/(editsession(\/end)?|editnotes\/(preview|clip|draft(\/[^/]+)?)|lyrics\/preview|simplepiano\/preview)$/;

const sid = (s) => { if (typeof s !== 'string' || !SID.test(s)) throw new HttpError(400, 'session: 4–64 letters, digits, - or _'); return s; };

export async function active(env, itemId) {
  return (await env.DB.prepare('SELECT id, started_at, beat_at FROM edit_session WHERE item_id=? AND beat_at>? ORDER BY started_at').bind(itemId, now() - TTL_MS).all()).results;
}

export async function lockError(env, itemId, session) {
  const rows = await active(env, itemId);
  if (!rows.length || (session && rows.some((r) => r.id === session))) return null;
  // how long ago, not a clock time: the Worker runs in UTC and does not know the reader's time zone
  const min = Math.floor((now() - rows[0].started_at) / 60_000);
  const since = min < 1 ? 'opened just now' : min < 120 ? `opened ${min} min ago` : `opened ${Math.round(min / 60)} hours ago`;
  return `Locked: Edit notes is open on this score (${since}). Nothing was changed. Wait until it is saved or closed (it lets go 2 minutes after the editor stops), then try again.`;
}

export async function checkLock(env, itemId, session) {
  const msg = await lockError(env, itemId, session);
  if (msg) throw new HttpError(423, msg, { locked: true });
}

/** The URL-based check of lock_middleware: run before the route for writes to /api/items/<id>/… */
export async function lockByPath(request, env, pathname) {
  if (!WRITE.has(request.method)) return;
  const m = PATH.exec(pathname);
  if (!m || NOT_ITEMS.has(m[1]) || FREE.test(m[2] || '')) return;
  await checkLock(env, decodeURIComponent(m[1]), request.headers.get(EDIT_HEADER));
}

async function beat(env, itemId, session, sha = '') {
  const t = now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO edit_session(id, item_id, started_at, beat_at, base_sha) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET beat_at=excluded.beat_at, item_id=excluded.item_id,
      base_sha=CASE WHEN excluded.base_sha<>'' THEN excluded.base_sha ELSE edit_session.base_sha END`).bind(session, itemId, t, t, String(sha || '').slice(0, 64)),
    env.DB.prepare('DELETE FROM edit_session WHERE beat_at<?').bind(t - 24 * 3600 * 1000),
  ]);
}

export async function getSession(env, itemId) {
  const rows = await active(env, itemId);
  return json({ active: rows.length > 0, sessions: rows.map((r) => ({ since: r.started_at, beatAt: r.beat_at })) });
}

export async function startSession(request, env, itemId) {
  const { mustItem } = await import('./library.js');
  await mustItem(env, itemId);
  const body = await readJson(request, 4096);
  const s = sid(body.session);
  await beat(env, itemId, s, body.sha || '');
  const others = (await active(env, itemId)).filter((r) => r.id !== s).length;
  return json({ ok: true, session: s, others });
}

export async function endSession(request, env, itemId) {
  let body = {};
  try { body = JSON.parse((await readText(request, 4096)) || '{}'); } catch {}
  const s = body && typeof body === 'object' ? body.session : null;
  if (!s) throw new HttpError(400, 'session is required');
  await env.DB.prepare('DELETE FROM edit_session WHERE id=? AND item_id=?').bind(String(s), itemId).run();
  return json({ ok: true });
}

// live: the draft's editor is still open (its session beats), e.g. on another device: the app says "being edited on
// another device" instead of offering to restore or discard it
export async function listDrafts(env, itemId) {
  const r = await env.DB.prepare('SELECT session, sha, n, saved_at, title FROM edit_draft WHERE item_id=? ORDER BY saved_at DESC').bind(itemId).all();
  const live = new Map((await active(env, itemId)).map((x) => [x.id, x.started_at]));
  return json({ drafts: r.results.map((d) => ({ session: d.session, sha: d.sha, n: d.n, savedAt: d.saved_at, title: d.title, ...(live.has(d.session) ? { live: true, since: live.get(d.session) } : {}) })) });
}

export async function getDraft(env, itemId, session) {
  const d = await env.DB.prepare('SELECT * FROM edit_draft WHERE item_id=? AND session=?').bind(itemId, sid(session)).first();
  if (!d) throw new HttpError(404, 'No such draft');
  return json({ session: d.session, item: itemId, sha: d.sha, ops: JSON.parse(d.ops), n: d.n, savedAt: d.saved_at, title: d.title });
}

export async function putDraft(request, env, itemId) {
  const { mustItem } = await import('./library.js');
  const it = await mustItem(env, itemId);
  const body = await readJson(request, LIMITS.draft);
  const s = sid(body.session || request.headers.get(EDIT_HEADER));
  if (!Array.isArray(body.ops)) throw new HttpError(400, 'ops: a list of edits');
  const { QUOTA, tooBig } = await import('./quota.js');
  if (JSON.stringify(body.ops).length > QUOTA.draftOps) throw tooBig('The draft’s list of edits', QUOTA.draftOps); // F6: ops live in D1
  await beat(env, itemId, s);
  const t = now();
  const xml = typeof body.xml === 'string' && body.xml.trimStart().startsWith('<') ? body.xml : null;
  if (xml) await env.FILES.put(`drafts/${itemId}/${s}.musicxml`, xml, { httpMetadata: { contentType: 'application/vnd.recordare.musicxml+xml' } });
  await env.DB.prepare(`INSERT INTO edit_draft(item_id, session, sha, ops, n, saved_at, title, has_xml) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(item_id, session) DO UPDATE SET sha=excluded.sha, ops=excluded.ops, n=excluded.n, saved_at=excluded.saved_at, title=excluded.title, has_xml=MAX(has_xml, excluded.has_xml)`)
    .bind(itemId, s, String(body.sha || '').slice(0, 64), JSON.stringify(body.ops), Number(body.n) || body.ops.length, t, it.title || '', xml ? 1 : 0).run();
  return json({ ok: true, savedAt: t });
}

export async function deleteDraft(request, env, itemId) {
  const session = new URL(request.url).searchParams.get('session');
  const rows = session
    ? (await env.DB.prepare('DELETE FROM edit_draft WHERE item_id=? AND session=? RETURNING session').bind(itemId, sid(session)).all()).results
    : (await env.DB.prepare('DELETE FROM edit_draft WHERE item_id=? RETURNING session').bind(itemId).all()).results;
  if (rows.length) await env.FILES.delete(rows.map((r) => `drafts/${itemId}/${r.session}.musicxml`));
  return json({ ok: true, deleted: rows.length });
}
