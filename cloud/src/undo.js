// Activities and their 24 h Undo (ported from undolog.py / undo.py for the writes this Worker does).
// Step ops: fields (title/artist/album/key/version/tags/text), trash, restore, created, musicxml.
// Rows older than 24 h are Final (no Undo); the daily cron sets final_at and deletes the history copies in R2.
import { HttpError, json, now, uid, readJson } from './http.js';

export const GRACE_MS = 24 * 3600 * 1000;
const FIELDS = ['title', 'artist', 'album', 'key', 'version', 'tags', 'text'];
const NOT_UNDOABLE = {
  rollback: 'A roll-back can’t be rolled back itself: make the change again.',
  delete: 'Deleted for good — the files are gone, there is nothing to bring back.',
  'tags-job': 'Tag suggestions change nothing until you accept them.',
};
const q = (s) => `“${s}”`;

export function fieldsStep(it, patch) {
  const old = {}, nw = {};
  for (const k of FIELDS) {
    if (!(k in patch)) continue;
    let a = it[k], b = patch[k];
    if (k === 'tags') {
      a = [...(a || [])]; b = [...new Set((b || []).map((t) => String(t || '').trim()).filter(Boolean))];
      if (a.length === b.length && a.every((t) => b.includes(t))) continue;
    } else {
      a = a ?? ''; b = b ?? '';
      if (a === b) continue;
    }
    old[k] = a; nw[k] = b;
  }
  return Object.keys(nw).length ? { op: 'fields', id: it.id, title: patch.title || it.title || '', old, new: nw } : null;
}

export function editTitle(steps) {
  const ids = new Set(steps.filter((s) => s.op === 'fields').map((s) => s.id));
  return ids.size === 1 ? steps[steps.length - 1].title : `${ids.size} items`;
}
export function editDetail(steps) {
  const keys = new Set(steps.flatMap((s) => Object.keys(s.new || {})));
  return [...keys].map((k) => (k === 'text' ? 'chords / words' : k)).join(', ') + ' changed';
}

function stepsOf(payload) {
  if (payload && !Array.isArray(payload) && payload.none) return [payload.none, []];
  if (Array.isArray(payload)) return [null, payload];
  if (payload?.steps) return [null, payload.steps];
  return [null, [payload]];
}

function mergeSteps(old, add) {
  const out = [...old];
  for (const s of add) {
    const i = out.findIndex((o) => o.op === s.op && o.id && o.id === s.id && (s.op === 'fields' || s.op === 'musicxml'));
    if (i < 0) { out.push(s); continue; }
    const o = out[i];
    if (s.op === 'fields') out[i] = { ...o, title: s.title || o.title, old: { ...s.old, ...o.old }, new: { ...o.new, ...s.new } };
    else out[i] = { ...o, afterSha: s.afterSha }; // musicxml: keep the first `before`, the newest `after`
  }
  return out;
}

const val = (x, steps) => (typeof x === 'function' ? x(steps) : x);

/** One Activities row with the rollback steps (undolog.record_undo). Returns the activity id. */
export async function recordUndo(env, act, payload, title = null, detail = null, { type = null, group = null, window = 0 } = {}) {
  const [none, steps] = stepsOf(payload);
  const t = now();
  let row = null;
  if (typeof act === 'string' && act.startsWith('act-')) {
    row = await env.DB.prepare('SELECT * FROM activity WHERE id=?').bind(act).first();
    if (row && (row.final_at || row.at < t - GRACE_MS)) { type ||= row.type; act = uid('act'); row = null; }
    if (!row) {
      if (!/^act-[a-z0-9]{3,24}$/.test(act)) act = uid('act');
      return insert(env, act, type || 'change', title, detail, none, steps, null);
    }
  } else if (group !== null) {
    const r = await env.DB.prepare('SELECT * FROM activity WHERE type=? AND undone_at IS NULL AND final_at IS NULL AND at>=? ORDER BY at DESC LIMIT 1').bind(act, t - window).first();
    if (r && JSON.parse(r.undo || '{}').group === group) row = r;
  }
  if (!row) return insert(env, uid('act'), type || act, title, detail, none, steps, group);
  const u = JSON.parse(row.undo || '{}');
  const merged = mergeSteps(u.steps || [], steps);
  delete u.none;
  const nt = title !== null ? val(title, merged) : row.title;
  const nd = detail !== null ? val(detail, merged) : row.detail;
  await env.DB.prepare('UPDATE activity SET undo=?, title=?, detail=? WHERE id=?').bind(JSON.stringify({ ...u, steps: merged }), nt || '', nd || '', row.id).run();
  return row.id;
}

