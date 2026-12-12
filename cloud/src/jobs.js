// Jobs as the app sees them (jobs.py): create / list / status / cancel / dismiss, the audio upload, and retry of a
// failed job. Jobs only wait here: the Mac helper (mac.js, /api/mac/*) claims and runs them.
import { HttpError, json, now, readJson, clientSha256, putChecked, sha256Hex, uid, LIMITS, MB } from './http.js';
import { mustItem } from './library.js';
import { itemKey } from './scores.js';

export const JOB_KINDS = ['transcribe', 'version', 'tags', 'omr', 'lyrics', 'sing', 'organize', 'simplepiano', 'midi', 'chords', 'photos'];
// what the app may queue with POST /api/jobs ('tags' comes from /api/ai/*: aiJob below; 'organize' is not in the cloud)
//   lyrics       {fromItemId (score), sheetId (sheet)}  words from a sheet put under the score -> a new version
//   simplepiano  {fromItemId, settings}                 Simple piano with "main note only" (music21) -> a new 'clear' version
//   midi         {fromItemId}                           the score's MIDI made again from its MusicXML
//   chords       {op: 'search', q, lang} | {op: 'fetch', url}  Find chords online (the Mac fetches; allowed sites only)
//   photos       {album}                                the Photos album's new photos -> sheets
const USER_KINDS = ['transcribe', 'omr', 'sing', 'version', 'lyrics', 'simplepiano', 'midi', 'chords', 'photos'];
const SCORE_KINDS = ['sing', 'version', 'lyrics', 'simplepiano', 'midi']; // they read one score (input score.musicxml)
const PARAMS = ['url', 'fromItemId', 'sheetId', 'artist', 'tags', 'key', 'voice', 'octave', 'settings', 'op', 'q', 'lang', 'album'];
export const CHORD_HOSTS = ['hopamchuan.com', 'tabs.ultimate-guitar.com']; // chords.py ALLOWED_HOSTS
const SP_KEYS = ['level', 'main', 'staccato', 'grace', 'marks'];
const YOUTUBE = ['youtube.com', 'youtu.be', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'];
const FACEBOOK = ['facebook.com', 'fb.watch', 'm.facebook.com', 'fb.com', 'web.facebook.com'];
export const VERSIONS = ['original', 'vocal', 'lead', 'duet', 'accomp', 'clear', 'pro', 'easy', 'voice'];
const REDIRECT_PATHS = /^\/(redirect|attribution_link|l\.php|lsr\.php|flx\/|share\/l\/|linkshim)/i;

/** A job link (F8): https, a host from the exact list (www. allowed), no user:pass, no port, no redirect endpoint. */
export function cleanLink(v) {
  const bad = () => { throw new HttpError(400, 'Paste a YouTube or Facebook link (or upload an audio file).'); };
  if (typeof v !== 'string' || v.length > 600 || /[\s\u0000-\u001f\u007f\\]/.test(v)) bad();
  let u;
  try { u = new URL(/^[a-z]+:\/\//i.test(v) ? v : `https://${v}`); } catch { bad(); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port) bad();
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const bare = host.startsWith('www.') ? host.slice(4) : host;
  if (!/^[a-z0-9.-]+$/.test(host) || ![...YOUTUBE, ...FACEBOOK].includes(bare)) bad();
  if (/%(2f|5c|2e|00)/i.test(u.pathname) || REDIRECT_PATHS.test(u.pathname)) bad();
  return `https://${host}${u.pathname}${u.search}`;
}
const text = (v, n, what) => { if (v === undefined) return undefined; if (typeof v !== 'string') throw new HttpError(400, `${what} must be text`); return v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n); };
const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'mp4', 'mov', 'm4v', 'webm'];

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

export function jobJson(j) {
  const params = parse(j.params, {}) || {};
  return {
    id: j.id, kind: j.kind, gen: ['version', 'lyrics', 'simplepiano'].includes(j.kind), title: j.title, source: j.source, outputs: parse(j.outputs, []),
    status: j.status, stage: j.stage, progress: j.progress, log: parse(j.log, []), result: parse(j.result, null),
    startedAt: j.started_at, doneAt: j.done_at, dismissed: !!j.dismissed, fromItemId: params.fromItemId,
  };
}

export function platformOf(url) {
  url = String(url || '').trim();
  if (!url) return '';
  let host = '';
  try { host = new URL(url.includes('://') ? url : `https://${url}`).hostname.toLowerCase(); } catch { return ''; }
  if (host.startsWith('www.')) host = host.slice(4);
  return YOUTUBE.includes(host) ? 'YouTube' : FACEBOOK.includes(host) ? 'Facebook' : host;
}

async function getJobRow(env, id) {
  const r = await env.DB.prepare('SELECT * FROM job WHERE id=?').bind(id).first();
  if (!r) throw new HttpError(404, 'No such job');
  return r;
}

export async function listJobs(env) {
  return json((await env.DB.prepare('SELECT * FROM job ORDER BY started_at DESC LIMIT 500').all()).results.map(jobJson));
}
export async function getJob(env, id) { return json(jobJson(await getJobRow(env, id))); }

async function scoreInput(env, id) {
  const it = await mustItem(env, id);
  if (it.kind !== 'score' || !it.musicxml) throw new HttpError(400, 'fromItemId must be a score with notes');
  return { it, inputs: [await inputOf(env, 'score.musicxml', itemKey(id, it.musicxml))] };
}
async function sheetInputs(env, id) {
  const it = await mustItem(env, id);
  if (it.kind !== 'sheet' || !(it.pageFiles || []).length) throw new HttpError(400, 'A sheet with pages is required');
  const out = [];
  for (const [i, f] of it.pageFiles.entries()) out.push(await inputOf(env, `page-${i + 1}.${f.split('.').pop().toLowerCase()}`, itemKey(id, f)));
  return { it, inputs: out };
}
/** photos: what the cloud already has (photo ids handled, page sha256s), so the Mac offers only new photos. */
async function photosKnown(env, album, jobId) {
  const ids = (await env.DB.prepare('SELECT photo_id FROM photo_handled').all()).results.map((r) => r.photo_id);
  const shas = (await env.DB.prepare("SELECT DISTINCT sha256 FROM sheet_page WHERE sha256 IS NOT NULL AND sha256 <> ''").all()).results.map((r) => r.sha256);
  const last = await env.DB.prepare('SELECT at FROM photo_check WHERE album=?').bind(album).first();
  const body = JSON.stringify({ album, photoIds: ids, sha256: shas, lastCheck: last?.at ?? null });
  const key = `jobs/${jobId}/in/known.json`;
  const sha256 = await sha256Hex(body);
  const obj = await env.FILES.put(key, body, { httpMetadata: { contentType: 'application/json' }, customMetadata: { sha256 } });
  return { name: 'known.json', key, size: obj.size, sha256 };
}

async function inputOf(env, name, key) {
  const f = await env.DB.prepare('SELECT size, sha256 FROM item_file WHERE key=?').bind(key).first();
  if (f) return { name, key, size: f.size, sha256: f.sha256 };
  const h = await env.FILES.head(key);
  if (!h) throw new HttpError(409, 'A file this job needs is missing');
  return { name, key, size: h.size, sha256: h.customMetadata?.sha256 || '' };
}

export async function insertJob(env, { kind, title, source = '', outputs = [], params = {}, inputs = [], id = uid('job') }) {
  const t = now();
  const st = [env.DB.prepare("INSERT INTO job(id, kind, title, source, outputs, status, log, started_at, params) VALUES (?,?,?,?,?,'queued',?,?,?)")
    .bind(id, kind, String(title).slice(0, 300), String(source || '').slice(0, 300), JSON.stringify(outputs || []), JSON.stringify([{ t, msg: 'Waiting for the Mac' }]), t, JSON.stringify(params))];
  for (const i of inputs) st.push(env.DB.prepare('INSERT INTO job_input(job_id, name, key, size, sha256) VALUES (?,?,?,?,?)').bind(id, i.name, i.key, i.size || 0, i.sha256 || ''));
  await env.DB.batch(st);
  return jobJson(await getJobRow(env, id));
}

/** Simple piano settings as simplepiano.settings checks them: level 0..100, the rest true / false. */
export function spSettings(v) {
  if (v === undefined || v === null) v = {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'settings must be an object');
  const out = { level: 0, main: true, staccato: false, grace: false, marks: false };
  for (const k of Object.keys(v)) if (!SP_KEYS.includes(k)) throw new HttpError(400, `settings: ${String(k).slice(0, 30)} is not a setting`);
  if (v.level !== undefined) { if (!Number.isInteger(v.level) || v.level < 0 || v.level > 100) throw new HttpError(400, 'level: 0 to 100'); out.level = v.level; }
  for (const k of SP_KEYS.slice(1)) if (v[k] !== undefined) { if (typeof v[k] !== 'boolean') throw new HttpError(400, `${k}: true or false`); out[k] = v[k]; }
  return out;
}

/** A chord site link (chords.py fetch_song): https, exactly one of CHORD_HOSTS, no user:pass / port. */
export function chordLink(v) {
  const bad = () => { throw new HttpError(400, 'Only links from the chord sites the app searches'); };
  if (typeof v !== 'string' || v.length > 600 || /[\s\u0000-\u001f\u007f\\]/.test(v)) bad();
  let u;
  try { u = new URL(v); } catch { bad(); }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !CHORD_HOSTS.includes(u.hostname.toLowerCase())) bad();
  if (/%(2f|5c|2e|00)/i.test(u.pathname)) bad();
  return `https://${u.hostname.toLowerCase()}${u.pathname}${u.search}`;
}

