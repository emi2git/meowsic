// Jobs as the app sees them (jobs.py): create / list / status / cancel / dismiss, the audio upload, and retry of a
// failed job. Jobs only wait here: the Mac helper (mac.js, /api/mac/*) claims and runs them.
import { HttpError, json, now, readJson, clientSha256, putChecked, uid, LIMITS, MB } from './http.js';
import { mustItem } from './library.js';
import { itemKey } from './scores.js';

export const JOB_KINDS = ['transcribe', 'version', 'tags', 'omr', 'lyrics', 'sing', 'organize'];
const USER_KINDS = ['transcribe', 'omr', 'sing', 'version'];
// 'lyrics' (words from a sheet put under a score) stays on the Mac: the helper does not run it (mac/README.md), so the
// cloud refuses it at once instead of queueing a job nobody claims.
export const LYRICS_MAC_ONLY = 'Words from a sheet (a lyrics job) need the Mac for now: it is not in the cloud version yet.';
const PARAMS = ['url', 'fromItemId', 'sheetId', 'artist', 'tags', 'key', 'voice', 'octave'];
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
    id: j.id, kind: j.kind, gen: ['version', 'lyrics'].includes(j.kind), title: j.title, source: j.source, outputs: parse(j.outputs, []),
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

export async function createJob(request, env) {
  const body = await readJson(request);
  const kind = body.kind || (body.gen ? 'version' : 'transcribe');
  if (kind === 'lyrics') throw new HttpError(501, LYRICS_MAC_ONLY, { macOnly: true, feature: 'Lyrics from a sheet' });
  if (!USER_KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${USER_KINDS.join(', ')}`);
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
  } else { // sing, version
    if (!params.fromItemId) throw new HttpError(400, 'fromItemId is required');
    const a = await scoreInput(env, params.fromItemId);
    inputs = a.inputs; title ||= a.it.title;
    // what the Mac helper reads (mac/README.md "Contract details", branch cloudflare-mac)
    if (kind === 'sing') Object.assign(params, { scoreTitle: a.it.title, ...(a.it.bpm ? { bpm: a.it.bpm } : {}) });
    else Object.assign(params, { sourceVersion: a.it.version, key: params.key ?? a.it.key ?? '', ...(a.it.bpm ? { bpm: a.it.bpm } : {}), sourceUrl: a.it.sourceUrl || '',
      artist: params.artist ?? a.it.artist ?? '', tags: params.tags ?? (a.it.tags || []).filter((t) => t !== 'Verified') });
  }
  if (outputs.length) params.outputs = outputs;
  if (!title) throw new HttpError(400, 'title is required');
  return json(await insertJob(env, { kind, title, source, outputs, params, inputs }), 201);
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
  const source = j.kind === 'transcribe' ? (params.upload ? 'upload' : (platformOf(params.url) || 'link').toLowerCase()) : { omr: 'sheet', lyrics: 'lyrics', sing: 'sing', version: 'version' }[j.kind] || 'other';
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
  if (!USER_KINDS.includes(j.kind)) throw new HttpError(501, j.kind === 'lyrics' ? LYRICS_MAC_ONLY : 'This kind of job runs on the Mac only', { macOnly: true, feature: j.kind });
  const inputs = (await env.DB.prepare('SELECT name, key, size, sha256 FROM job_input WHERE job_id=?').bind(j.id).all()).results;
  for (const i of inputs) if (!(await env.FILES.head(i.key))) throw new HttpError(410, 'A file it needs is gone — add it again');
  const job = await insertJob(env, { kind: j.kind, title: j.title, source: j.source, outputs: parse(j.outputs, []), params: parse(j.params, {}), inputs });
  await env.DB.prepare('UPDATE failure SET retried_at=?, retry_job=? WHERE id=?').bind(now(), job.id, fid).run();
  return json({ ok: true, job });
}
