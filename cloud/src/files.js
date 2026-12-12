// Item files from R2 (pages, any item file, thumbs, sung audio) and the sheet upload.
// Every file is served with a fixed type from an allowlist, nosniff and a sandbox CSP (an uploaded file can never
// run as a page); anything else is a download (attachment). Range requests work (Safari audio needs them).
import { HttpError, json, now, sha256Hex, clientSha256, putChecked, uid, LIMITS, MB, WORKER_HASH_MAX } from './http.js';
import { mustItem, getItem, writeItem } from './library.js';
import { itemKey } from './scores.js';
import { macOnly } from './maconly.js';

const TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif',
  tif: 'image/tiff', tiff: 'image/tiff', pdf: 'application/pdf', musicxml: 'application/vnd.recordare.musicxml+xml', mxl: 'application/vnd.recordare.musicxml',
  mid: 'audio/midi', midi: 'audio/midi', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', json: 'application/json',
};
export const typeOf = (name) => TYPES[String(name).split('.').pop().toLowerCase()] || null;

/** a file name / relative path inside an item: no '..', no hidden parts, no control characters */
export function safeRel(rel) {
  const parts = String(rel || '').split('/');
  if (!rel || rel.length > 400 || parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.') || /[\u0000-\u001f\\]/.test(p))) throw new HttpError(400, 'Bad path');
  return parts.join('/');
}

function parseRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(h || '');
  if (!m || (!m[1] && !m[2])) return null;
  let start, end;
  if (!m[1]) { const n = Number(m[2]); start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  if (start > end || start >= size) return 'bad';
  return { offset: start, length: end - start + 1 };
}

export async function serveKey(request, env, key, name, { cache = 'no-cache' } = {}) {
  const head = await env.FILES.head(key);
  if (!head) throw new HttpError(404, 'No such file');
  const type = typeOf(name);
  const headers = {
    'Content-Type': type || 'application/octet-stream', ETag: head.httpEtag, 'Cache-Control': cache, 'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  if (!type) headers['Content-Disposition'] = 'attachment';
  const inm = request.headers.get('if-none-match');
  if (inm && inm.split(',').map((s) => s.trim()).includes(head.httpEtag)) return new Response(null, { status: 304, headers });
  const range = parseRange(request.headers.get('range'), head.size);
  if (range === 'bad') return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${head.size}` } });
  if (range) {
    const obj = await env.FILES.get(key, { range });
    return new Response(obj.body, { status: 206, headers: { ...headers, 'Content-Length': String(range.length), 'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}` } });
  }
  const obj = await env.FILES.get(key);
  return new Response(obj.body, { headers: { ...headers, 'Content-Length': String(head.size) } });
}

export async function itemPage(request, env, id, page) {
  await mustItem(env, id);
  const r = await env.DB.prepare('SELECT file FROM sheet_page WHERE item_id=? AND page=?').bind(id, Number(page)).first();
  if (!r) throw new HttpError(404, 'No such page');
  return serveKey(request, env, itemKey(id, r.file), r.file);
}

// No image resizing on the free plan: a thumb is the page itself (cached a day). The exporter (M-MAC) may upload
// small copies as thumbs/<id>/<page>.jpg; they are used when present.
export async function itemThumb(request, env, id, page) {
  const it = await mustItem(env, id);
  const files = it.pageFiles || [];
  const n = Number(page);
  if (!(n >= 1 && n <= files.length)) throw new HttpError(404, 'No such page');
  const small = `thumbs/${id}/${n}.jpg`;
  if (await env.FILES.head(small)) return serveKey(request, env, small, `${n}.jpg`, { cache: 'private, max-age=86400' });
  return serveKey(request, env, itemKey(id, files[n - 1]), files[n - 1], { cache: 'private, max-age=86400' });
}

export async function itemFile(request, env, id, rel) {
  await mustItem(env, id);
  const r = safeRel(rel);
  return serveKey(request, env, itemKey(id, r), r);
}

export async function itemVocal(request, env, id) {
  const it = await mustItem(env, id);
  if (it.kind !== 'score' || !it.vocalAudio) throw new HttpError(404, 'No sung audio');
  return serveKey(request, env, itemKey(id, it.vocalAudio), it.vocalAudio);
}

// ---------- sheet upload ----------
const ascii = (b, s, e) => String.fromCharCode(...b.slice(s, e));
export function sniffImage(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG') return 'png';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
  if (ascii(b, 0, 4) === 'GIF8') return 'gif';
  if (ascii(b, 4, 8) === 'ftyp' && ['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'].includes(ascii(b, 8, 12))) return 'heic';
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a)) return 'tif';
  if (ascii(b, 0, 5) === '%PDF-') return 'pdf';
  return null;
}

