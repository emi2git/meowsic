import { env } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { call, jwt, otherKey, addUser, ADMIN } from './helpers.js';
import { verifyJwt, authenticate, _resetCaches } from '../src/auth.js';

describe('sign-in (Access JWT + users allowlist)', () => {
  it('the admin with a good token gets in', async () => {
    const r = await call('/api/health');
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ ok: true, cloud: true, user: { email: ADMIN, admin: true } });
  });

  it('no token → 401', async () => {
    const r = await call('/api/health', { as: null });
    expect(r.status).toBe(401);
    expect((await r.json()).auth).toBe('no-token');
  });

  it('bad signature (another key, same kid) → 401', async () => {
    const r = await call('/api/health', { token: await jwt(ADMIN, { key: otherKey() }) });
    expect(r.status).toBe(401);
    expect((await r.json()).detail).toMatch(/signature/);
  });

  it('a tampered payload → 401', async () => {
    const good = await jwt('someone@example.com');
    const [h, , s] = good.split('.');
    const forged = btoa(JSON.stringify({ email: ADMIN, aud: [env.ACCESS_AUD], iss: env.DEV_ISSUER, exp: 9999999999 })).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const r = await call('/api/health', { token: `${h}.${forged}.${s}` });
    expect(r.status).toBe(401);
  });

  it('wrong aud → 401', async () => {
    const r = await call('/api/health', { token: await jwt(ADMIN, { claims: { aud: ['another-app'] } }) });
    expect(r.status).toBe(401);
    expect((await r.json()).detail).toMatch(/audience/);
  });

  it('wrong iss → 401', async () => {
    const r = await call('/api/health', { token: await jwt(ADMIN, { claims: { iss: 'https://evil.cloudflareaccess.com' } }) });
    expect(r.status).toBe(401);
    expect((await r.json()).detail).toMatch(/issuer/);
  });

  it('expired → 401 (60 s leeway)', async () => {
    const t = Math.floor(Date.now() / 1000);
    expect((await call('/api/health', { token: await jwt(ADMIN, { claims: { exp: t - 3600 } }) })).status).toBe(401);
    expect((await call('/api/health', { token: await jwt(ADMIN, { claims: { exp: t - 30 } }) })).status).toBe(200);
  });

  it('not yet valid (nbf in the future) → 401', async () => {
    const t = Math.floor(Date.now() / 1000);
    expect((await call('/api/health', { token: await jwt(ADMIN, { claims: { nbf: t + 3600 } }) })).status).toBe(401);
  });

  it('alg none / HS256 → 401', async () => {
    const none = await jwt(ADMIN, { header: { alg: 'none' } });
    expect((await call('/api/health', { token: none.split('.').slice(0, 2).join('.') + '.' })).status).toBe(401);
    expect((await call('/api/health', { token: await jwt(ADMIN, { header: { alg: 'HS256' } }) })).status).toBe(401);
  });

  it('unknown kid → 401', async () => {
    expect((await call('/api/health', { token: await jwt(ADMIN, { header: { kid: 'nope' } }) })).status).toBe(401);
  });

  it('a valid token for an email not in users → 403 not-allowed', async () => {
    const r = await call('/api/health', { as: 'stranger@example.com' });
    expect(r.status).toBe(403);
    expect((await r.json()).auth).toBe('not-allowed');
  });

  it('pending → 403 pending; revoked → 403 revoked; active → 200', async () => {
    await addUser('pend@example.com', 'pending');
    await addUser('gone@example.com', 'revoked');
    await addUser('fine@example.com', 'active');
    expect((await (await call('/api/health', { as: 'pend@example.com' })).json()).auth).toBe('pending');
    const rv = await call('/api/health', { as: 'gone@example.com' });
    expect(rv.status).toBe(403);
    expect((await rv.json()).auth).toBe('revoked');
    const ok = await call('/api/health', { as: 'fine@example.com' });
    expect(ok.status).toBe(200);
    expect((await ok.json()).user.admin).toBe(false);
  });

  it('a user revoked in D1 is stopped at once, with a token that is still valid', async () => {
    await addUser('later@example.com', 'active');
    const tok = await jwt('later@example.com');
    expect((await call('/api/items', { token: tok })).status).toBe(200);
    await env.DB.prepare("UPDATE users SET status='revoked' WHERE email=?").bind('later@example.com').run();
    expect((await call('/api/items', { token: tok })).status).toBe(403);
  });

  it('email case does not matter', async () => {
    expect((await call('/api/health', { as: 'Admin@Example.COM' })).status).toBe(200);
  });

  it('dev mode is refused on a host that is not localhost', async () => {
    const r = await call('/api/health', { host: 'meowsic.example.com' });
    expect(r.status).toBe(403);
    expect((await r.json()).detail).toMatch(/localhost/);
  });

  it('the token may come from the CF_Authorization cookie in dev only', async () => {
    const tok = await jwt(ADMIN);
    expect((await call('/api/health', { as: null, headers: { Cookie: `CF_Authorization=${tok}` } })).status).toBe(200);
    const prod = { ...env, ENVIRONMENT: 'production', ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' };
    const req = new Request('https://meowsic.example.com/api/health', { headers: { Cookie: `CF_Authorization=${tok}` } });
    await expect(authenticate(req, prod)).rejects.toMatchObject({ status: 401, reason: 'no-token' });
  });

  it('a non-admin cannot open admin pages or the usage API', async () => {
    await addUser('kid@example.com');
    expect((await call('/admin', { as: 'kid@example.com' })).status).toBe(403);
    expect((await call('/api/admin/usage', { as: 'kid@example.com' })).status).toBe(403);
    expect((await call('/admin', {})).status).toBe(200);
  });
});

describe('production key loading (JWKS from the team domain, cached)', () => {
  afterEach(() => { vi.restoreAllMocks(); _resetCaches(); });

  it('fetches certs from https://<team>/cdn-cgi/access/certs once and checks iss = team URL', async () => {
    const pub = JSON.parse(env.DEV_JWKS);
    const prod = { ...env, ENVIRONMENT: 'production', ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com' };
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      expect(String(url)).toBe('https://team.cloudflareaccess.com/cdn-cgi/access/certs');
      return new Response(JSON.stringify(pub), { headers: { 'content-type': 'application/json' } });
    });
    const tok = await jwt(ADMIN, { claims: { iss: 'https://team.cloudflareaccess.com' } });
    await expect(verifyJwt(tok, prod)).resolves.toMatchObject({ email: ADMIN });
    await expect(verifyJwt(tok, prod)).resolves.toMatchObject({ email: ADMIN });
    expect(spy).toHaveBeenCalledTimes(1);
    // the dev issuer is not accepted in production
    await expect(verifyJwt(await jwt(ADMIN), prod)).rejects.toMatchObject({ status: 401 });
  });
});