export async function createJob(request, env) {
  const body = await readJson(request);
  const kind = body.kind || (body.gen ? 'version' : 'transcribe');
  if (!USER_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${USER_KINDS.join(', ')}`);
  const jobId = uid('job');
  // every param checked here (F8): the Mac helper checks again, but the queue never holds junk
  const params = {};
  for (const k of PARAMS) if (body[k] !== undefined && body[k] !== null && body[k] !== '') params[k] = body[k];
  for (const k of ['fromItemId', 'sheetId']) if (params[k] !== undefined && !(typeof params[k] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(params[k]))) throw new HttpError(400, `${k} is not an item id`);
  if (params.artist !== undefined) params.artist = text(params.artist, 200, 'artist');
  if (params.tags !== undefined) {
    if (!Array.isArray(params.tags) || params.tags.length > 30 || params.tags.some((t) => typeof t !== 'string')) throw new HttpError(400, 'tags must be a short list of text');
    params.tags = params.tags.map((t) => text(t, 60, 'tag')).filter(Boolean);
  }
  if (params.key !== undefined && !(typeof params.key === 'string' && /^[A-G][#b]?m?( (major|minor))?$/.test(params.key))) throw new HttpError(400, 'key must look like C, F#m or Bb major');
  if (params.voice !== undefined && !(typeof params.voice === 'string' && /^[a-z][a-z0-9_]{1,30}$/.test(params.voice))) throw new HttpError(400, 'Unknown voice');
  if (params.octave !== undefined && !(Number.isInteger(params.octave) && params.octave >= -2 && params.octave <= 2)) throw new HttpError(400, 'octave must be a whole number from -2 to 2');
  let title = String(text(body.title, 300, 'title') || ''), source = String(text(body.source, 300, 'source') || ''), inputs = [];
  if (body.outputs !== undefined && !(Array.isArray(body.outputs) && body.outputs.length <= 8 && body.outputs.every((o) => VERSIONS.includes(o)))) throw new HttpError(400, `outputs: some of ${VERSIONS.join(', ')}`);
  const outputs = body.outputs ? [...new Set(body.outputs)] : [];
  if (kind === 'transcribe') {
    params.url = cleanLink(params.url);
    source = platformOf(params.url);
  } else if (kind === 'omr') {
    if (!params.fromItemId) throw new HttpError(400, 'fromItemId (the sheet) is required');
    const s = await sheetInputs(env, params.fromItemId);
    inputs = s.inputs; title ||= s.it.title;
    params.sheetTitle = s.it.title; params.artist ??= s.it.artist || ''; params.tags ??= s.it.tags || [];
  } else if (kind === 'chords') {
    for (const k of Object.keys(params)) if (!['op', 'q', 'lang', 'url'].includes(k)) delete params[k];
    if (params.op === 'search') {
      params.q = text(params.q, 200, 'q');
      if (!params.q) throw new HttpError(400, 'q is required');
      if (!['auto', 'vi', 'en'].includes(params.lang ?? 'auto')) throw new HttpError(400, 'lang: auto, vi or en');
      params.lang ??= 'auto'; delete params.url;
      title ||= 'Find chords'; source = 'Search';
    } else if (params.op === 'fetch') {
      params.url = chordLink(params.url); delete params.q; delete params.lang;
      title ||= 'Find chords'; source = new URL(params.url).hostname;
    } else throw new HttpError(400, "op: 'search' or 'fetch'");
  } else if (kind === 'photos') {
    for (const k of Object.keys(params)) if (k !== 'album') delete params[k];
    params.album = text(params.album ?? 'SHEET', 100, 'album') || 'SHEET';
    title ||= `Photos album “${params.album}”`; source = 'Photos';
    inputs = [await photosKnown(env, params.album, jobId)];
  } else { // sing, version, lyrics, simplepiano, midi: one score
    if (!params.fromItemId) throw new HttpError(400, 'fromItemId is required');
    const { checkLock } = await import('./editsafe.js');
    if (['lyrics', 'midi'].includes(kind)) await checkLock(env, params.fromItemId, null); // it changes that score: not while Edit notes is open (423)
    const a = await scoreInput(env, params.fromItemId);
    inputs = a.inputs; title ||= a.it.title;
    // what the Mac helper reads (mac/README.md "Contract details", branch cloudflare-mac)
    if (kind === 'sing') Object.assign(params, { scoreTitle: a.it.title, ...(a.it.bpm ? { bpm: a.it.bpm } : {}) });
    else if (kind === 'midi') { for (const k of Object.keys(params)) if (k !== 'fromItemId') delete params[k]; params.sha256 = inputs[0].sha256; params.musicxml = a.it.musicxml; }
    else Object.assign(params, { sourceVersion: a.it.version, key: params.key ?? a.it.key ?? '', ...(a.it.bpm ? { bpm: a.it.bpm } : {}), sourceUrl: a.it.sourceUrl || '',
      artist: params.artist ?? a.it.artist ?? '', tags: params.tags ?? (a.it.tags || []).filter((t) => t !== 'Verified'), scoreTitle: a.it.title });
    if (kind === 'simplepiano') params.settings = spSettings(params.settings);
    else delete params.settings;
    if (kind === 'lyrics') {
      if (!params.sheetId) throw new HttpError(400, 'sheetId (the sheet with the words) is required');
      const sh = await sheetInputs(env, params.sheetId);
      inputs = [...inputs, ...sh.inputs]; params.sheetTitle = sh.it.title;
      source = 'Lyrics from a sheet';
    } else delete params.sheetId;
    if (kind === 'simplepiano') source = 'Simple piano';
    if (kind === 'midi') source = 'MIDI';
  }
  if (kind !== 'chords') { delete params.op; delete params.q; delete params.lang; }
  if (kind !== 'photos') delete params.album;
  if (outputs.length) params.outputs = outputs;
  if (!title) throw new HttpError(400, 'title is required');
  return json(await insertJob(env, { id: jobId, kind, title, source, outputs, params, inputs }), 201);
}

const outputsOf = (v) => {
  v = String(v || '').trim();
  let out;
  try { out = v.startsWith('[') ? JSON.parse(v) : v.split(',').map((x) => x.trim()).filter(Boolean); } catch { throw new HttpError(400, 'outputs must be a JSON list or comma-separated'); }
  if (!Array.isArray(out) || out.length > 8 || out.some((o) => !VERSIONS.includes(o))) throw new HttpError(400, `outputs: some of ${VERSIONS.join(', ')}`);
  return out.length ? [...new Set(out)] : ['original'];
};

/** POST /api/jobs/upload (multipart: file, title, outputs, artist, tags, source; header X-Content-Sha256 = the file's
 *  SHA-256, hex, computed by the app): an audio / video file → a transcribe job. The Worker never hashes it (http.js). */
export async function uploadJob(request, env) {
  const len = Number(request.headers.get('content-length') || 0);
  if (!len) throw new HttpError(411, 'Content-Length is required');
  if (!request.headers.has('x-content-sha256')) throw new HttpError(428, 'X-Content-Sha256 is required (the app sends the file\'s SHA-256; reload the app)');
  const sha256 = clientSha256(request.headers.get('x-content-sha256'));
  if (len > LIMITS.audioUpload) throw new HttpError(413, `Too large: up to ${Math.round(LIMITS.audioUpload / MB)} MB`);
  const form = await request.formData();
  const file = form.get('file');
  if (!file || typeof file !== 'object') throw new HttpError(400, 'file is required');
  const name = String(file.name || 'audio').split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '-').replace(/^\.+/, '').slice(0, 120) || 'audio';
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  if (!AUDIO_EXT.includes(ext)) throw new HttpError(415, `Audio or video files only (${AUDIO_EXT.join(', ')})`);
  if (!file.size) throw new HttpError(400, 'The file is empty');
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (head[0] === 0x3c) throw new HttpError(415, 'This is not an audio file'); // '<' = HTML / XML
  let tags = [];
  try { tags = JSON.parse(form.get('tags') || '[]'); } catch { throw new HttpError(400, 'tags must be a JSON list'); }
  const id = uid('job');
  const key = `jobs/${id}/in/upload.${ext}`;
  // the client's SHA-256 goes with the job input so the Mac helper can check what it downloads (F12); R2 checks it too
  const obj = await putChecked(env, key, file, sha256, { httpMetadata: { contentType: 'application/octet-stream' } });
  const title = String(form.get('title') || '').trim() || name.replace(/\.[^.]+$/, '');
  const outs = outputsOf(form.get('outputs'));
  const params = { upload: `upload.${ext}`, fileName: name, outputs: outs, ...(String(form.get('artist') || '') ? { artist: String(form.get('artist')).slice(0, 200) } : {}), ...(Array.isArray(tags) && tags.length ? { tags: tags.map(String) } : {}) };
  return json(await insertJob(env, { id, kind: 'transcribe', title, source: String(form.get('source') || '') || `Audio file · ${name}`, outputs: outs, params,
    inputs: [{ name: `upload.${ext}`, key, size: obj.size, sha256 }] }), 201);
}

export async function cancelJobRow(env, id) {
  const j = await getJobRow(env, id);
  if (['queued', 'running'].includes(j.status)) {
    const log = [...parse(j.log, []), { t: now(), msg: 'Cancelled' }];
    await env.DB.prepare("UPDATE job SET status='cancelled', log=?, done_at=?, lease_until=NULL WHERE id=?").bind(JSON.stringify(log), now(), id).run();
  }
  return jobJson(await getJobRow(env, id));
}
export async function cancelJob(env, id) { return json(await cancelJobRow(env, id)); }
export async function dismissJob(env, id) {
  await getJobRow(env, id);
  await env.DB.prepare('UPDATE job SET dismissed=1 WHERE id=?').bind(id).run();
  return json({ ok: true });
}

// ---------- failures ----------
export async function recordFailure(env, j, error) {
  const params = parse(j.params, {}) || {};
  const source = j.kind === 'transcribe' ? (params.upload ? 'upload' : (platformOf(params.url) || 'link').toLowerCase())
    : { omr: 'sheet', lyrics: 'lyrics', sing: 'sing', version: 'version', simplepiano: 'version', midi: 'midi', chords: 'chords', photos: 'photos', tags: 'tags' }[j.kind] || 'other';
  await env.DB.prepare(`INSERT INTO failure(id, at, source, name, refs, job_id, error, retry) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .bind(uid('fail'), now(), source, j.title, JSON.stringify({ url: params.url, fromItemId: params.fromItemId, sheetId: params.sheetId }), j.id, String(error || '').slice(0, 500),
      JSON.stringify({ kind: 'job', jobId: j.id })).run();
}

export async function retryFailure(env, fid) {
  const f = await env.DB.prepare('SELECT * FROM failure WHERE id=?').bind(fid).first();
  if (!f) throw new HttpError(404, 'No such failure');
  const h = parse(f.retry, null);
  if (!h || h.kind !== 'job') throw new HttpError(409, 'This one can’t be retried from here — add it again');
  if (f.retry_job && (await env.DB.prepare("SELECT 1 FROM job WHERE id=? AND status IN ('queued','running')").bind(f.retry_job).first())) throw new HttpError(409, 'The retry is still running');
  const j = await getJobRow(env, h.jobId);
  if (![...USER_KINDS, 'tags'].includes(j.kind)) throw new HttpError(501, 'This kind of job runs on the Mac only', { macOnly: true, feature: j.kind });
  const inputs = (await env.DB.prepare('SELECT name, key, size, sha256 FROM job_input WHERE job_id=?').bind(j.id).all()).results;
  for (const i of inputs) if (!(await env.FILES.head(i.key))) throw new HttpError(410, 'A file it needs is gone — add it again');
  const job = await insertJob(env, { kind: j.kind, title: j.title, source: j.source, outputs: parse(j.outputs, []), params: parse(j.params, {}), inputs });
  await env.DB.prepare('UPDATE failure SET retried_at=?, retry_job=? WHERE id=?').bind(now(), job.id, fid).run();
  return json({ ok: true, job });
}

// ---------- AI tags (ai.py autotag / collections): a 'tags' job the Mac runs with its offline model ----------
// The Mac has no copy of the cloud library, so the rows the model reads (ai.library_rows: id, kind, title, artist,
// version, printed, tags, page text) and the tag list (ai.vocabulary) go with the job as an input file rows.json.
const LOOKS = ['work', 'singer', 'composer', 'language', 'occasion', 'printed'];
async function libraryRows(env, { scope = 'all', ids = null } = {}) {
  let q = `SELECT item.id, item.kind, item.title, item.artist, item.printed_at, score.version,
    (SELECT ocr_text FROM sheet_page p WHERE p.item_id = item.id AND COALESCE(ocr_text,'') != '' ORDER BY page LIMIT 1) AS page
    FROM item LEFT JOIN score ON score.item_id = item.id WHERE item.deleted_at IS NULL`;
  const args = [];
  if (ids) { q += ` AND item.id IN (${ids.map(() => '?').join(',')})`; args.push(...ids); }
  else if (['sheet', 'chords', 'score'].includes(scope)) { q += ' AND item.kind = ?'; args.push(scope); }
  q += ' ORDER BY item.created_at LIMIT 5000';
  const tags = new Map();
  for (const r of (await env.DB.prepare('SELECT item_id, tag FROM item_tag').all()).results) { if (!tags.has(r.item_id)) tags.set(r.item_id, []); tags.get(r.item_id).push(r.tag); }
  let rows = (await env.DB.prepare(q).bind(...args).all()).results.map((r) => ({ id: r.id, kind: r.kind, title: r.title, artist: r.artist || '', version: r.version || '',
    printed: r.printed_at !== null && r.printed_at !== undefined, tags: tags.get(r.id) || [], page: r.page || '' }));
  if (scope === 'untagged' && !ids) rows = rows.filter((r) => !r.tags.length);
  return rows;
}

/** POST /api/ai/autotag {ids} | /api/ai/collections {scope, look} -> the queued 'tags' job (the app polls /api/jobs/{id}). */
export async function aiJob(request, env, mode) {
  const body = await readJson(request, 256 * 1024);
  let params, title, rows;
  if (mode === 'autotag') {
    let ids = typeof body.ids === 'string' ? [body.ids] : body.ids;
    if (!Array.isArray(ids) || !ids.length) throw new HttpError(400, 'ids are required');
    if (ids.length > 500 || ids.some((i) => typeof i !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(i))) throw new HttpError(400, 'ids must be item ids (strings)');
    ids = [...new Set(ids)];
    rows = await libraryRows(env, { ids });
    params = { mode: 'autotag', count: rows.length };
    title = `Auto-tag ${ids.length} item${ids.length === 1 ? '' : 's'}`;
  } else {
    const scope = body.scope || 'all', look = body.look || LOOKS;
    if (!['all', 'untagged', 'sheet', 'chords', 'score'].includes(scope) || !Array.isArray(look) || !look.length || look.some((l) => !LOOKS.includes(l))) {
      throw new HttpError(400, `scope: all|untagged|sheet|chords|score; look: any of ${LOOKS.join(', ')}`);
    }
    rows = await libraryRows(env, { scope });
    params = { mode: 'collections', scope, look: [...new Set(look)], count: rows.length };
    title = 'Make tags by collection';
  }
  if (!rows.length) throw new HttpError(400, 'No songs to look at');
  const vocab = (await env.DB.prepare('SELECT name FROM tag ORDER BY rowid').all()).results.map((r) => r.name);
  const text = JSON.stringify({ rows, vocab });
  const id = uid('job'), key = `jobs/${id}/in/rows.json`, sha256 = await sha256Hex(text);
  const obj = await env.FILES.put(key, text, { httpMetadata: { contentType: 'application/json' }, customMetadata: { sha256 } });
  const job = await insertJob(env, { id, kind: 'tags', title, source: 'On the Mac', params, inputs: [{ name: 'rows.json', key, size: obj.size, sha256 }] });
  return json({ job }, 201);
}
