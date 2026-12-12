// The library in D1: the same JSON shapes as the Mac (server/meowsic/db.py item_json, backup.export), so the web
// app's store works unchanged. Ported from items.py / db.py / backup.py / feedback.py / failures.py (the parts that
// need no image or MusicXML processing).
import { HttpError, json, now, readJson, uid, LIMITS } from './http.js';
import { recordUndo, fieldsStep, editTitle, editDetail } from './undo.js';
import { checkLock, EDIT_HEADER } from './editsafe.js';
import { QUOTA, tooBig } from './quota.js';

export const ITEM_COLS = {
  title: 'title', artist: 'artist', album: 'album', createdAt: 'created_at', updatedAt: 'updated_at', deletedAt: 'deleted_at',
  zoom: 'zoom', rate: 'rate', transpose: 'transpose', printedAt: 'printed_at', legacyRef: 'legacy_ref', folder: 'folder', originAt: 'origin_at',
};
export const KIND_COLS = {
  sheet: ['sheet', { source: 'source', pages: 'pages', book: 'book', version: 'version', key: 'key' }],
  chords: ['chord_chart', { source: 'source', url: 'url', key: 'key', capo: 'capo', version: 'version', text: 'text' }],
  score: ['score', { version: 'version', musicxml: 'musicxml', musicxmlOriginal: 'musicxml_original', midi: 'midi', pdf: 'pdf', key: 'key', bpm: 'bpm',
    source: 'source', groupId: 'group_id', ai: 'ai', sourceUrl: 'source_url', staves: 'staves', vocalAudio: 'vocal_audio', vocalBpm: 'vocal_bpm' }],
};
const KIND_DEFAULTS = {
  sheet: { source: 'photos', pages: 0, book: 0, version: '', key: '' },
  chords: { source: 'pasted', url: '', key: '', capo: 0, version: '', text: '' },
  score: { version: 'original', musicxml: '', key: '', source: '', ai: 0, sourceUrl: '', staves: null },
};
const SHEET_VERSIONS = ['', 'lead', 'piano', 'duet', 'accomp'];
const SCORE_VERSIONS = ['original', 'vocal', 'lead', 'duet', 'accomp', 'clear', 'pro', 'easy'];
export const VIEW_ONLY = new Set(['transpose', 'zoom', 'rate']);
const WEB_CHORDS = ['ultimate-guitar', 'hopamchuan', 'ukulele-tabs'];
const NOT_ARTIST = ['Meowsic', 'Meowsic AI'];

const zoomIn = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
const zoomOut = (v) => { if (v === null || v === undefined) return null; try { return JSON.parse(v); } catch { return v; } };