async function insert(env, id, type, title, detail, none, steps, group) {
  const u = none ? { none } : { steps, ...(group !== null ? { group } : {}) };
  await env.DB.prepare('INSERT INTO activity(id, type, title, detail, at, undo) VALUES (?,?,?,?,?,?)')
    .bind(id, type, val(title, steps) || '', val(detail, steps) || '', now(), JSON.stringify(u)).run();
  return id;
}

export async function logEvent(env, type, title, detail = '') {
  const id = uid('act');
  await env.DB.prepare('INSERT INTO activity(id, type, title, detail, at, undo) VALUES (?,?,?,?,?,NULL)').bind(id, String(type).slice(0, 40), String(title || '').slice(0, 300), String(detail || '').slice(0, 2000), now()).run();
  return id;
}

// ---------- listing ----------
function describe(s) {
  switch (s.op) {
    case 'fields': return `Put back ${Object.keys(s.old || {}).map((k) => (k === 'text' ? 'chords / words' : k)).join(', ')} of ${q(s.title)}`;
    case 'trash': return `Bring back ${s.ids.length > 1 ? `${s.ids.length} items` : q(s.titles?.[0] || s.ids[0])} from the Trash`;
    case 'restore': return `Move ${s.ids.length > 1 ? `${s.ids.length} items` : q(s.titles?.[0] || s.ids[0])} back to the Trash`;
    case 'created': return `Move ${s.ids.length > 1 ? `${s.ids.length} new items` : q(s.titles?.[0] || s.ids[0])} to the Trash`;
    case 'musicxml': return `Put back the notes of ${q(s.title)} as they were`;
    default: return s.op;
  }
}
const hm = (ms) => new Date(ms).toISOString().slice(11, 16) + ' UTC';
function finalAt(at, stored, t = now()) { if (stored) return stored; const end = (at || 0) + GRACE_MS; return t >= end ? end : null; }
function grace(a, at, stored) {
  const fa = finalAt(at, stored);
  a.finalAt = fa; a.final = !!fa;
  if (fa) { if (a.action === 'undo') { a.action = null; a.noUndo = `Final: Undo was open for 24 hours (until ${hm((at || 0) + GRACE_MS)}); the old copies are no longer kept.`; } }
  else if (a.action === 'undo') a.undoUntil = at + GRACE_MS;
  return a;
}
export function rowJson(r) {
  const a = { id: r.id, type: r.type, title: r.title, detail: r.detail, at: r.at, status: 'done', undoneAt: r.undone_at, undoneBy: r.undone_by, undoOf: r.undo_of };
  let u = null; try { u = JSON.parse(r.undo || 'null'); } catch {}
  const steps = u?.steps || [];
  if (r.undone_at) a.action = null;
  else if (steps.length) a.action = 'undo';
  else { a.action = null; a.noUndo = u?.none || NOT_UNDOABLE[r.type] || 'Kept no undo information.'; }
  if (steps.length) a.undoText = [...steps.slice(-8)].reverse().map(describe).concat(steps.length > 8 ? [`… and ${steps.length - 8} more`] : []);
  return grace(a, r.at, r.final_at);
}

