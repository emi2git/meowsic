// The Mac helper API (contract in cloudflare-move.md "Build plan"; M-MAC writes the helper).
// No Access login here (an Access Service Token sits in front); every call needs
//   Authorization: Bearer <token>
// whose SHA-256 (hex) must equal MAC_HELPER_TOKEN_SHA256 (scope "jobs") or MAC_BACKUP_TOKEN_SHA256 (scope
// "backup"), compared in constant time. Bad tokens are rate limited per IP.
//
// jobs scope
//   POST /api/mac/jobs/claim {kinds:[…]}            → 204 | {job:{id, kind, title, source, outputs, params, inputs:[{name,key,size,sha256}], lease}, leaseSeconds}
//   GET  /api/mac/files/<key>                       → bytes; only keys listed as inputs of a job whose lease is held now
//   POST /api/mac/jobs/<id>/heartbeat {progress, message} → {ok, leaseSeconds} (409 {cancelled} / {lost})
//   PUT  /api/mac/jobs/<id>/files/<name>            → result upload; names, types and sizes fixed per kind (RESULTS)
//   POST /api/mac/jobs/<id>/done {result}           → the results become items (see README "Job results")
//   POST /api/mac/jobs/<id>/failed {error}
// backup scope
//   GET /api/mac/backup/tables
//   GET /api/mac/backup/table/<name>?after=<rowid>&limit=500   → {rows, next}
//   GET /api/mac/backup/r2?cursor=                  → {objects:[{key,size,etag,uploaded}], cursor, truncated}
//   GET /api/mac/backup/r2/<key>                    → bytes
// Header X-Lease-Id (the claim's `lease`) is required on every job call and input download: it must be the job's
// current lease (a stale or other holder gets 409 / 403).
import { HttpError, json, now, readBytes, readJson, randomId, safeEqual, sha256Hex, clientIp, uid, MB } from './http.js';
import { hit } from './rate.js';
import { JOB_KINDS, jobJson, recordFailure } from './jobs.js';
const SCORE_VERSIONS = ['original', 'vocal', 'lead', 'duet', 'accomp', 'clear', 'pro', 'easy'];
import { writeItem, getItem, stavesOf, bumpGen } from './library.js';
import { itemKey, putScoreText } from './scores.js';
import { logEvent, recordUndo } from './undo.js';
import { serveKey } from './files.js';

export const LEASE_S = 300;
const MAX_ATTEMPTS = 3;
const V = '(original|vocal|lead|duet|accomp|clear|pro|easy)';
const T = {
  musicxml: { max: 10 * MB, type: 'application/vnd.recordare.musicxml+xml' },
  midi: { max: 2 * MB, type: 'audio/midi' },
  pdf: { max: 30 * MB, type: 'application/pdf' },
  jpg: { max: 15 * MB, type: 'image/jpeg' },
  m4a: { max: 60 * MB, type: 'audio/mp4' },
  wav: { max: 95 * MB, type: 'audio/wav' },
  json: { max: 1 * MB, type: 'application/json' },
  photo: { max: 25 * MB, type: 'image/jpeg' }, // a page from the Photos album (files.js: 25 MB per page)
};
const SCORE_FILES = [[new RegExp(`^${V}\\.musicxml$`), 'musicxml'], [new RegExp(`^${V}\\.mid$`), 'midi'], [new RegExp(`^${V}\\.pdf$`), 'pdf']];
export const RESULTS = {
  transcribe: SCORE_FILES,
  version: SCORE_FILES,
  omr: [...SCORE_FILES, [new RegExp(`^${V}\\.check\\.json$`), 'json'], [new RegExp(`^${V}\\.check-p[0-9]{1,3}\\.jpg$`), 'jpg']],
  sing: [[/^vocal\.m4a$/, 'm4a'], [/^vocal\.wav$/, 'wav']],
  tags: [[/^result\.json$/, 'json']],
  organize: [[/^result\.json$/, 'json']],
  lyrics: SCORE_FILES,
  simplepiano: SCORE_FILES,
  midi: [[/^score\.mid$/, 'midi']],
  chords: [[/^result\.json$/, 'json']],
  photos: [[/^page-[0-9]{1,3}\.jpg$/, 'photo'], [/^result\.json$/, 'json']],
};
// jobs whose new scores are versions of the score they read (same song group)
const FROM_SCORE = ['version', 'lyrics', 'simplepiano'];

