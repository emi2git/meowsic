// Small HTTP helpers shared by every route. Errors are thrown as HttpError and turned into JSON
// {detail, ...} by index.js (the shape the web app already reads from the Mac: `detail`).

export class HttpError extends Error {
  constructor(status, detail, extra = {}) {
    super(typeof detail === 'string' ? detail : 'error');
    this.status = status;
    this.detail = detail;
    this.extra = extra;
  }
}

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

export const now = () => Date.now();

export const KB = 1024, MB = 1024 * 1024;
export const LIMITS = {
  json: 1 * MB,           // ordinary JSON bodies
  musicxml: 10 * MB,      // a score
  draft: 12 * MB,         // draft ops + the edited MusicXML
  page: 25 * MB,          // one sheet page image
  sheetUpload: 60 * MB,   // one multipart sheet upload (Workers free plan: 100 MB per request)
  audioUpload: 80 * MB,   // one audio / video file for a transcription
  feedback: 64 * KB,
  requestAccess: 4 * KB,
};

/** The body as bytes, refused (413) over `max`; Content-Length is checked first, then the real size. */
export async function readBytes(request, max) {
  const len = Number(request.headers.get('content-length') || 0);
  if (len > max) throw new HttpError(413, `Too large (over ${Math.round(max / KB)} KB)`);
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { try { await reader.cancel(); } catch {} throw new HttpError(413, `Too large (over ${Math.round(max / KB)} KB)`); }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

export async function readText(request, max) {
  return new TextDecoder().decode(await readBytes(request, max));
}

export async function readJson(request, max = LIMITS.json, { optional = false } = {}) {
  const text = await readText(request, max);
  if (!text.trim()) { if (optional) return {}; throw new HttpError(400, 'A JSON body is required'); }
  try { return JSON.parse(text); } catch { throw new HttpError(400, 'The body is not valid JSON'); }
}

export function must(cond, status, detail) { if (!cond) throw new HttpError(status, detail); }

export const randomId = (bytes = 16) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');

// same shape as the Mac's ids ('s-k3j9x2a')
const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
export function uid(prefix) {
  const r = crypto.getRandomValues(new Uint8Array(7));
  return prefix + '-' + [...r].map((b) => ALNUM[b % 36]).join('');
}

// Uploads are not hashed in the Worker (the free plan's 10 ms CPU): the app computes the SHA-256 with WebCrypto and
// sends it (X-Content-Sha256; a sheet upload: X-Files-Sha256 = one per file, comma-separated, in order). The Worker
// checks its format, hands it to R2 with the put (R2 refuses the put when the bytes don't match) and stores it; the
// Mac helper checks it again after its download and fails the job on a mismatch. Small pages (≤ WORKER_HASH_MAX) from a
// client that sends no hash are still hashed here (a few ms at most).
export const WORKER_HASH_MAX = 2 * MB;
const HEX64 = /^[0-9a-f]{64}$/;
export function clientSha256(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!HEX64.test(v)) throw new HttpError(400, 'The upload\'s SHA-256 header is missing or not 64 hex characters');
  return v;
}
/** A put whose bytes R2 checks against the client's SHA-256: a mismatch is the client's error (400), not ours. */
export async function putChecked(env, key, value, sha256, opts = {}) {
  try { return await env.FILES.put(key, value, { ...opts, sha256, customMetadata: { ...(opts.customMetadata || {}), sha256 } }); }
  catch (e) {
    if (/sha-?256|checksum|digest|BadDigest/i.test(String(e?.message || e))) throw new HttpError(400, 'The file does not match its SHA-256 (upload damaged? try again)');
    throw e;
  }
}

export async function sha256Hex(data) {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time compare of two strings (same length check leaks only the length, which is fixed here). */
export function safeEqual(a, b) {
  a = String(a ?? ''); b = String(b ?? '');
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || '';
}

export function where(request) {
  const cf = request.cf || {};
  return { ip: clientIp(request), country: String(cf.country || ''), city: String(cf.city || '') };
}

/** A same-origin check for form POSTs (CSRF): Origin must be this site (or Sec-Fetch-Site same-origin). */
export function sameOrigin(request) {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  if (origin) return origin === url.origin;
  return request.headers.get('sec-fetch-site') === 'same-origin';
}