export async function listActivity(request, env) {
  const { jobJson } = await import('./jobs.js');
  const limit = Math.max(1, Math.min(Number(new URL(request.url).searchParams.get('limit')) || 500, 500));
  const [rows, undone, jobs] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM activity ORDER BY at DESC LIMIT ?').bind(limit),
    env.DB.prepare("SELECT undo_of, at, id FROM activity WHERE type='rollback' AND undo_of LIKE 'job-%'"),
    env.DB.prepare('SELECT * FROM job ORDER BY started_at DESC LIMIT ?').bind(limit),
  ]);
  const und = new Map(undone.results.map((r) => [r.undo_of, r]));
  const js = jobs.results.map((r) => {
    const j = jobJson(r);
    const a = { ...j, type: j.kind, at: j.startedAt, undoneAt: und.get(j.id)?.at ?? null, undoneBy: und.get(j.id)?.id ?? null };
    const made = Array.isArray(j.result) ? j.result : [];
    if (['queued', 'running'].includes(j.status)) { a.action = 'stop'; a.undoText = ['Stop the job']; return a; }
    if (a.undoneAt) a.action = null;
    else if (made.length && ['transcribe', 'version', 'omr'].includes(j.kind)) { a.action = 'undo'; a.undoText = [`Move the ${made.length} item(s) it made to the Trash`]; }
    else { a.action = null; a.noUndo = j.kind === 'tags' ? NOT_UNDOABLE['tags-job'] : 'Nothing was made, nothing to roll back.'; }
    return grace(a, j.doneAt || j.startedAt);
  });
  return json([...rows.results.map(rowJson), ...js].sort((x, y) => y.at - x.at).slice(0, limit));
}

// ---------- rolling back ----------
async function applyStep(env, s, mode) {
  const { getItem, writeItem, trash, restore } = await import('./library.js');
  if (s.op === 'fields') {
    const it = await getItem(env, s.id);
    if (!it) return [{ status: 'skip', what: q(s.title), why: 'it is gone' }];
    const changed = Object.keys(s.new).filter((k) => JSON.stringify(k === 'tags' ? [...(it.tags || [])].sort() : it[k] ?? '') !== JSON.stringify(k === 'tags' ? [...s.new[k]].sort() : s.new[k]));
    if (mode === 'check') return changed.length ? [{ status: 'conflict', what: q(s.title), why: `${changed.join(', ')} changed since` }] : [];
    await writeItem(env, { id: s.id, kind: it.kind, ...s.old, updatedAt: now() }, { isNew: false });
    return [{ status: 'ok', what: q(s.title) }];
  }
  if (['trash', 'restore', 'created'].includes(s.op)) {
    if (mode === 'check') return [];
    const r = s.op === 'trash' ? await restore(null, env, { ids: s.ids }, { quiet: true }) : await trash(null, env, { ids: s.ids }, { quiet: true });
    return [{ status: r.count ? 'ok' : 'skip', what: `${s.ids.length} item(s)`, why: 'already so' }];
  }
  if (s.op === 'musicxml') {
    const { scoreState, restoreHistory } = await import('./scores.js');
    const st = await scoreState(env, s.id);
    if (!st) return [{ status: 'skip', what: q(s.title), why: 'the score is gone' }];
    if (mode === 'check') return st.sha !== s.afterSha ? [{ status: 'conflict', what: q(s.title), why: 'the notes changed since' }] : [];
    await restoreHistory(env, s);
    return [{ status: 'ok', what: q(s.title) }];
  }
  throw new HttpError(409, { message: `Unknown change '${s.op}': cannot roll it back`, reason: 'not-undoable' });
}
const FORCE_OK = new Set(['fields']);

async function rollbackRow(env, ofId, label, done, skipped) {
  const id = uid('act');
  const detail = `${done.length} change(s) rolled back` + (skipped.length ? `; ${skipped.length} skipped: ` + skipped.slice(0, 5).map((r) => `${r.what} (${r.why})`).join('; ') : '');
  await env.DB.prepare('INSERT INTO activity(id, type, title, detail, at, undo, undo_of) VALUES (?,?,?,?,?,?,?)')
    .bind(id, 'rollback', `Rolled back: ${label}`, detail, now(), JSON.stringify({ none: NOT_UNDOABLE.rollback }), ofId).run();
  return id;
}