/** POST /api/sheets (multipart: files[], title, artist, tags, item_id, last_modified) → {item, skipped}. */
export async function uploadSheet(request, env) {
  const len = Number(request.headers.get('content-length') || 0);
  if (!len) throw new HttpError(411, 'Content-Length is required');
  if (len > LIMITS.sheetUpload) throw new HttpError(413, `Too large: up to ${Math.round(LIMITS.sheetUpload / MB)} MB per upload (send fewer pages at once)`);
  if (!(request.headers.get('content-type') || '').startsWith('multipart/form-data')) throw new HttpError(415, 'multipart/form-data is required');
  const form = await request.formData();
  const files = form.getAll('files').filter((f) => typeof f === 'object' && f !== null && 'arrayBuffer' in f);
  if (!files.length) throw new HttpError(400, 'No files');
  if (files.length > 100) throw new HttpError(413, 'Up to 100 pages per upload');
  let mtimes = [];
  try { mtimes = JSON.parse(form.get('last_modified') || '[]').map((x) => (x ? Math.trunc(Number(x)) : null)); } catch { throw new HttpError(400, 'last_modified must be a JSON list of ms'); }
  // the pages' SHA-256s from the app (X-Files-Sha256, in file order); without them only small pages are hashed here
  const given = request.headers.has('x-files-sha256') ? String(request.headers.get('x-files-sha256')).split(',').map(clientSha256) : null;
  if (given && given.length !== files.length) throw new HttpError(400, 'X-Files-Sha256 needs one SHA-256 per file');
  const blobs = [], skipped = [];
  for (const [n, f] of files.entries()) {
    if (f.size > LIMITS.page) throw new HttpError(413, `${f.name}: over ${LIMITS.page / MB} MB`);
    const data = new Uint8Array(await f.arrayBuffer());
    const ext = sniffImage(data);
    if (ext === 'pdf') return macOnly('PDF pages', 'Turning a PDF into pages needs the Mac for now. Add the pages as photos (JPEG / PNG), or add the PDF on the Mac.');
    if (!ext) throw new HttpError(415, `Not an image: ${String(f.name).slice(0, 80)}`);
    if (!given && data.byteLength > WORKER_HASH_MAX) throw new HttpError(428, `${String(f.name).slice(0, 80)}: pages over ${WORKER_HASH_MAX / MB} MB need X-Files-Sha256 (reload the app)`);
    const sha = given ? given[n] : await sha256Hex(data);
    const dup = await env.DB.prepare('SELECT item_id FROM sheet_page WHERE sha256=? LIMIT 1').bind(sha).first();
    if (dup || blobs.some((b) => b.sha === sha)) { skipped.push({ file: String(f.name).slice(0, 200), duplicateOf: dup?.item_id ?? null }); continue; }
    blobs.push({ data, ext, sha, checked: !!given, when: n < mtimes.length && Number.isFinite(mtimes[n]) ? mtimes[n] : null });
  }
  if (!blobs.length) throw new HttpError(409, { message: 'These pages are already in the library', skipped });
  const itemId = String(form.get('item_id') || '');
  let it;
  if (itemId) {
    it = await mustItem(env, itemId);
    if (it.kind !== 'sheet') throw new HttpError(400, 'Not a sheet');
  } else {
    let tags = [];
    try { tags = JSON.parse(form.get('tags') || '[]'); } catch {}
    const t = now();
    it = { id: uid('s'), kind: 'sheet', title: String(form.get('title') || '').trim().slice(0, 300) || 'Untitled', artist: String(form.get('artist') || '').trim().slice(0, 200),
      tags: Array.isArray(tags) ? tags.map(String).slice(0, 50) : [], createdAt: t, updatedAt: t, source: 'photos', pages: 0 };
    await writeItem(env, it, { isNew: true });
  }
  const base = String(it.folder || it.id).split('/').pop();
  let page = ((await env.DB.prepare('SELECT MAX(page) AS m FROM sheet_page WHERE item_id=?').bind(it.id).first())?.m || 0) + 1;
  const t = now();
  const st = [];
  for (const b of blobs) {
    const name = `${base} ${page}.${b.ext}`;
    if (b.checked) await putChecked(env, itemKey(it.id, name), b.data, b.sha, { httpMetadata: { contentType: typeOf(name) } }); // R2 checks the client's hash
    else await env.FILES.put(itemKey(it.id, name), b.data, { httpMetadata: { contentType: typeOf(name) }, customMetadata: { sha256: b.sha } });
    st.push(env.DB.prepare('INSERT INTO sheet_page(item_id, page, file, sha256, captured_at) VALUES (?,?,?,?,?)').bind(it.id, page, name, b.sha, b.when));
    st.push(env.DB.prepare(`INSERT INTO item_file(item_id, name, key, size, type, sha256, updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(item_id, name) DO UPDATE SET size=excluded.size, sha256=excluded.sha256, updated_at=excluded.updated_at`).bind(it.id, name, itemKey(it.id, name), b.data.byteLength, typeOf(name), b.sha, t));
    page++;
  }
  st.push(env.DB.prepare('UPDATE sheet SET pages=(SELECT COUNT(*) FROM sheet_page WHERE item_id=?1) WHERE item_id=?1').bind(it.id));
  st.push(env.DB.prepare('UPDATE item SET updated_at=?2, origin_at=COALESCE(MIN((SELECT MIN(captured_at) FROM sheet_page WHERE item_id=?1), origin_at), (SELECT MIN(captured_at) FROM sheet_page WHERE item_id=?1), origin_at, ?2) WHERE id=?1').bind(it.id, t));
  await env.DB.batch(st);
  return json({ item: await getItem(env, it.id), skipped }, 201);
}
