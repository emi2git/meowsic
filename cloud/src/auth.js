// Sign-in, self-contained (no other module of this Worker is needed; its tests are test/auth.test.js).
//
// Two locks (cloudflare-move.md "Build plan" → Auth):
//  1. Cloudflare Access (Google login, named-email policy) sits in front and adds the header
//     Cf-Access-Jwt-Assertion. We verify that JWT ourselves: RS256 against the team's JWKS
//     (https://<team>.cloudflareaccess.com/cdn-cgi/access/certs, cached), `aud` = the app's AUD tag, `iss` = the
//     team URL, `exp` / `nbf` with 60 s leeway.
//  2. The email must be an `active` row in the D1 `users` table. Removing / revoking a user there stops them at
//     once, even while their Access session still runs.
//
// Local tests (Access cannot run locally): only when ENVIRONMENT = "dev" (set in [env.dev] of wrangler.toml, never
// in the production config) AND the request host is localhost / 127.0.0.1 / [::1], the keys come from DEV_JWKS
// (the public half of a key made by the test suite) and the token may also come from the CF_Authorization cookie.
// ENVIRONMENT = "dev" on any other host is refused outright.

export const ACCESS_HEADER = 'cf-access-jwt-assertion';
const LEEWAY_S = 60;
const JWKS_TTL_MS = 10 * 60 * 1000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export class AuthError extends Error {
  constructor(status, reason, message) { super(message); this.status = status; this.reason = reason; }
}

export function isDev(env) { return env.ENVIRONMENT === 'dev'; }
export function isLocalHost(request) { return LOCAL_HOSTS.has(new URL(request.url).hostname); }

/** dev mode only on a local host; dev config reached on a real host = a misconfiguration: refuse everything. */
export function devMode(request, env) {
  if (!isDev(env)) return false;
  if (!isLocalHost(request)) throw new AuthError(403, 'dev-host', 'Refused: development mode only runs on localhost.');
  return true;
}

// ---------- base64url ----------
const b64urlToBytes = (s) => {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

// ---------- keys ----------
let jwksCache = { url: '', at: 0, keys: [] };
const keyCache = new Map(); // kid+n -> CryptoKey

export function _resetCaches() { jwksCache = { url: '', at: 0, keys: [] }; keyCache.clear(); }

async function loadJwks(env, dev, { force = false } = {}) {
  if (dev) {
    try { return JSON.parse(env.DEV_JWKS || '{"keys":[]}').keys || []; } catch { return []; }
  }
  if (!env.ACCESS_TEAM_DOMAIN) throw new AuthError(500, 'config', 'ACCESS_TEAM_DOMAIN is not set');
  const url = `https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`;
  const fresh = jwksCache.url === url && Date.now() - jwksCache.at < (force ? 30_000 : JWKS_TTL_MS);
  if (fresh) return jwksCache.keys;
  const r = await fetch(url, { cf: { cacheTtl: 300 } });
  if (!r.ok) throw new AuthError(503, 'jwks', 'Could not load the sign-in keys');
  const body = await r.json();
  jwksCache = { url, at: Date.now(), keys: Array.isArray(body.keys) ? body.keys : [] };
  return jwksCache.keys;
}

async function cryptoKey(jwk) {
  const id = `${jwk.kid}:${jwk.n}`;
  if (keyCache.has(id)) return keyCache.get(id);
  const k = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  keyCache.set(id, k);
  return k;
}

export function issuer(env, dev) {
  return dev ? (env.DEV_ISSUER || 'https://meowsic-dev.local') : `https://${env.ACCESS_TEAM_DOMAIN}`;
}

/** Verify a JWT; returns its claims or throws AuthError(401). */
export async function verifyJwt(token, env, { dev = false, nowMs = Date.now() } = {}) {
  const bad = (why) => new AuthError(401, 'bad-token', `Sign-in token refused: ${why}`);
  if (typeof token !== 'string' || token.length > 8192) throw bad('missing');
  const parts = token.split('.');
  if (parts.length !== 3) throw bad('malformed');
  let header, claims;
  try { header = b64urlJson(parts[0]); claims = b64urlJson(parts[1]); } catch { throw bad('malformed'); }
  if (header.alg !== 'RS256') throw bad('algorithm');
  let keys = await loadJwks(env, dev);
  let jwk = keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (!jwk && !dev) { keys = await loadJwks(env, dev, { force: true }); jwk = keys.find((k) => k.kid === header.kid && k.kty === 'RSA'); }
  if (!jwk) throw bad('unknown key');
  let ok = false;
  try {
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', await cryptoKey(jwk), b64urlToBytes(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch { ok = false; }
  if (!ok) throw bad('signature');
  const t = Math.floor(nowMs / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + LEEWAY_S < t) throw bad('expired');
  if (typeof claims.nbf === 'number' && claims.nbf - LEEWAY_S > t) throw bad('not yet valid');
  if (claims.iss !== issuer(env, dev)) throw bad('issuer');
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!env.ACCESS_AUD || !auds.includes(env.ACCESS_AUD)) throw bad('audience');
  if (typeof claims.email !== 'string' || !claims.email.includes('@')) throw bad('no email');
  return claims;
}

function cookie(request, name) {
  const c = request.headers.get('cookie') || '';
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

/** The verified Access identity of a request: {email, claims}. Throws AuthError. */
export async function accessIdentity(request, env) {
  const dev = devMode(request, env);
  const token = request.headers.get(ACCESS_HEADER) || (dev ? cookie(request, 'CF_Authorization') : '');
  if (!token) throw new AuthError(401, 'no-token', 'Not signed in.');
  const claims = await verifyJwt(token, env, { dev });
  return { email: claims.email.trim().toLowerCase(), claims, dev };
}

/** Access identity + D1 allowlist: {email, role, admin}. Throws AuthError 401 / 403. */
export async function authenticate(request, env) {
  const id = await accessIdentity(request, env);
  const row = await env.DB.prepare('SELECT email, role, status FROM users WHERE email=?').bind(id.email).first();
  if (!row) throw new AuthError(403, 'not-allowed', 'This Google account is not invited to Meowsic. Ask for access at /request-access.');
  if (row.status === 'pending') throw new AuthError(403, 'pending', 'Your access request is waiting for the admin.');
  if (row.status !== 'active') throw new AuthError(403, 'revoked', 'Access for this account was removed.');
  return { email: row.email, role: row.role, admin: row.role === 'admin', dev: id.dev };
}