async function undoJob(env, jobId) {
  const { cancelJobRow } = await import('./jobs.js');
  const { trash } = await import('./library.js');
  const j = await env.DB.prepare('SELECT * FROM job WHERE id=?').bind(jobId).first();
  if (!j) throw new HttpError(404, 'No such activity');
  if (await env.DB.prepare("SELECT 1 FROM activity WHERE type='rollback' AND undo_of=?").bind(jobId).first()) throw new HttpError(409, { message: 'Already rolled back', reason: 'done' });
  const running = ['queued', 'running'].includes(j.status);
  if (running) await cancelJobRow(env, jobId);
  let made = []; try { made = JSON.parse(j.result || 'null'); } catch {}
  made = Array.isArray(made) && ['transcribe', 'version', 'omr'].includes(j.kind) ? made : [];
  if (!running && !made.length) throw new HttpError(409, { message: 'Nothing to roll back: the job made nothing.', reason: 'not-undoable' });
  if (!running && finalAt(j.done_at || j.started_at)) throw new HttpError(409, { message: 'Too late to undo: Undo was open for 24 hours.', reason: 'final' });
  const r = made.length ? await trash(null, env, { ids: made }, { quiet: true }) : { count: 0 };
  const done = [...(running ? [{ status: 'done', what: 'job stopped' }] : []), ...(r.count ? [{ status: 'ok', what: `${r.count} item(s)` }] : [])];
  const rid = await rollbackRow(env, jobId, (running ? 'Stopped ' : '') + (j.title || j.kind), done, []);
  return { ok: true, id: jobId, rollback: rid, stopped: running, changed: r.count, skipped: [], message: (running ? 'Stopped' : 'Rolled back') + (r.count ? ` — ${r.count} item(s) moved to the Trash` : '') };
}

export async function undo(request, env, actId) {
  const body = await readJson(request, 4096, { optional: true });
  const force = !!body.force;
  if (actId.startsWith('job-')) return json(await undoJob(env, actId));
  const row = await env.DB.prepare('SELECT * FROM activity WHERE id=?').bind(actId).first();
  if (!row) throw new HttpError(404, 'No such activity');
  if (row.undone_at) throw new HttpError(409, { message: 'Already rolled back', reason: 'done' });
  let u = null; try { u = JSON.parse(row.undo || 'null'); } catch {}
  const steps = [...(u?.steps || [])].reverse();
  if (!steps.length) throw new HttpError(409, { message: `This can’t be rolled back: ${rowJson(row).noUndo}`, reason: 'not-undoable' });
  if (finalAt(row.at, row.final_at)) throw new HttpError(409, { message: 'Too late to undo: Undo was open for 24 hours. This change is Final now.', reason: 'final' });
  const conflicts = [];
  for (const s of steps) for (const r of await applyStep(env, s, 'check')) if (r.status === 'conflict') conflicts.push([s, r]);
  const canForce = conflicts.every(([s]) => FORCE_OK.has(s.op));
  if (conflicts.length && !(force && canForce)) {
    const lines = conflicts.map(([, r]) => `${r.what}: ${r.why}`);
    throw new HttpError(409, { message: 'Changed since — rolling back would undo later changes: ' + lines.slice(0, 5).join('; '), reason: 'conflict', conflicts: lines, canForce });
  }
  const res = [];
  for (const s of steps) res.push(...(await applyStep(env, s, force ? 'force' : 'apply')));
  const done = res.filter((r) => r.status === 'ok'), skipped = res.filter((r) => r.status === 'skip');
  const rid = await rollbackRow(env, actId, row.title || row.type, done, skipped);
  await env.DB.prepare('UPDATE activity SET undone_at=?, undone_by=? WHERE id=?').bind(now(), rid, actId).run();
  return json({ ok: true, id: actId, rollback: rid, changed: done.length, skipped, message: done.length ? `Rolled back ${done.length} change(s)` : 'Nothing to change — it was already back', forced: !!(force && conflicts.length) });
}

/** Cron: rows older than 24 h become Final; their history copies in R2 (history/…) go. */
export async function finalize(env) {
  const t = now();
  const rows = (await env.DB.prepare('SELECT id, undo FROM activity WHERE final_at IS NULL AND at < ? LIMIT 500').bind(t - GRACE_MS).all()).results;
  for (const r of rows) {
    let u = null; try { u = JSON.parse(r.undo || 'null'); } catch {}
    const keys = (u?.steps || []).filter((s) => s.op === 'musicxml' && s.before).map((s) => s.before);
    if (keys.length) await env.FILES.delete(keys);
    await env.DB.prepare('UPDATE activity SET final_at=? WHERE id=?').bind(t, r.id).run();
  }
  return rows.length;
}
