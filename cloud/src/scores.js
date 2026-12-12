// Score MusicXML in R2 (items/<id>/<id>.musicxml, items/<id>/<id> (original).musicxml), with an ETag so no save is
// ever lost: GET gives ETag; PUT needs If-Match (428 without, 412 when the score changed meanwhile); the edit lock
// (423) is checked first by index.js. Every save keeps the file before in R2 history/<id>/<ms>-<name> and logs an
// Activities row whose Undo (24 h) puts it back.
//
// The Mac also does XML work on save / revert (keep the file's header + credits, carry lyrics onto the original
// notes). That is Python (scorecarry.py) and runs in the browser engine (stream M-PY), which then PUTs the result.
import { HttpError, json, now, readText, sha256Hex, uid, LIMITS } from './http.js';
import { recordUndo } from './undo.js';
import { mustItem, getItem, writeItem, checkXmlText, stavesOf, checkVersion } from './library.js';
import { checkLock } from './editsafe.js';

const XML_TYPE = 'application/vnd.recordare.musicxml+xml';
export const itemKey = (id, name) => `items/${id}/${name}`;

function etagList(h) {
  return String(h || '').split(',').map((s) => s.trim().replace(/^W\//, '').replace(/^"|"$/g, '')).filter(Boolean);
}

export async function putScoreText(env, id, name, text, opts = {}) {
  const sha = await sha256Hex(text);
  const obj = await env.FILES.put(itemKey(id, name), text, { httpMetadata: { contentType: XML_TYPE }, customMetadata: { sha256: sha }, ...opts });
  if (!obj) return null;
  await env.DB.prepare(`INSERT INTO item_file(item_id, name, key, size, type, sha256, updated_at) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(item_id, name) DO UPDATE SET size=excluded.size, sha256=excluded.sha256, updated_at=excluded.updated_at`)
    .bind(id, name, itemKey(id, name), obj.size, XML_TYPE, sha, now()).run();
  return { obj, sha };
}

async function score(env, id) {
  const it = await mustItem(env, id);
  if (it.kind !== 'score') throw new HttpError(400, 'Not a score');
  return it;
}

/** The current file of a score: {it, name, sha, etag} or null. */
export async function scoreState(env, id) {
  const it = await getItem(env, id);
  if (!it || it.kind !== 'score' || !it.musicxml) return null;
  const h = await env.FILES.head(itemKey(id, it.musicxml));
  if (!h) return null;
  let sha = h.customMetadata?.sha256;
  if (!sha) sha = await sha256Hex(await (await env.FILES.get(itemKey(id, it.musicxml))).text());
  return { it, name: it.musicxml, sha, etag: h.etag };
}

export async function getMusicXml(request, env, id) {
  const it = await score(env, id);
  const original = ['1', 'true'].includes(new URL(request.url).searchParams.get('original') || '');
  const name = original ? it.musicxmlOriginal : it.musicxml;
  if (!name) throw new HttpError(404, 'No MusicXML');
  const obj = await env.FILES.get(itemKey(id, name), { onlyIf: request.headers });
  if (!obj) throw new HttpError(404, 'No MusicXML');
  const headers = { 'Content-Type': XML_TYPE, ETag: obj.httpEtag, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox" };
  if (!('body' in obj) || !obj.body) return new Response(null, { status: 304, headers });
  return new Response(obj.body, { headers });
}

// X-Meowsic-What (URL-encoded, from the browser engine): what the save did, for the Activities row (no lyric text is sent)
function what(request) {
  try { return decodeURIComponent(request.headers.get('x-meowsic-what') || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 300); } catch { return ''; }
}

// X-Meowsic-Act (from the browser engine): which feature saved, so the Activities row reads as on the Mac
// (simplepiano_api / barcheck_api / lyrics_api record_undo types). Anything else is a note edit.
export const ACTS = {
  'edit-notes': 'Edited notes', 'simple-piano': 'Simple piano', 'bar-check': 'Checked a bar', 'lyrics-fit': 'Fitted lyrics', credit: 'Credits',
};
function act(request) {
  const a = String(request.headers.get('x-meowsic-act') || '').trim();
  return Object.hasOwn(ACTS, a) ? a : 'edit-notes';
}

async function keepHistory(env, id, name, text) {
  const key = `history/${id}/${now()}-${crypto.randomUUID().slice(0, 8)}-${name}`;
  await env.FILES.put(key, text, { httpMetadata: { contentType: XML_TYPE } });
  return key;
}

export async function putMusicXml(request, env, id) {
  const it = await score(env, id);
  const ifMatch = request.headers.get('if-match');
  if (!ifMatch) throw new HttpError(428, 'If-Match is required: send the ETag you got with the score (GET …/musicxml).');
  const text = await readText(request, LIMITS.musicxml);
  if (!text.trim()) throw new HttpError(400, 'Empty MusicXML');
  checkXmlText(text);
  const name = it.musicxml || `${id}.musicxml`;
  const cur = await env.FILES.get(itemKey(id, name));
  const tags = etagList(ifMatch);
  if (cur ? !tags.includes(cur.etag) : !tags.includes('*')) { // 'If-Match: *' only creates (F10): it never overwrites a score
    throw new HttpError(412, 'The score was changed by someone else since you opened it. Nothing was saved: reload it (your edits are kept in the draft).', { etag: cur?.httpEtag || null });
  }
  const curText = cur ? await cur.text() : null;
  let orig = it.musicxmlOriginal;
  if (!orig && curText !== null) { orig = `${id} (original).musicxml`; await putScoreText(env, id, orig, curText); }
  const before = curText !== null ? await keepHistory(env, id, name, curText) : null;
  const put = await putScoreText(env, id, name, text, cur ? { onlyIf: { etagMatches: cur.etag } } : {});
  if (!put) { if (before) await env.FILES.delete(before); throw new HttpError(412, 'The score was changed by someone else meanwhile. Nothing was saved.'); }
  const staves = stavesOf(text);
  await env.DB.batch([
    env.DB.prepare('UPDATE score SET musicxml=?, musicxml_original=?, staves=? WHERE item_id=?').bind(name, orig || null, staves, id),
    env.DB.prepare('UPDATE item SET updated_at=? WHERE id=?').bind(now(), id),
  ]);
  let activity = null;
  if (before) {
    const beforeSha = await sha256Hex(curText);
    const a = act(request);
    activity = await recordUndo(env, a, { op: 'musicxml', id, title: it.title, file: name, before, beforeSha, afterSha: put.sha },
      `${ACTS[a]}: ${it.title}`, what(request) || 'Notes saved; Undo puts back the score as it was before',
      a === 'edit-notes' ? { group: `xml:${id}`, window: 10 * 60_000 } : {});
  }
  return json({ ok: true, item: await getItem(env, id), musicxml: name, musicxmlOriginal: orig || null, staves, etag: put.obj.httpEtag, activity }, 200, { ETag: put.obj.httpEtag });
}

export async function revertMusicXml(request, env, id) {
  const it = await score(env, id);
  if (!it.musicxmlOriginal) throw new HttpError(409, 'Nothing to revert');
  const orig = await env.FILES.get(itemKey(id, it.musicxmlOriginal));
  if (!orig) throw new HttpError(409, 'The original file is missing');
  const origText = await orig.text();
  const cur = await env.FILES.get(itemKey(id, it.musicxml));
  const curText = cur ? await cur.text() : null;
  const before = curText !== null ? await keepHistory(env, id, it.musicxml, curText) : null;
  const put = await putScoreText(env, id, it.musicxml, origText, cur ? { onlyIf: { etagMatches: cur.etag } } : {});
  if (!put) throw new HttpError(412, 'The score changed meanwhile. Nothing was reverted.');
  const staves = stavesOf(origText);
  await env.DB.batch([
    env.DB.prepare('UPDATE score SET staves=? WHERE item_id=?').bind(staves, id),
    env.DB.prepare('UPDATE item SET updated_at=? WHERE id=?').bind(now(), id),
  ]);
  let activity = null;
  if (before) activity = await recordUndo(env, 'edit-notes', { op: 'musicxml', id, title: it.title, file: it.musicxml, before, beforeSha: await sha256Hex(curText), afterSha: put.sha },
    `Reverted note edits: ${it.title}`, 'Back to the original notes; Undo puts back the score before');
  return json({ ok: true, staves, activity, kept: null, etag: put.obj.httpEtag }, 200, { ETag: put.obj.httpEtag });
}

/** Undo of a musicxml step: the history copy goes back in place. */
export async function restoreHistory(env, step) {
  const h = await env.FILES.get(step.before);
  if (!h) throw new HttpError(409, { message: 'The copy before is no longer kept', reason: 'final' });
  await putScoreText(env, step.id, step.file, await h.text());
  await env.DB.prepare('UPDATE item SET updated_at=? WHERE id=?').bind(now(), step.id).run();
}

const MADE = { 'simple-piano': { tag: 'Simple piano', act: 'simple-piano' }, 'lyrics-fit': { tag: 'Lyrics added', act: 'lyrics-fit' } };

/** POST /api/items {fromItemId, musicxmlText, version?, title?, note?, artist?}: a new version of a score (items._version_of). */
export async function newVersionFromText(env, body, session) {
  const src = await mustItem(env, String(body.fromItemId));
  if (src.kind !== 'score' || src.deleted) throw new HttpError(400, 'fromItemId must be a score that is not in the Trash');
  await checkLock(env, src.id, session);
  const text = body.musicxmlText;
  checkXmlText(text);
  const version = checkVersion('score', 'version' in body ? body.version : src.version || 'original');
  const note = String(body.note || `${version} version`).trim().slice(0, 200);
  const t = now();
  const groupId = src.groupId || uid('g');
  // what made it (the browser engine's Simple piano / lyrics by hand, as their Mac endpoints): its tag + Activities type
  const made = Object.hasOwn(MADE, body.made) ? MADE[body.made] : null;
  const it = { id: uid('m'), kind: 'score', title: String(body.title || '').trim().slice(0, 300) || src.title, artist: String(body.artist || '').trim() || src.artist || '',
    album: src.album || '', tags: [...(src.tags || []).filter((x) => !['Verified', 'Hands moved', 'Notes edited', 'Simple piano', 'Lyrics added'].includes(x)), ...(made ? [made.tag] : [])], createdAt: t, updatedAt: t, originAt: t,
    version, source: `From the score “${src.title}”${note ? `, ${note}` : ''}`, groupId, key: src.key || '', bpm: src.bpm ?? null, ai: src.ai || 0, sourceUrl: src.sourceUrl || '' };
  if (!src.groupId) await env.DB.prepare('UPDATE score SET group_id=? WHERE item_id=?').bind(groupId, src.id).run();
  await writeItem(env, it, { isNew: true });
  await putScoreText(env, it.id, `${it.id}.musicxml`, text);
  await env.DB.prepare('UPDATE score SET musicxml=?, staves=? WHERE item_id=?').bind(`${it.id}.musicxml`, stavesOf(text), it.id).run();
  const activity = await recordUndo(env, made ? made.act : 'add-version', { op: 'created', ids: [it.id], titles: [it.title] }, made ? `${ACTS[made.act]}: ${src.title}` : `New version: ${it.title}`,
    `New "${version}" version from the score “${src.title}” (that score is untouched)`);
  return { ...(await getItem(env, it.id)), activity };
}