const ascii = (b, s, e) => String.fromCharCode(...b.slice(s, e));
function checkType(kind, b) {
  if (kind === 'musicxml') { const head = new TextDecoder().decode(b.slice(0, 16384)); return head.trimStart().startsWith('<') && /<score-(partwise|timewise)\b/.test(head); }
  if (kind === 'midi') return ascii(b, 0, 4) === 'MThd';
  if (kind === 'm4a') return ascii(b, 4, 8) === 'ftyp';
  if (kind === 'wav') return ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE';
  if (kind === 'pdf') return ascii(b, 0, 5) === '%PDF-';
  if (kind === 'jpg' || kind === 'photo') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (kind === 'json') { try { JSON.parse(new TextDecoder().decode(b)); return true; } catch { return false; } }
  return false;
}

/** 'jobs' | 'backup', or throws 401 / 429 / 503. */
export async function macScope(request, env) {
  const auth = request.headers.get('authorization') || '';
  const m = /^Bearer ([A-Za-z0-9._~+/=-]{20,200})$/.exec(auth);
  if (!env.MAC_HELPER_TOKEN_SHA256 && !env.MAC_BACKUP_TOKEN_SHA256) throw new HttpError(503, 'The Mac helper is not set up (no token hashes)');
  const h = m ? await sha256Hex(m[1]) : '';
  const jobs = safeEqual(h, String(env.MAC_HELPER_TOKEN_SHA256 || '').toLowerCase()) && !!env.MAC_HELPER_TOKEN_SHA256;
  const backup = safeEqual(h, String(env.MAC_BACKUP_TOKEN_SHA256 || '').toLowerCase()) && !!env.MAC_BACKUP_TOKEN_SHA256;
  if (jobs) return 'jobs';
  if (backup) return 'backup';
  if (!(await hit(env, `macauth:${clientIp(request)}`, 20, 600_000))) throw new HttpError(429, 'Too many bad tokens');
  throw new HttpError(401, 'Bad or missing helper token');
}

async function heldJob(request, env, id) {
  const j = await env.DB.prepare('SELECT * FROM job WHERE id=?').bind(id).first();
  if (!j) throw new HttpError(404, 'No such job');
  if (j.status === 'cancelled') throw new HttpError(409, 'The job was cancelled', { cancelled: true });
  const lease = request.headers.get('x-lease-id') || '';
  if (j.status !== 'running' || !(j.lease_until > now()) || !lease || lease !== j.lease_id) throw new HttpError(409, 'This job is not held by you (send X-Lease-Id from the claim; lease expired or never claimed)', { lost: true });
  return j;
}