// ---------- cache of the whole list (R2 cache/*.json, checked against a generation number in D1) ----------
export async function bumpGen(env) {
  await env.DB.prepare("INSERT INTO cloud_meta(key, value) VALUES ('gen', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run();
}
async function gen(env) {
  const r = await env.DB.prepare("SELECT value FROM cloud_meta WHERE key='gen'").first();
  return String(r?.value ?? '0');
}
async function cached(env, name, build) {
  const g = await gen(env);
  const key = `cache/${name}.json`;
  // a used-up R2 budget (meter.js) must not break the library: the list is then built from D1 alone, uncached
  const soft = async (f) => { try { return await f(); } catch (e) { if (e?.extra?.budget) return null; throw e; } };
  const obj = await soft(() => env.FILES.get(key));
  if (obj && obj.customMetadata?.gen === g) return new Response(obj.body, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  const text = JSON.stringify(await build());
  await soft(() => env.FILES.put(key, text, { customMetadata: { gen: g }, httpMetadata: { contentType: 'application/json' } }));
  return new Response(text, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// ---------- read ----------
const ITEM_SELECT = `SELECT i.*, s.source AS s_source, s.pages AS s_pages, s.book AS s_book, s.version AS s_version, s.key AS s_key,
  c.source AS c_source, c.url AS c_url, c.key AS c_key, c.capo AS c_capo, c.version AS c_version, c.text AS c_text,
  m.version AS m_version, m.musicxml AS m_musicxml, m.musicxml_original AS m_musicxml_original, m.midi AS m_midi, m.pdf AS m_pdf, m.key AS m_key,
  m.bpm AS m_bpm, m.source AS m_source, m.group_id AS m_group_id, m.ai AS m_ai, m.source_url AS m_source_url, m.staves AS m_staves,
  m.vocal_audio AS m_vocal_audio, m.vocal_bpm AS m_vocal_bpm
  FROM item i LEFT JOIN sheet s ON s.item_id=i.id LEFT JOIN chord_chart c ON c.item_id=i.id LEFT JOIN score m ON m.item_id=i.id`;
const PREFIX = { sheet: 's_', chords: 'c_', score: 'm_' };

function shape(r, extra) {
  const it = { id: r.id, kind: r.kind };
  for (const [k, col] of Object.entries(ITEM_COLS)) it[k] = r[col] ?? null;
  it.zoom = zoomOut(r.zoom);
  it.deleted = r.deleted_at !== null && r.deleted_at !== undefined;
  const [, cols] = KIND_COLS[r.kind];
  const p = PREFIX[r.kind];
  const has = r[p + 'source'] !== null && r[p + 'source'] !== undefined || r[p + 'version'] !== null && r[p + 'version'] !== undefined;
  for (const [k, col] of Object.entries(cols)) it[k] = has ? (r[p + col] ?? null) : (KIND_DEFAULTS[r.kind][k] ?? null);
  it.tags = extra.tags.get(r.id) || [];
  if (r.kind === 'sheet') { const pg = extra.pages.get(r.id) || []; it.pageFiles = pg.map((x) => x.file); it.pageDates = pg.map((x) => x.captured_at); }
  if (extra.plays) { const pl = extra.plays.get(r.id); it.playCount = pl?.n || 0; it.lastPlayed = pl?.last || 0; it.hasStrokes = extra.strokes.has(r.id); }
  return it;
}

/** Items as the Mac's item_json. where: SQL on `i` (e.g. 'i.id=?'), binds. stats: playCount / lastPlayed / hasStrokes. */
export async function loadItems(env, where = '', binds = [], { stats = true } = {}) {
  const w = where ? ` WHERE ${where}` : '';
  const one = where.startsWith('i.id=');
  const sub = one ? ' WHERE item_id=?' : '';
  const sb = one ? binds : [];
  const q = [
    env.DB.prepare(`${ITEM_SELECT}${w} ORDER BY i.created_at DESC`).bind(...binds),
    env.DB.prepare(`SELECT it.item_id, it.tag FROM item_tag it JOIN tag ON tag.name=it.tag${one ? ' WHERE it.item_id=?' : ''} ORDER BY tag.rowid`).bind(...sb),
    env.DB.prepare(`SELECT item_id, file, captured_at FROM sheet_page${sub} ORDER BY item_id, page`).bind(...sb),
  ];
  if (stats) {
    q.push(env.DB.prepare(`SELECT item_id, COUNT(*) AS n, MAX(opened_at) AS last FROM play_session${sub} GROUP BY item_id`).bind(...sb));
    q.push(env.DB.prepare(`SELECT DISTINCT item_id FROM annotation WHERE strokes NOT IN ('[]','')${one ? ' AND item_id=?' : ''}`).bind(...sb));
  }
  const res = await env.DB.batch(q);
  const group = (rows, f) => { const m = new Map(); for (const r of rows) { if (!m.has(r.item_id)) m.set(r.item_id, []); m.get(r.item_id).push(f(r)); } return m; };
  const extra = { tags: group(res[1].results, (r) => r.tag), pages: group(res[2].results, (r) => r) };
  if (stats) { extra.plays = new Map(res[3].results.map((r) => [r.item_id, r])); extra.strokes = new Set(res[4].results.map((r) => r.item_id)); }
  return res[0].results.map((r) => shape(r, extra));
}

export async function getItem(env, id) {
  return (await loadItems(env, 'i.id=?', [id]))[0] || null;
}
export async function mustItem(env, id) {
  const it = await getItem(env, id);
  if (!it) throw new HttpError(404, 'No such item');
  return it;
}

// ---------- write ----------
export function checkVersion(kind, v) {
  v = typeof v === 'string' || v === null || v === undefined ? String(v || '').trim().toLowerCase() : v;
  const allowed = kind === 'score' ? SCORE_VERSIONS : SHEET_VERSIONS;
  if (!allowed.includes(v)) throw new HttpError(400, `version must be one of ${allowed.map((x) => `'${x}'`).join(', ')}`);
  return v;
}

/** Statements that insert / update one item from its JSON shape (db.write_item). */
export function writeItemStmts(env, it, { isNew }) {
  const kind = it.kind;
  if (isNew && kind !== 'chords' && !it.folder) it.folder = it.id;
  const [table, cols] = KIND_COLS[kind];
  const vals = {};
  for (const [k, col] of Object.entries(ITEM_COLS)) if (k in it) vals[col] = k === 'zoom' ? zoomIn(it[k]) : it[k];
  if ('deleted' in it && !('deletedAt' in it)) vals.deleted_at = it.deleted ? (it.deletedAt || now()) : null;
  const sub = {};
  for (const [k, col] of Object.entries(cols)) if (k in it) sub[col] = it[k];
  const out = [];
  if (isNew) {
    const v = { id: it.id, kind, ...vals };
    const defaults = Object.fromEntries(Object.entries(KIND_DEFAULTS[kind]).map(([k, x]) => [cols[k], x]));
    const s = { item_id: it.id, ...defaults, ...sub };
    out.push(env.DB.prepare(`INSERT INTO item(${Object.keys(v).join(',')}) VALUES (${Object.keys(v).map(() => '?').join(',')})`).bind(...Object.values(v).map(nn)));
    out.push(env.DB.prepare(`INSERT INTO ${table}(${Object.keys(s).join(',')}) VALUES (${Object.keys(s).map(() => '?').join(',')})`).bind(...Object.values(s).map(nn)));
  } else {
    if (Object.keys(vals).length) out.push(env.DB.prepare(`UPDATE item SET ${Object.keys(vals).map((k) => `${k}=?`).join(',')} WHERE id=?`).bind(...Object.values(vals).map(nn), it.id));
    if (Object.keys(sub).length) out.push(env.DB.prepare(`UPDATE ${table} SET ${Object.keys(sub).map((k) => `${k}=?`).join(',')} WHERE item_id=?`).bind(...Object.values(sub).map(nn), it.id));
  }
  if ('tags' in it) {
    const tags = [...new Set((it.tags || []).map((t) => String(t || '').trim()).filter(Boolean))];
    for (const t of tags) out.push(env.DB.prepare('INSERT OR IGNORE INTO tag(name) VALUES (?)').bind(t));
    out.push(env.DB.prepare('DELETE FROM item_tag WHERE item_id=?').bind(it.id));
    for (const t of tags) out.push(env.DB.prepare('INSERT INTO item_tag(item_id, tag) VALUES (?,?)').bind(it.id, t));
  }
  return out;
}
const nn = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v !== null && typeof v === 'object' ? JSON.stringify(v) : v);

export async function writeItem(env, it, opts) {
  const st = writeItemStmts(env, it, opts);
  if (st.length) await env.DB.batch(st);
}

// ---------- routes ----------
export async function listItems(request, env) {
  const u = new URL(request.url);
  const deleted = ['1', 'true'].includes(u.searchParams.get('deleted') || '');
  const kind = u.searchParams.get('kind');
  if (!deleted && !kind) return cached(env, 'items', () => loadItems(env, 'i.deleted_at IS NULL'));
  if (kind && !KIND_COLS[kind]) throw new HttpError(400, 'kind must be sheet, chords or score');
  return json(await loadItems(env, `(i.deleted_at IS NOT NULL) = ?${kind ? ' AND i.kind = ?' : ''}`, kind ? [deleted ? 1 : 0, kind] : [deleted ? 1 : 0]));
}

export async function exportAll(env) {
  const items = (await loadItems(env, '', [], { stats: false }));
  const [tags, plays, jobs, acts, ann, settings] = await env.DB.batch([
    env.DB.prepare('SELECT name FROM tag ORDER BY rowid'),
    env.DB.prepare('SELECT item_id, opened_at, closed_at FROM play_session ORDER BY opened_at'),
    env.DB.prepare('SELECT * FROM job ORDER BY started_at DESC'),
    env.DB.prepare('SELECT id, type, title, detail, at, undo, undone_at, undone_by, undo_of, final_at FROM activity ORDER BY at DESC LIMIT 500'),
    env.DB.prepare('SELECT item_id, page, strokes FROM annotation'),
    env.DB.prepare('SELECT key, value FROM setting'),
  ]);
  const { jobJson } = await import('./jobs.js');
  const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
  return {
    version: 6, app: 'meowsic-2', cloud: true, exportedAt: now(), items,
    tags: tags.results.map((r) => r.name),
    plays: plays.results.map((r) => ({ itemId: r.item_id, openedAt: r.opened_at, closedAt: r.closed_at })),
    jobs: jobs.results.map(jobJson),
    activity: acts.results.map((r) => ({ ...r, status: 'done' })),
    annotations: Object.fromEntries(ann.results.map((r) => [`${r.item_id}:${r.page}`, parse(r.strokes, [])])),
    printed: Object.fromEntries(items.filter((i) => i.printedAt).map((i) => [i.id, i.printedAt])),
    settings: Object.fromEntries(settings.results.map((r) => [r.key, parse(r.value, null)])),
  };
}

export const getBackup = (env) => cached(env, 'backup', () => exportAll(env));

function noEmptyChart(kind, source, text) {
  if (kind === 'chords' && WEB_CHORDS.includes(source) && !String(text || '').trim()) throw new HttpError(400, 'This chord chart has no chords or words. Fetch the song again.');
}

export async function createItem(request, env) {
  const body = await readJson(request, LIMITS.musicxml + LIMITS.json);
  if (body.fromItemId) {
    const { newVersionFromText } = await import('./scores.js');
    return json(await newVersionFromText(env, body, body.session || request.headers.get(EDIT_HEADER)), 201);
  }
  const kind = body.kind;
  if (!KIND_COLS[kind] || !String(body.title || '').trim()) throw new HttpError(400, 'kind (sheet|chords|score) and title are required');
  noEmptyChart(kind, body.source, body.text);
  const t = now(), prefix = { sheet: 's', chords: 'c', score: 'm' }[kind];
  const want = String(body.id || '');
  const ok = new RegExp(`^${prefix}-[a-z0-9]{3,16}$`).test(want) && !(await env.DB.prepare('SELECT 1 FROM item WHERE id=?').bind(want).first());
  let text = body.musicxmlText;
  if (kind === 'chords' && !body.originAt) body.originAt = t;
  if (kind === 'score') {
    body.ai = body.ai ? 1 : 0;
    if (NOT_ARTIST.includes(String(body.artist || '').trim())) body.artist = '';
    if (text !== undefined && text !== null) checkXmlText(text);
  } else delete body.ai;
  if ('version' in body) body.version = checkVersion(kind, body.version);
  const it = { tags: [], createdAt: t, updatedAt: t };
  for (const [k, v] of Object.entries(body)) if (!['folder', 'musicxmlText', 'id', 'kind', 'pageFiles', 'pageDates', 'playCount', 'lastPlayed', 'hasStrokes', 'deleted', 'fromServer', 'lines'].includes(k) && (k in ITEM_COLS || k in KIND_COLS[kind][1] || k === 'tags')) it[k] = v;
  if (kind === 'sheet') it.pages = 0; // pages come with uploads (POST /api/sheets)
  Object.assign(it, { id: ok ? want : uid(prefix), kind });
  await writeItem(env, it, { isNew: true });
  if (kind === 'score' && typeof text === 'string') {
    const { putScoreText } = await import('./scores.js');
    await putScoreText(env, it.id, `${it.id}.musicxml`, text);
    await env.DB.prepare('UPDATE score SET musicxml=?, staves=? WHERE item_id=?').bind(`${it.id}.musicxml`, stavesOf(text), it.id).run();
  }
  if (kind === 'score' && it.ai) await recordUndo(env, 'ai-score', { op: 'created', ids: [it.id], titles: [it.title] }, it.title, 'AI music added');
  return json(await getItem(env, it.id), 201);
}

export function checkXmlText(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('<') || !/<score-(partwise|timewise)\b/.test(text.slice(0, 4096 * 4))) throw new HttpError(400, 'Not a MusicXML score (score-partwise)');
}
export function stavesOf(text) {
  const m = /<staves>\s*(\d+)\s*<\/staves>/.exec(text);
  return m ? Number(m[1]) : 1;
}

export async function patchItem(request, env, id) {
  const it = await mustItem(env, id);
  const body = await readJson(request, LIMITS.json * 2);
  const patch = {};
  for (const [k, v] of Object.entries(body)) {
    if (['id', 'kind', 'createdAt', 'deleted', 'deletedAt', 'folder', 'book', 'ai', 'staves', 'vocalAudio', 'vocalBpm', 'musicxml', 'musicxmlOriginal', 'midi', 'pdf', 'pageFiles', 'pageDates', 'pages'].includes(k)) continue;
    if (k in ITEM_COLS || k in KIND_COLS[it.kind][1] || k === 'tags') patch[k] = v;
  }
  if ('version' in patch) patch.version = checkVersion(it.kind, patch.version);
  if ('text' in patch) noEmptyChart(it.kind, patch.source ?? it.source, patch.text);
  if ('key' in patch) patch.key = String(patch.key || '').trim();
  for (const k of ['artist', 'album']) if (k in patch) patch[k] = String(patch[k] || '').split(/\s+/).filter(Boolean).join(' ').slice(0, 200);
  if ('title' in patch) { patch.title = String(patch.title || '').trim().slice(0, 300); if (!patch.title) delete patch.title; }
  const st = fieldsStep(it, patch);
  if (st) await recordUndo(env, 'edit', st, editTitle, editDetail, { group: 'edit', window: 3000 });
  const stamp = Object.keys(patch).length && Object.keys(patch).every((k) => VIEW_ONLY.has(k)) ? {} : { updatedAt: now() };
  await writeItem(env, { ...patch, id, kind: it.kind, ...stamp }, { isNew: false });
  return json(await getItem(env, id));
}

const idsOf = (body) => (typeof body.ids === 'string' ? [body.ids] : Array.isArray(body.ids) ? body.ids.map(String).slice(0, 2000) : []);
const summary = (titles) => [titles.length > 1 ? `${titles.length} items` : titles[0], titles.join(', ')];

async function act(env, body, type, step, titles) {
  const a = body.act && typeof body.act === 'object' ? body.act : {};
  const [t, d] = summary(titles);
  await recordUndo(env, a.id || a.type || type, step, a.title || t, a.detail || d, { type: a.type || type });
}

export async function trash(request, env, body = null, { quiet = false } = {}) {
  body ||= await readJson(request);
  const ids = idsOf(body);
  if (request) for (const i of ids) await checkLock(env, i, request.headers.get(EDIT_HEADER));
  const titles = [], done = [];
  const t = now();
  for (const i of ids) {
    const r = await env.DB.prepare('UPDATE item SET deleted_at=? WHERE id=? AND deleted_at IS NULL RETURNING title').bind(t, i).first();
    if (r) { titles.push(r.title); done.push(i); }
  }
  if (titles.length && !quiet) await act(env, body, 'bin', { op: 'trash', ids: done, titles }, titles);
  return { ok: true, count: titles.length };
}

export async function restore(request, env, body = null, { quiet = false } = {}) {
  body ||= await readJson(request);
  const titles = [], done = [];
  for (const i of idsOf(body)) {
    const r = await env.DB.prepare('UPDATE item SET deleted_at=NULL WHERE id=? AND deleted_at IS NOT NULL RETURNING title').bind(i).first();
    if (r) { titles.push(r.title); done.push(i); }
  }
  if (titles.length && !quiet) await act(env, body, 'restore', { op: 'restore', ids: done, titles }, titles);
  return { ok: true, count: titles.length };
}

export async function purge(request, env) {
  const body = await readJson(request);
  const titles = [];
  for (const i of idsOf(body)) {
    // only items already in the Trash are deleted for good (Manage → Trash)
    const r = await env.DB.prepare('DELETE FROM item WHERE id=? AND deleted_at IS NOT NULL RETURNING title').bind(i).first();
    if (!r) continue;
    titles.push(r.title);
    await deletePrefix(env, `items/${i}/`);
    await env.DB.prepare('DELETE FROM item_file WHERE item_id=?').bind(i).run();
  }
  if (titles.length) await act(env, body, 'delete', { none: 'Deleted for good — the files are gone, there is nothing to bring back.' }, titles);
  return json({ ok: true, count: titles.length });
}

export async function deletePrefix(env, prefix) {
  let cursor;
  do {
    const l = await env.FILES.list({ prefix, cursor, limit: 500 });
    if (l.objects.length) await env.FILES.delete(l.objects.map((o) => o.key));
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
}

export async function setVersions(request, env) {
  const body = await readJson(request);
  const v = checkVersion('sheet', body.version);
  for (const id of idsOf(body)) await checkLock(env, id, request.headers.get(EDIT_HEADER)); // 423 while it is being edited (F10)
  const done = [], steps = [];
  let skipped = 0;
  for (const id of idsOf(body)) {
    const it = await getItem(env, id);
    if (!it || !['sheet', 'chords'].includes(it.kind)) { skipped++; continue; }
    const st = fieldsStep(it, { version: v });
    if (st) steps.push(st);
    await writeItem(env, { id, kind: it.kind, version: v, updatedAt: now() }, { isNew: false });
    done.push(await getItem(env, id));
  }
  if (steps.length) await recordUndo(env, 'version', steps, editTitle, `version → ${v ? v[0].toUpperCase() + v.slice(1) : 'none'}`);
  return json({ count: done.length, skipped, items: done });
}

export async function markPrinted(request, env) {
  const body = await readJson(request);
  const t = now();
  const ids = idsOf(body);
  if (ids.length) await env.DB.batch(ids.map((i) => env.DB.prepare('UPDATE item SET printed_at=? WHERE id=?').bind(t, i)));
  return json({ ok: true });
}

// ---------- tags ----------
export async function listTags(env) {
  const r = await env.DB.prepare(`SELECT tag.name, COUNT(item.id) AS n FROM tag LEFT JOIN item_tag ON item_tag.tag = tag.name
    LEFT JOIN item ON item.id = item_tag.item_id AND item.deleted_at IS NULL GROUP BY tag.name ORDER BY tag.rowid`).all();
  return json(r.results.map((x) => ({ name: x.name, count: x.n })));
}
export async function addTag(request, env) {
  const name = String((await readJson(request)).name || '').trim().slice(0, 100);
  if (!name) throw new HttpError(400, 'name is required');
  await env.DB.prepare('INSERT OR IGNORE INTO tag(name) VALUES (?)').bind(name).run();
  return json({ name }, 201);
}
async function tagsNow(env, ids) {
  const m = new Map();
  for (const i of ids) { const it = await getItem(env, i); if (it) m.set(i, it); }
  return m;
}
async function logTags(env, before, type, title, body) {
  const steps = [];
  for (const [i, it] of before) { const now_ = await getItem(env, i); const st = now_ && fieldsStep(it, { tags: now_.tags }); if (st) steps.push(st); }
  if (!steps.length) return;
  const a = body.act && typeof body.act === 'object' ? body.act : {};
  if (a.id) await recordUndo(env, a.id, steps, a.title || title, a.detail || editDetail, { type: a.type || type });
  else await recordUndo(env, type, steps, type === 'tags' ? (s) => `${title} · ${editTitle(s)}` : title, editDetail);
}
export async function renameTag(request, env, name) {
  const body = await readJson(request);
  const to = String(body.to || '').trim().slice(0, 100);
  if (!to) throw new HttpError(400, 'to is required');
  if (to === name) return json({ name: to });
  if (!(await env.DB.prepare('SELECT 1 FROM tag WHERE name=?').bind(name).first())) throw new HttpError(404, 'No such tag');
  const ids = (await env.DB.prepare('SELECT item_id FROM item_tag WHERE tag=?').bind(name).all()).results.map((r) => r.item_id);
  const before = await tagsNow(env, ids);
  if (await env.DB.prepare('SELECT 1 FROM tag WHERE name=?').bind(to).first()) {
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO item_tag(item_id, tag) SELECT item_id, ? FROM item_tag WHERE tag=?').bind(to, name),
      env.DB.prepare('DELETE FROM tag WHERE name=?').bind(name),
    ]);
  } else await env.DB.prepare('UPDATE tag SET name=? WHERE name=?').bind(to, name).run();
  await logTags(env, before, 'tag-rename', `Tag “${name}” → “${to}”`, body);
  return json({ name: to });
}
export async function deleteTag(env, name) {
  const ids = (await env.DB.prepare('SELECT item_id FROM item_tag WHERE tag=?').bind(name).all()).results.map((r) => r.item_id);
  const before = await tagsNow(env, ids);
  await env.DB.prepare('DELETE FROM tag WHERE name=?').bind(name).run();
  await logTags(env, before, 'tag-delete', `Tag “${name}” deleted`, {});
  return json({ ok: true });
}
export async function setTags(request, env) {
  const body = await readJson(request);
  const add = (body.add || []).map((t) => String(t).trim().slice(0, 100)).filter(Boolean);
  const remove = (body.remove || []).map(String);
  const ids = idsOf(body);
  for (const i of ids) await checkLock(env, i, request.headers.get(EDIT_HEADER)); // 423 while it is being edited (F10)
  const before = await tagsNow(env, ids);
  const st = add.map((t) => env.DB.prepare('INSERT OR IGNORE INTO tag(name) VALUES (?)').bind(t));
  for (const i of ids) {
    for (const t of remove) st.push(env.DB.prepare('DELETE FROM item_tag WHERE item_id=? AND tag=?').bind(i, t));
    for (const t of add) st.push(env.DB.prepare('INSERT OR IGNORE INTO item_tag(item_id, tag) SELECT id, ? FROM item WHERE id=?').bind(t, i));
  }
  if (st.length) await env.DB.batch(st);
  await logTags(env, before, 'tags', [...add.map((t) => `+${t}`), ...remove.map((t) => `−${t}`)].join(' ') || 'Tags', body);
  return json({ ok: true });
}

// ---------- plays, ink ----------
export async function listPlays(request, env) {
  const id = new URL(request.url).searchParams.get('item_id');
  const r = id ? await env.DB.prepare('SELECT item_id, opened_at, closed_at FROM play_session WHERE item_id=? ORDER BY opened_at').bind(id).all()
    : await env.DB.prepare('SELECT item_id, opened_at, closed_at FROM play_session ORDER BY opened_at').all();
  return json(r.results.map((x) => ({ itemId: x.item_id, openedAt: x.opened_at, closedAt: x.closed_at })));
}
export async function logPlay(request, env) {
  const b = await readJson(request);
  const o = Math.trunc(Number(b.openedAt)), c = Math.trunc(Number(b.closedAt));
  if (!Number.isFinite(o) || !Number.isFinite(c)) throw new HttpError(400, 'openedAt and closedAt (ms) are required');
  if (c - o < 10000) return json({ ok: true, logged: false });
  await mustItem(env, String(b.itemId));
  await env.DB.prepare('INSERT INTO play_session(item_id, opened_at, closed_at) VALUES (?,?,?)').bind(String(b.itemId), o, c).run();
  return json({ ok: true, logged: true });
}
export async function allStrokes(env, id) {
  const r = await env.DB.prepare('SELECT page, strokes FROM annotation WHERE item_id=?').bind(id).all();
  return json(Object.fromEntries(r.results.map((x) => [x.page, JSON.parse(x.strokes)])));
}
export async function getStrokes(env, id, page) {
  const r = await env.DB.prepare('SELECT strokes FROM annotation WHERE item_id=? AND page=?').bind(id, page).first();
  return json(r ? JSON.parse(r.strokes) : []);
}
export async function putStrokes(request, env, id, page) {
  await mustItem(env, id);
  page = String(page);
  if (!/^[0-9]{1,4}$/.test(page) || Number(page) > QUOTA.inkPages) throw new HttpError(400, 'Bad page'); // F6: no free-form keys
  const body = await readJson(request, QUOTA.inkPage);
  if (!Array.isArray(body)) throw new HttpError(400, 'A JSON list of strokes is required');
  const text = JSON.stringify(body);
  if (text.length > QUOTA.inkPage) throw tooBig('The ink on this page', QUOTA.inkPage);
  const other = (await env.DB.prepare('SELECT COALESCE(SUM(LENGTH(strokes)), 0) AS n FROM annotation WHERE item_id=? AND page<>?').bind(id, page).first()).n;
  if (other + text.length > QUOTA.inkItem) throw tooBig('The ink on this item', QUOTA.inkItem);
  await env.DB.prepare('INSERT OR REPLACE INTO annotation(item_id, page, strokes) VALUES (?,?,?)').bind(id, page, text).run();
  return json({ ok: true });
}

// ---------- settings, activity row from the UI ----------
export async function getSettings(env) {
  const r = await env.DB.prepare('SELECT key, value FROM setting').all();
  return json(Object.fromEntries(r.results.map((x) => [x.key, JSON.parse(x.value)])));
}
export async function putSettings(request, env) {
  const body = await readJson(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'A JSON object of settings is required');
  const st = [];
  let added = 0;
  const keys = Object.keys(body).slice(0, 100);
  for (const k of keys) {
    const v = body[k];
    if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(k)) throw new HttpError(400, 'Bad setting name');
    const val = JSON.stringify(v);
    if (v !== null && val.length > QUOTA.setting) throw tooBig(`The setting ${k}`, QUOTA.setting); // F6
    if (v !== null) added += val.length;
    st.push(v === null ? env.DB.prepare('DELETE FROM setting WHERE key=?').bind(k) : env.DB.prepare('INSERT OR REPLACE INTO setting VALUES (?,?)').bind(k, val));
  }
  const cur = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(value)), 0) AS b FROM setting WHERE key NOT IN (${keys.map(() => '?').join(',') || "''"})`).bind(...keys).first();
  if (cur.n + keys.length > QUOTA.settingKeys || cur.b + added > QUOTA.settingsTotal) throw tooBig('All settings together', QUOTA.settingsTotal);
  if (st.length) await env.DB.batch(st);
  return getSettings(env);
}

// ---------- feedback (feedback.py) ----------
const FB_STATUSES = ['new', 'in_progress', 'fixed', 'wontfix'], FB_LOCKED = ['fixed', 'wontfix'];
const fbJson = (r) => {
  let ctx = {}; try { ctx = JSON.parse(r.context || '{}'); } catch {}
  return { item: r.item_id ? { id: r.item_id, kind: r.item_kind, title: r.item_title } : null, context: ctx, id: r.id, text: r.text, createdAt: r.created_at,
    updatedAt: r.updated_at, status: r.status, fixedAt: r.fixed_at, fixNote: r.fix_note, device: r.device, removedAt: r.removed_at, locked: FB_LOCKED.includes(r.status) };
};
async function fbGet(env, id) {
  const r = await env.DB.prepare('SELECT * FROM feedback WHERE id=?').bind(id).first();
  if (!r) throw new HttpError(404, 'No such feedback');
  return r;
}
const fbText = (v) => { const t = typeof v === 'string' ? v.trim() : ''; if (!t) throw new HttpError(400, 'Feedback text is empty'); return t.slice(0, 20000); };
const fbHistory = (env, r, change) => env.DB.prepare('INSERT INTO feedback_history(feedback_id, change, text, status, fix_note, at) VALUES (?,?,?,?,?,?)').bind(r.id, change, r.text, r.status, r.fix_note, now());

export async function listFeedback(request, env) {
  const removed = ['1', 'true'].includes(new URL(request.url).searchParams.get('removed') || '');
  const r = await env.DB.prepare(`SELECT * FROM feedback${removed ? '' : ' WHERE removed_at IS NULL'} ORDER BY created_at DESC, rowid DESC`).all();
  return json(r.results.map(fbJson));
}
export async function getFeedback(env, id) {
  const r = fbJson(await fbGet(env, id));
  r.history = (await env.DB.prepare('SELECT change, text, status, fix_note AS fixNote, at FROM feedback_history WHERE feedback_id=? ORDER BY id').bind(id).all()).results;
  return json(r);
}
export async function addFeedback(request, env) {
  const b = await readJson(request, LIMITS.feedback);
  const text = fbText(b.text);
  const id = String(b.id || '').slice(0, 64) || uid('fb');
  const old = await env.DB.prepare('SELECT * FROM feedback WHERE id=?').bind(id).first();
  if (old) return json(fbJson(old), 201);
  const t = now();
  const at = Number.isInteger(b.createdAt) && b.createdAt > 0 && b.createdAt <= t + 60000 ? b.createdAt : t;
  const item = b.item && typeof b.item === 'object' ? b.item : {};
  let ctx = JSON.stringify(b.context && typeof b.context === 'object' ? b.context : {});
  if (ctx.length > 4000) ctx = '{}';
  await env.DB.prepare('INSERT INTO feedback(id, text, created_at, updated_at, status, device, item_id, item_kind, item_title, context) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(id, text, at, t, 'new', String(b.device || '').slice(0, 60), String(item.id || '').slice(0, 120), String(item.kind || '').slice(0, 20), String(item.title || '').slice(0, 300), ctx).run();
  return json(fbJson(await fbGet(env, id)), 201);
}
export async function patchFeedback(request, env, id) {
  let r = await fbGet(env, id);
  const b = await readJson(request, LIMITS.feedback);
  if (r.removed_at !== null) throw new HttpError(409, 'This feedback was removed');
  const t = now();
  if ('text' in b) {
    if (FB_LOCKED.includes(r.status)) throw new HttpError(409, 'Fixed feedback can no longer be edited');
    const text = fbText(b.text);
    if (text !== r.text) { await env.DB.batch([fbHistory(env, r, 'edit'), env.DB.prepare('UPDATE feedback SET text=?, updated_at=? WHERE id=?').bind(text, t, id)]); r = await fbGet(env, id); }
  }
  if ('status' in b || 'fixNote' in b) {
    const st = b.status ?? r.status;
    if (!FB_STATUSES.includes(st)) throw new HttpError(400, `status must be one of ${FB_STATUSES.join(', ')}`);
    const note = String(b.fixNote ?? r.fix_note ?? '');
    if (st !== r.status || note !== r.fix_note) {
      const fixedAt = FB_LOCKED.includes(st) ? (r.fixed_at || t) : null;
      await env.DB.batch([fbHistory(env, r, 'status'), env.DB.prepare('UPDATE feedback SET status=?, fix_note=?, fixed_at=?, updated_at=? WHERE id=?').bind(st, note, fixedAt, t, id)]);
    }
  }
  return json(fbJson(await fbGet(env, id)));
}
export async function removeFeedback(env, id) {
  const r = await fbGet(env, id);
  if (FB_LOCKED.includes(r.status)) throw new HttpError(409, 'Fixed feedback can no longer be removed');
  if (r.removed_at === null) { const t = now(); await env.DB.batch([fbHistory(env, r, 'remove'), env.DB.prepare('UPDATE feedback SET removed_at=?, updated_at=? WHERE id=?').bind(t, t, id)]); }
  return json(fbJson(await fbGet(env, id)));
}

// ---------- failures (failures.py: list + retry of failed jobs) ----------
export async function listFailures(request, env) {
  const limit = Math.max(1, Math.min(Number(new URL(request.url).searchParams.get('limit')) || 50, 500));
  const rows = (await env.DB.prepare('SELECT * FROM failure ORDER BY at DESC LIMIT ?').bind(limit).all()).results;
  const total = (await env.DB.prepare('SELECT COUNT(*) AS n FROM failure').first()).n;
  const jobs = new Map();
  for (const r of rows) if (r.retry_job) { const j = await env.DB.prepare('SELECT status FROM job WHERE id=?').bind(r.retry_job).first(); if (j) jobs.set(r.retry_job, j.status); }
  const parse = (s) => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
  return json({ rows: rows.map((r) => ({ id: r.id, at: r.at, source: r.source, name: r.name, refs: parse(r.refs), jobId: r.job_id, stage: r.stage, error: r.error, trace: r.trace,
    canRetry: !!r.retry, retriedAt: r.retried_at, retryJob: r.retry_job, retryStatus: jobs.get(r.retry_job) ?? null, origin: r.origin })), total });
}
