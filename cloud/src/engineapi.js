// The read-only halves of features whose work runs in the browser engine (web/js/engine/local.js): what the Mac's
// endpoint answered from its DB / item folder, without any MusicXML processing (10 ms CPU per request).
//   GET /api/items/{id}/simplepiano -> {allowed, why, defaults, transcribed, cloud} (simplepiano_api.can_simplify;
//       `main` (music21) is off by default here: in the cloud it is a Mac job, see jobs.js 'simplepiano')
//   GET /api/items/{id}/check       -> the kept check (check.json from an omr job) with page picture urls, or {none}
//       (barcheck_api.get_check without `open` / `sha`: the page works those out from the MusicXML in the engine)
import { HttpError, json } from './http.js';
import { mustItem } from './library.js';
import { itemKey } from './scores.js';

const FROM_AUDIO = /^(YouTube|Facebook|Audio file)\b/;
const SP_TAG = 'Simple piano';

/** simplepiano.transcribed: a transcribe job made it, its source says so, or it is a Simple piano copy of one. */
async function transcribed(env, it, seen = new Set()) {
  if (it.kind !== 'score') return false;
  seen.add(it.id);
  if (await env.DB.prepare("SELECT 1 FROM job WHERE kind='transcribe' AND result LIKE ? LIMIT 1").bind(`%"${it.id}"%`).first()) return true;
  if (!it.ai && FROM_AUDIO.test(it.source || '') && (it.sourceUrl || String(it.source).startsWith('Audio file'))) return true;
  if ((it.tags || []).includes(SP_TAG) && it.groupId) {
    const ids = (await env.DB.prepare('SELECT item_id FROM score WHERE group_id=? LIMIT 50').bind(it.groupId).all()).results.map((r) => r.item_id);
    for (const i of ids) {
      if (seen.has(i)) continue;
      const { getItem } = await import('./library.js');
      const o = await getItem(env, i);
      if (o && !(o.tags || []).includes(SP_TAG) && (await transcribed(env, o, seen))) return true;
    }
  }
  return false;
}

export async function simplePianoInfo(env, id) {
  const it = await mustItem(env, id);
  const ok = it.kind === 'score' && !!it.musicxml;
  const heard = ok && (await transcribed(env, it));
  return json({ allowed: ok, why: ok ? null : 'Not a score with MusicXML', transcribed: heard, cloud: true,
    defaults: { level: heard ? 60 : 0, main: false, staccato: heard, grace: heard, marks: false } });
}

// check data names: from an omr job "<version>.check.json" + "<version>.check-p<N>.jpg" (mac.js keeps the names);
// from the exporter (the Mac's folder) "<folder> check.json" + "<folder> check p<N>.jpg"
const CHECK_JSON = /(^|[ .])check\.json$/;

export async function getCheck(env, id) {
  const it = await mustItem(env, id);
  if (it.kind !== 'score') throw new HttpError(400, 'Not a score');
  const rows = (await env.DB.prepare("SELECT name, key FROM item_file WHERE item_id=? AND name LIKE '%check%' LIMIT 200").bind(id).all()).results;
  const f = rows.filter((r) => CHECK_JSON.test(r.name)).sort((a, b) => a.name.localeCompare(b.name))[0];
  const none = { none: true, bars: [], pages: [], open: [] };
  if (!f) return json(none);
  const obj = await env.FILES.get(f.key || itemKey(id, f.name));
  if (!obj) return json(none);
  let data;
  try { data = JSON.parse(await obj.text()); } catch { return json(none); }
  if (!data || typeof data !== 'object') return json(none);
  const names = new Set(rows.map((r) => r.name));
  const stem = f.name.replace(CHECK_JSON, '');
  for (const pg of Array.isArray(data.pages) ? data.pages : []) {
    const n = Number(pg.page);
    const cand = [typeof pg.file === 'string' ? pg.file : '', `${stem}.check-p${n}.jpg`, `${stem} check p${n}.jpg`].find((x) => x && names.has(x));
    pg.url = cand ? `/api/items/${encodeURIComponent(id)}/file/${encodeURIComponent(cand)}` : null;
  }
  return json({ ...data, cloud: true });
}