export async function claim(request, env) {
  const body = await readJson(request, 4096, { optional: true });
  const kinds = (Array.isArray(body.kinds) ? body.kinds : JOB_KINDS).filter((k) => JOB_KINDS.includes(k));
  if (!kinds.length) throw new HttpError(400, `kinds: some of ${JOB_KINDS.join(', ')}`);
  const t = now(), lease = randomId(12);
  const j = await env.DB.prepare(`UPDATE job SET status='running', lease_id=?1, lease_until=?2, claimed_at=?3, attempts=attempts+1
    WHERE id = (SELECT id FROM job WHERE kind IN (${kinds.map((_, i) => `?${i + 4}`).join(',')})
      AND (status='queued' OR (status='running' AND lease_until < ?3)) AND attempts < ${MAX_ATTEMPTS} ORDER BY started_at LIMIT 1)
    RETURNING *`).bind(lease, t + LEASE_S * 1000, t, ...kinds).first();
  if (!j) return new Response(null, { status: 204 });
  const inputs = (await env.DB.prepare('SELECT name, key, size, sha256 FROM job_input WHERE job_id=? ORDER BY name').bind(j.id).all()).results;
  const log = [...JSON.parse(j.log || '[]'), { t, msg: 'The Mac started it' }];
  await env.DB.prepare('UPDATE job SET log=? WHERE id=?').bind(JSON.stringify(log), j.id).run();
  return json({ job: { id: j.id, kind: j.kind, title: j.title, source: j.source, outputs: JSON.parse(j.outputs || '[]'), params: JSON.parse(j.params || '{}'), inputs, lease }, leaseSeconds: LEASE_S });
}

export async function inputFile(request, env, key) {
  const lease = request.headers.get('x-lease-id') || '';
  const row = lease && await env.DB.prepare(`SELECT ji.name FROM job_input ji JOIN job j ON j.id=ji.job_id WHERE ji.key=? AND j.status='running' AND j.lease_until>? AND j.lease_id=? LIMIT 1`).bind(key, now(), lease).first();
  if (!row) throw new HttpError(403, 'Not an input of a job you hold');
  return serveKey(request, env, key, row.name);
}

export async function heartbeat(request, env, id) {
  const j = await heldJob(request, env, id);
  const b = await readJson(request, 8192, { optional: true });
  const t = now();
  const log = JSON.parse(j.log || '[]');
  const msg = typeof b.message === 'string' ? b.message.replace(/[\u0000-\u001f]/g, ' ').slice(0, 300) : '';
  if (msg && log[log.length - 1]?.msg !== msg) log.push({ t, msg });
  const progress = Number.isFinite(Number(b.progress)) ? Math.max(0, Math.min(1, Number(b.progress))) : j.progress;
  const stage = Number.isInteger(b.stage) ? b.stage : j.stage;
  await env.DB.prepare('UPDATE job SET lease_until=?, progress=?, stage=?, log=? WHERE id=?').bind(t + LEASE_S * 1000, progress, stage, JSON.stringify(log.slice(-200)), id).run();
  return json({ ok: true, leaseSeconds: LEASE_S });
}

export async function putResult(request, env, id, name) {
  const j = await heldJob(request, env, id);
  const rule = (RESULTS[j.kind] || []).find(([re]) => re.test(name));
  if (!rule) throw new HttpError(400, `Not a result name for a ${j.kind} job: ${String(name).slice(0, 60)}`);
  const spec = T[rule[1]];
  const bytes = await readBytes(request, spec.max);
  if (!bytes.byteLength) throw new HttpError(400, 'Empty file');
  if (!checkType(rule[1], bytes)) throw new HttpError(415, `Not a ${rule[1]} file`);
  const key = `jobs/${id}/out/${name}`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: spec.type } });
  await env.DB.prepare(`INSERT INTO job_output(job_id, name, key, size, type, at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(job_id, name) DO UPDATE SET size=excluded.size, type=excluded.type, at=excluded.at`).bind(id, name, key, bytes.byteLength, rule[1], now()).run();
  return json({ ok: true, name, size: bytes.byteLength });
}

async function outText(env, key) { return (await (await env.FILES.get(key)).text()); }
async function copy(env, from, to, contentType) {
  const o = await env.FILES.get(from);
  const put = await env.FILES.put(to, o.body, { httpMetadata: { contentType }, sizeHint: o.size });
  // listed like every item file (the check data is found by name: engineapi.js getCheck)
  const m = /^items\/([^/]+)\/(.+)$/.exec(to);
  if (m) await env.DB.prepare(`INSERT INTO item_file(item_id, name, key, size, type, sha256, updated_at) VALUES (?,?,?,?,?,'',?)
    ON CONFLICT(item_id, name) DO UPDATE SET size=excluded.size, type=excluded.type, updated_at=excluded.updated_at`).bind(m[1], m[2], to, put.size, contentType, now()).run();
  return put.size;
}

