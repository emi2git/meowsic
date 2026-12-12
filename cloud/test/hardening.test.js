// Regression tests for the security review of the sibling Worker (same auth design): each hole must stay closed here.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import worker, { WRITE_CAPS } from '../src/index.js';
import { postRequestAccess, defang } from '../src/access.js';
import { call, ADMIN, addUser, DEV } from './helpers.js';

const ctx = { waitUntil() {}, passThroughOnException() {} };
afterEach(() => vi.restoreAllMocks());

describe('hardening', () => {
  it('(1) encoded traversal is refused before routing, on open and signed-in paths', async () => {
    for (const p of ['/request-access/%2e%2e%2fadmin%2f', '/request-access/..%2Findex.html', '/request-access%2f..%2fadmin', '/api/items/a%5c..%5cb', '/request-access/x%00']) {
      const r = await call(p, { as: null });
      expect(r.status, p).toBe(400);
    }
    // %2e%2e is normalised by the URL parser itself (never leaves the site's root) and still needs sign-in
    expect((await call('/js/%2e%2e/%2e%2e/wrangler.toml', { as: null })).status).toBe(401);
    // only the exact open paths are open: anything below them needs sign-in
    expect((await call('/request-access/', { as: null })).status).toBe(401);
    expect((await call('/request-access/index.html', { as: null })).status).toBe(401);
    expect((await call('/api/request-access/x', { as: null, body: {} })).status).toBe(401);
  });

  it('(2) the overall daily request-access cap only counts requests that passed Turnstile', async () => {
    for (let i = 0; i < 40; i++) await call('/api/request-access', { as: null, ip: `192.0.2.${i}`, body: { email: `n${i}@example.com`, turnstile: '' } });
    const n = await env.DB.prepare("SELECT COALESCE(SUM(n),0) AS n FROM rate WHERE key LIKE 'ra:all:%'").first();
    expect(n.n).toBe(0);
    const ok = await call('/api/request-access', { as: null, ip: '192.0.2.200', body: { email: 'real@example.com', turnstile: 'XXXX.DUMMY.TOKEN' } });
    expect(ok.status).toBe(200);
  });

  it('(3) the owner can never be revoked, nor the owner\'s devices by another admin', async () => {
    await env.DB.prepare("INSERT OR REPLACE INTO users(email, role, status, created_at) VALUES ('second-admin@example.com','admin','active',1)").run();
    const form = (o) => new URLSearchParams(o).toString();
    const r = await call('/admin/users', { as: 'second-admin@example.com', body: form({ email: ADMIN, action: 'revoke' }), headers: { Origin: 'http://localhost', 'content-type': 'application/x-www-form-urlencoded' } });
    expect(r.status).toBe(403);
    await call('/api/health', { device: DEV(77) });
    const d = await call('/admin/devices', { as: 'second-admin@example.com', body: form({ email: ADMIN, id: DEV(77), action: 'revoke' }), headers: { Origin: 'http://localhost', 'content-type': 'application/x-www-form-urlencoded' } });
    expect(d.status).toBe(403);
    expect((await env.DB.prepare('SELECT status FROM users WHERE email=?').bind(ADMIN).first()).status).toBe('active');
    expect((await call('/api/health', { device: DEV(77) })).status).toBe(200);
    expect(await (await call('/admin/users')).text()).not.toMatch(/name="role"|make admin/i);
  });

  it('(4) Turnstile: a token solved for another host is refused', async () => {
    const real = { ...env, ENVIRONMENT: 'production', TURNSTILE_SECRET: 'real-secret', PUBLIC_ORIGIN: 'https://meowsic.example.com' };
    const req = () => new Request('https://meowsic.example.com/api/request-access', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.150' }, body: JSON.stringify({ email: 'h@example.com', turnstile: 'tok' }) });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: true, hostname: 'evil.example.net' }));
    expect((await postRequestAccess(req(), real)).status).toBe(400);
    globalThis.fetch.mockResolvedValue(Response.json({ success: true, hostname: 'meowsic.example.com' }));
    expect((await postRequestAccess(req(), real)).status).toBe(200);
  });

  it('(5) URLs in the requester\'s note are neutralised in the admin mail', async () => {
    expect(defang('see https://evil.example.com/x and www.bad.io')).not.toMatch(/https:\/\/|evil\.example|www\.bad/);
    await call('/api/request-access', { as: null, ip: '192.0.2.201', body: { email: 'linky@example.com', note: 'go to https://phish.example.com/login now', turnstile: 'XXXX.DUMMY.TOKEN' } });
    const m = await env.DB.prepare("SELECT body FROM email_log WHERE subject LIKE '%linky@example.com%'").first();
    expect(m.body).not.toContain('https://phish');
    expect(m.body).not.toContain('phish.example.com');
    expect(await (await call('/admin/mail')).text()).not.toMatch(/<a href="[^"]*phish/);
  });

  it('(6) fails closed with placeholders; production answers only its own host', async () => {
    const r1 = await worker.fetch(new Request('http://localhost/api/health'), { ...env, MAIL_FROM: 'REPLACE_MAIL_FROM' }, ctx);
    expect(r1.status).toBe(503);
    const prod = { ...env, ENVIRONMENT: 'production', PUBLIC_ORIGIN: 'https://meowsic.example.com' };
    expect((await worker.fetch(new Request('https://other.example.net/request-access'), prod, ctx)).status).toBe(421);
    expect((await worker.fetch(new Request('https://meowsic.example.com/request-access'), prod, ctx)).status).toBe(200);
    expect((await worker.fetch(new Request('https://meowsic.example.com/request-access'), { ...prod, PUBLIC_ORIGIN: '' }, ctx)).status).toBe(503);
    // no owner / admin email (secrets; never a default in code): everything refused, the open page too
    for (const k of ['OWNER_EMAIL', 'ADMIN_EMAIL']) {
      const r = await worker.fetch(new Request('https://meowsic.example.com/request-access'), { ...prod, [k]: undefined }, ctx);
      expect(r.status).toBe(503);
      expect((await r.json()).detail).toMatch(/OWNER_EMAIL/);
      expect((await worker.fetch(new Request('http://localhost/api/health'), { ...env, [k]: '' }, ctx)).status).toBe(503);
    }
  });

  it('(7) per-user daily caps on writes and uploaded bytes', async () => {
    await addUser('busy@example.com');
    const day = Math.floor(Date.now() / 86400_000) * 86400_000;
    await env.DB.prepare('INSERT OR REPLACE INTO rate(key, n, until) VALUES (?, ?, ?)').bind(`w:busy@example.com:n:${day}`, WRITE_CAPS.writes, day + 86400_000).run();
    expect((await call('/api/plays', { as: 'busy@example.com', body: { itemId: 'x', seconds: 1 } })).status).toBe(429);
    expect((await call('/api/health', { as: 'busy@example.com' })).status).toBe(200); // reads still work
    await addUser('big@example.com');
    await env.DB.prepare('INSERT OR REPLACE INTO rate(key, n, until) VALUES (?, ?, ?)').bind(`w:big@example.com:b:${day}`, WRITE_CAPS.bytes - 10, day + 86400_000).run();
    const r = await call('/api/settings', { as: 'big@example.com', method: 'PUT', body: JSON.stringify({ a: 'x'.repeat(100) }), headers: { 'content-type': 'application/json', 'content-length': '110' } });
    expect(r.status).toBe(429);
    expect((await call('/api/settings', { method: 'PUT', body: { a: 1 } })).status).toBeLessThan(400); // others unaffected
  });

  it('(8) Sign out clears this device (Clear-Site-Data) and is a same-origin POST', async () => {
    expect(await (await call('/signout')).text()).toContain('Sign out and clear this device');
    expect((await call('/signout', { method: 'POST', headers: { Origin: 'https://evil.example.net' } })).status).toBe(403);
    const r = await call('/signout', { method: 'POST', headers: { Origin: 'http://localhost' } });
    expect(r.status).toBe(303);
    expect(r.headers.get('clear-site-data')).toBe('"cache", "cookies", "storage"');
  });
});
