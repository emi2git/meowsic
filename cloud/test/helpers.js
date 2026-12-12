// Test helpers: sign dev Access JWTs with the run's test key and call the Worker as a browser on localhost would.
import { env, SELF } from 'cloudflare:test';

export const ADMIN = 'admin@example.com';
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uJson = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));

let keyP;
async function privKey(jwk = JSON.parse(env.TEST_PRIVATE_JWK)) {
  return crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

/** A JWT like Access makes. opts.claims override; opts.key: another CryptoKey (bad signature); opts.header override. */
// one Access sign-in per test run: like a browser, every call of a user sends a token with the same issue time
const T0 = Math.floor(Date.now() / 1000);
export async function jwt(email, opts = {}) {
  const t = T0;
  const header = { alg: 'RS256', kid: 'test-key-1', typ: 'JWT', ...(opts.header || {}) };
  const claims = { aud: [env.ACCESS_AUD], iss: env.DEV_ISSUER, email, sub: 'u-' + email, iat: t, nbf: t, exp: t + 3600, type: 'app', ...(opts.claims || {}) };
  const body = `${b64uJson(header)}.${b64uJson(claims)}`;
  const key = opts.key || (keyP ||= privKey());
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await key, new TextEncoder().encode(body));
  return `${body}.${b64u(sig)}`;
}

export async function otherKey() {
  const k = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  return k.privateKey;
}

export async function addUser(email, status = 'active', role = 'user') {
  await env.DB.prepare('INSERT OR REPLACE INTO users(email, role, status, created_at) VALUES (?,?,?,?)').bind(email, role, status, Date.now()).run();
}

/** fetch the Worker. o: {as: email | null, token, method, body (object → JSON), headers, device, host} */
export async function call(path, o = {}) {
  const headers = new Headers(o.headers || {});
  if (o.as !== null) {
    const tok = o.token || (await jwt(o.as || ADMIN));
    headers.set('Cf-Access-Jwt-Assertion', tok);
  }
  if (o.device) headers.append('Cookie', `mz_device=${o.device}`);
  if (o.origin !== null && !headers.has('origin')) headers.set('Origin', o.origin || `http://${o.host || 'localhost'}`); // the app's own page
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', o.ip || '203.0.113.7');
  let body = o.body;
  if (body !== undefined && !(typeof body === 'string' || body instanceof FormData || body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof Blob)) {
    body = JSON.stringify(body);
    if (!headers.has('content-type')) headers.set('Content-Type', 'application/json');
  }
  return SELF.fetch(`http://${o.host || 'localhost'}${path}`, { method: o.method || (body !== undefined ? 'POST' : 'GET'), headers, body, redirect: 'manual' });
}

export const DEV = (n) => n.toString(16).padStart(32, '0');

export const MAC_TOKEN = env.TEST_MAC_TOKEN; // fresh per run (vitest.config.js)
export const BACKUP_TOKEN = env.TEST_BACKUP_TOKEN;
// like the helper: the lease from each claim goes with every later call about that job (X-Lease-Id)
const leases = new Map(); // job id → lease; input key → lease
export async function mac(path, o = {}) {
  const headers = { Authorization: `Bearer ${o.token ?? MAC_TOKEN}`, ...(o.headers || {}) };
  const jm = /^\/api\/mac\/jobs\/([^/]+)\/(?!claim)/.exec(path), fm = /^\/api\/mac\/files\/(.+)$/.exec(path);
  const known = jm ? leases.get(jm[1]) : fm ? leases.get(decodeURIComponent(fm[1])) : null;
  if (known && !Object.keys(headers).some((k) => k.toLowerCase() === 'x-lease-id')) headers['X-Lease-Id'] = known;
  const r = await call(path, { ...o, as: null, headers });
  if (path === '/api/mac/jobs/claim' && r.status === 200) {
    const b = await r.clone().json();
    leases.set(b.job.id, b.job.lease);
    for (const i of b.job.inputs || []) leases.set(i.key, b.job.lease);
  }
  return r;
}

export const XML = (title = 'Test tune', notes = 'C') => `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><work><work-title>${title}</work-title></work><part-list><score-part id="P1"><part-name>Music</part-name></score-part></part-list>
<part id="P1"><measure number="1"><attributes><divisions>1</divisions><staves>1</staves></attributes><note><pitch><step>${notes}</step><octave>4</octave></pitch><duration>4</duration><type>whole</type></note></measure></part></score-partwise>`;

// a tiny valid PNG (1x1), with a byte that makes each copy unique
export function png(seed = 0) {
  const b = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
  const out = new Uint8Array(b.length + 4);
  out.set(b); out.set([seed & 255, (seed >> 8) & 255, 1, 2], b.length);
  return out;
}

export async function mails(kind) {
  return (await env.DB.prepare('SELECT * FROM email_log WHERE kind=? ORDER BY id').bind(kind).all()).results;
}

/** A top-level page load (as a browser sends it): the only kind of request that makes a device row. */
export const nav = (path, o = {}) => call(path, { ...o, headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', ...(o.headers || {}) } });
export const cookieOf = (r) => /mz_device=([0-9a-f]{32})/.exec(r.headers.get('set-cookie') || '')?.[1] || '';
/** A new device of `email` (a page load without a cookie): its id. o: call options (ua via headers, ip, token). */
export async function newDevice(email, o = {}) {
  const r = await nav('/', { as: email, ...o });
  const id = cookieOf(r);
  if (!id) throw new Error(`no device cookie (${r.status})`);
  return id;
}