/**
 * Scores made by transcribe / omr / version. M-MAC sends result.scores = [{version, title, artist, album, tags, key, bpm,
 * staves, source, sourceUrl, files: {musicxml, midi?, pdf?, check?, checkPages?}}] (names of uploaded results);
 * without it, one score per uploaded <version>.musicxml (+ <version>.mid / .pdf).
 */
async function makeScores(env, j, outs, result) {
  const params = JSON.parse(j.params || '{}');
  const order = JSON.parse(j.outputs || '[]');
  const byName = new Map(outs.map((o) => [o.name, o]));
  const str = (v, n = 300) => (typeof v === 'string' ? v.slice(0, n) : '');
  let specs;
  if (Array.isArray(result?.scores) && result.scores.length) {
    specs = result.scores.slice(0, 8).map((x) => ({ ...x, files: x.files && typeof x.files === 'object' ? x.files : {} }));
  } else {
    specs = outs.filter((o) => o.type === 'musicxml').sort((a, b) => order.indexOf(a.name.split('.')[0]) - order.indexOf(b.name.split('.')[0]))
      .map((o) => { const v = o.name.split('.')[0]; const meta = (result?.versions && result.versions[v]) || {};
        return { version: v, key: meta.key ?? result?.key, bpm: meta.bpm ?? result?.bpm, title: result?.title, artist: result?.artist,
          files: { musicxml: o.name, midi: byName.has(`${v}.mid`) ? `${v}.mid` : undefined, pdf: byName.has(`${v}.pdf`) ? `${v}.pdf` : undefined } }; });
  }
  if (!specs.length) throw new HttpError(400, 'No score was uploaded (PUT …/files/<version>.musicxml first)');
  for (const sp of specs) if (!byName.has(sp.files.musicxml)) throw new HttpError(400, `Upload ${String(sp.files.musicxml).slice(0, 60)} first`);
  let src = null;
  if (FROM_SCORE.includes(j.kind)) { src = await getItem(env, params.fromItemId); if (!src || src.deleted) throw new HttpError(409, 'The score it was made from is gone'); }
  const groupId = src?.groupId || uid('g');
  if (src && !src.groupId) await env.DB.prepare('UPDATE score SET group_id=? WHERE item_id=?').bind(groupId, src.id).run();
  const ids = [];
  const t = now();
  for (const sp of specs) {
    const version = SCORE_VERSIONS.includes(sp.version) ? sp.version : 'original';
    const it = {
      id: uid('m'), kind: 'score', title: str(sp.title) || j.title, artist: str(sp.artist ?? params.artist ?? src?.artist, 200), album: str(sp.album, 200),
      tags: Array.isArray(sp.tags) ? sp.tags.map(String).slice(0, 50) : Array.isArray(params.tags) ? params.tags : (src?.tags || []).filter((x) => x !== 'Verified'),
      createdAt: t, updatedAt: t, originAt: t, version,
      source: str(sp.source) || (src ? `From the score “${src.title}”` : j.source), sourceUrl: str(sp.sourceUrl, 600) || params.url || src?.sourceUrl || '', groupId,
      key: str(sp.key ?? '', 20), bpm: Number.isFinite(sp.bpm) ? sp.bpm : null,
    };
    await writeItem(env, it, { isNew: true });
    const text = await outText(env, byName.get(sp.files.musicxml).key);
    await putScoreText(env, it.id, `${it.id}.musicxml`, text);
    const midi = sp.files.midi && byName.get(sp.files.midi), pdf = sp.files.pdf && byName.get(sp.files.pdf);
    if (midi) await copy(env, midi.key, itemKey(it.id, `${it.id}.mid`), 'audio/midi');
    if (pdf) await copy(env, pdf.key, itemKey(it.id, `${it.id}.pdf`), 'application/pdf');
    for (const extra of [sp.files.check, ...(Array.isArray(sp.files.checkPages) ? sp.files.checkPages : [])]) {
      const o = extra && byName.get(extra);
      if (o) await copy(env, o.key, itemKey(it.id, o.name), T[o.type].type); // Check bars data keeps its names (the JSON refers to them)
    }
    await env.DB.prepare('UPDATE score SET musicxml=?, midi=?, pdf=?, staves=? WHERE item_id=?')
      .bind(`${it.id}.musicxml`, midi ? `${it.id}.mid` : null, pdf ? `${it.id}.pdf` : null, Number.isInteger(sp.staves) ? sp.staves : stavesOf(text), it.id).run();
    ids.push(it.id);
  }
  return ids;
}

/** midi: the score's <id>.mid made again, when the score is still the one the Mac read (else nothing changes). */
async function saveMidi(env, j, params, outs) {
  const o = outs.find((x) => x.name === 'score.mid');
  if (!o) throw new HttpError(400, 'Upload score.mid first');
  const it = await getItem(env, params.fromItemId);
  if (!it || it.kind !== 'score' || !it.musicxml) throw new HttpError(409, 'The score is gone');
  const f = await env.DB.prepare('SELECT sha256 FROM item_file WHERE item_id=? AND name=?').bind(it.id, it.musicxml).first();
  if (!f?.sha256 || f.sha256 !== params.sha256 || it.musicxml !== params.musicxml) return { stale: true, ids: [] }; // changed meanwhile: queue it again
  const name = `${it.id}.mid`;
  await copy(env, o.key, itemKey(it.id, name), 'audio/midi');
  await env.DB.prepare('UPDATE score SET midi=? WHERE item_id=?').bind(name, it.id).run();
  await logEvent(env, 'midi', `MIDI made again: ${it.title}`, 'From the score as it is now');
  return { ids: [it.id], midi: name };
}

/** photos: result.json {songs: [{title, pages: [{file, photoId, sha256, takenAt}]}]} -> one sheet per song (Undo: Trash). */
async function savePhotos(env, j, params, outs) {
  const o = outs.find((x) => x.name === 'result.json');
  if (!o) throw new HttpError(400, 'Upload result.json first');
  let r;
  try { r = JSON.parse(await outText(env, o.key)); } catch { throw new HttpError(400, 'result.json is not JSON'); }
  const songs = Array.isArray(r?.songs) ? r.songs.slice(0, 60) : [];
  const byName = new Map(outs.map((x) => [x.name, x]));
  const str = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '');
  const album = str(params.album, 100) || 'SHEET';
  const ids = [], titles = [], t = now();
  let skipped = 0;
  for (const sg of songs) {
    const pages = [];
    for (const p of Array.isArray(sg?.pages) ? sg.pages.slice(0, 60) : []) {
      const f = p && byName.get(p.file);
      if (!f || f.type !== 'photo') continue;
      const sha = /^[0-9a-f]{64}$/.test(p.sha256 || '') ? p.sha256 : '';
      const pid = str(p.photoId, 200);
      if ((sha && await env.DB.prepare('SELECT 1 FROM sheet_page WHERE sha256=? LIMIT 1').bind(sha).first())
        || (pid && await env.DB.prepare("SELECT 1 FROM photo_handled WHERE photo_id=? AND state='added'").bind(pid).first())) { skipped++; continue; }
      pages.push({ f, sha, pid, at: Number.isFinite(p.takenAt) ? p.takenAt : null });
    }
    if (!pages.length) continue;
    const it = { id: uid('s'), kind: 'sheet', title: str(sg.title, 300) || 'Untitled', artist: '', tags: [], createdAt: t, updatedAt: t, originAt: pages[0].at || t, source: 'photos', pages: 0 };
    await writeItem(env, it, { isNew: true });
    const st = [];
    for (const [k, p] of pages.entries()) {
      const name = `${it.id} ${k + 1}.jpg`;
      await copy(env, p.f.key, itemKey(it.id, name), 'image/jpeg');
      st.push(env.DB.prepare('INSERT INTO sheet_page(item_id, page, file, sha256, captured_at, photo_id) VALUES (?,?,?,?,?,?)').bind(it.id, k + 1, name, p.sha || null, p.at, p.pid || null));
      if (p.pid) st.push(env.DB.prepare(`INSERT INTO photo_handled(photo_id, sha256, album, state, at, item_id, import_id) VALUES (?,?,?,'added',?,?,?)
        ON CONFLICT(photo_id) DO UPDATE SET state='added', at=excluded.at, item_id=excluded.item_id, import_id=excluded.import_id`).bind(p.pid, p.sha || null, album, t, it.id, j.id));
    }
    st.push(env.DB.prepare('UPDATE sheet SET pages=? WHERE item_id=?').bind(pages.length, it.id));
    await env.DB.batch(st);
    ids.push(it.id); titles.push(it.title);
  }
  await env.DB.prepare('INSERT INTO photo_check(album, at) VALUES (?, ?) ON CONFLICT(album) DO UPDATE SET at=excluded.at').bind(album, t).run();
  if (ids.length) await recordUndo(env, 'photo-import', { op: 'created', ids, titles }, `Added ${ids.length} sheet${ids.length === 1 ? '' : 's'} from Photos`, `From the album “${album}” on the Mac`);
  return { ids, skipped };
}

export async function done(request, env, id) {
  const j = await heldJob(request, env, id);
  const b = await readJson(request, 1 * MB, { optional: true });
  const result = b.result && typeof b.result === 'object' ? b.result : null;
  const outs = (await env.DB.prepare('SELECT name, key, size, type FROM job_output WHERE job_id=?').bind(id).all()).results;
  const params = JSON.parse(j.params || '{}');
  let saved = null;
  if (['transcribe', 'omr', ...FROM_SCORE].includes(j.kind)) {
    saved = await makeScores(env, j, outs, result);
    if (j.kind !== 'transcribe' && j.kind !== 'omr' && j.kind !== 'version') { // a new version of a score: undoable for 24 h (it goes to the Trash)
      const src = await getItem(env, params.fromItemId);
      const what = j.kind === 'lyrics' ? ['lyrics-fit', 'Fitted lyrics', 'New score with the words from a sheet (the score it came from is untouched)']
        : ['simple-piano', 'Simple piano', 'New version, main note only (the score it came from is untouched)'];
      await recordUndo(env, what[0], { op: 'created', ids: saved, titles: saved.map(() => src?.title || j.title) }, `${what[1]}: ${src?.title || j.title}`, what[2]);
    }
  } else if (j.kind === 'midi') saved = await saveMidi(env, j, params, outs);
  else if (j.kind === 'photos') saved = await savePhotos(env, j, params, outs);
  else if (j.kind === 'sing') {
    const vf = result?.vocal?.files || {};
    const o = outs.find((x) => x.name === (vf.m4a || 'vocal.m4a'));
    if (!o) throw new HttpError(400, 'Upload vocal.m4a first');
    const it = await getItem(env, params.fromItemId);
    if (!it) throw new HttpError(409, 'The score is gone');
    const name = `${it.id} vocal.m4a`;
    await copy(env, o.key, itemKey(it.id, name), 'audio/mp4');
    const wav = outs.find((x) => x.name === (vf.wav || 'vocal.wav'));
    if (wav) await copy(env, wav.key, itemKey(it.id, `${it.id} vocal.wav`), 'audio/wav');
    await env.DB.prepare('UPDATE score SET vocal_audio=?, vocal_bpm=? WHERE item_id=?').bind(name, Number.isFinite(result?.vocal?.bpm ?? result?.bpm) ? (result?.vocal?.bpm ?? result?.bpm) : null, it.id).run();
    await logEvent(env, 'sing', `Made “${it.title}” sing`, 'Sung audio added (beta)');
    saved = [it.id];
  } else {
    const o = outs.find((x) => x.name === 'result.json');
    saved = o ? JSON.parse(await outText(env, o.key)) : result;
  }
  const t = now();
  const log = [...JSON.parse(j.log || '[]'), { t, msg: 'Done' }];
  await env.DB.prepare("UPDATE job SET status='done', progress=1, done_at=?, result=?, log=?, lease_until=NULL WHERE id=?").bind(t, JSON.stringify(saved), JSON.stringify(log), id).run();
  await bumpGen(env);
  return json({ ok: true, job: jobJson(await env.DB.prepare('SELECT * FROM job WHERE id=?').bind(id).first()) });
}

export async function failed(request, env, id) {
  const j = await heldJob(request, env, id);
  const b = await readJson(request, 64 * 1024, { optional: true });
  const error = String(b.error || 'failed').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').slice(0, 500);
  const t = now();
  const log = [...JSON.parse(j.log || '[]'), { t, msg: `Failed: ${error}` }];
  await env.DB.prepare("UPDATE job SET status='failed', done_at=?, log=?, lease_until=NULL WHERE id=?").bind(t, JSON.stringify(log), id).run();
  await recordFailure(env, j, error);
  return json({ ok: true });
}

// ---------- backup ----------
async function tableNames(env) {
  const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name").all();
  return r.results.map((x) => x.name);
}
export async function backupTables(env) {
  const r = await env.DB.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' AND sql IS NOT NULL ORDER BY name").all();
  const tables = [];
  for (const t of r.results.filter((x) => x.type === 'table')) tables.push({ name: t.name, sql: t.sql, rows: (await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${t.name.replace(/"/g, '')}"`).first()).n });
  return json({ tables, indexes: r.results.filter((x) => x.type === 'index').map((x) => x.sql) });
}
export async function backupTable(request, env, name) {
  if (!(await tableNames(env)).includes(name)) throw new HttpError(404, 'No such table');
  const u = new URL(request.url);
  const after = Math.max(0, Math.trunc(Number(u.searchParams.get('after')) || 0));
  const limit = Math.max(1, Math.min(Math.trunc(Number(u.searchParams.get('limit')) || 500), 1000));
  const rows = (await env.DB.prepare(`SELECT rowid AS _rowid, * FROM "${name.replace(/"/g, '')}" WHERE rowid > ? ORDER BY rowid LIMIT ?`).bind(after, limit).all()).results;
  return json({ table: name, rows, next: rows.length === limit ? rows[rows.length - 1]._rowid : null });
}
export async function backupR2List(request, env) {
  const u = new URL(request.url);
  const l = await env.FILES.list({ cursor: u.searchParams.get('cursor') || undefined, prefix: u.searchParams.get('prefix') || undefined, limit: 1000 });
  return json({ objects: l.objects.map((o) => ({ key: o.key, size: o.size, etag: o.etag, uploaded: o.uploaded.getTime() })), cursor: l.truncated ? l.cursor : null, truncated: l.truncated });
}
export async function backupR2Get(request, env, key) {
  // one Class B read per object (serveKey would head + get): the backup's read budget is planned per object
  const obj = await env.FILES.get(key);
  if (!obj) throw new HttpError(404, 'No such object');
  return new Response(obj.body, { headers: { 'Content-Type': 'application/octet-stream', ETag: obj.httpEtag, 'Content-Length': String(obj.size), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Content-Disposition': 'attachment' } });
}

/** GET /api/mac/backup/meter: the R2 meter, so the backup can refuse before it uses up the month's reads. */
export async function backupMeter(env) {
  const { usage } = await import('./meter.js');
  return json(await usage(env));
}
