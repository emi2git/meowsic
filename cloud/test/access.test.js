import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, mails, addUser, ADMIN } from './helpers.js';
import { signToken } from '../src/access.js';

const ask = (email, o = {}) => call('/api/request-access', { as: null, ip: o.ip || '198.51.100.' + Math.floor(Math.random() * 250), body: { email, note: o.note || '', turnstile: o.turnstile ?? 'XXXX.DUMMY.TOKEN' } });

async function linkFor(email) {
  const m = (await mails('request')).filter((x) => x.subject.includes(email)).pop();
  expect(m, `mail for ${email}`).toBeTruthy();
  const t = /decide\?t=([^&\s]+)/.exec(m.body)[1];
  return decodeURIComponent(t);
}
const form = (o) => new URLSearchParams(o).toString();
const post = (path, data, o = {}) => call(path, { ...o, method: 'POST', body: form(data), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://localhost', ...(o.headers || {}) } });

describe('request access', () => {
  it('the page is open without sign-in, with Turnstile and a strict CSP', async () => {
    const r = await call('/request-access', { as: null });
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('cf-turnstile');
    expect(html).toContain('data-sitekey="1x00000000000000000000AA"');
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(r.headers.get('content-security-policy')).toContain('https://challenges.cloudflare.com');
  });

  it('no Turnstile token → 400, nothing stored', async () => {
    const r = await ask('a1@example.com', { turnstile: '' });
    expect(r.status).toBe(400);
    expect(await env.DB.prepare('SELECT 1 FROM access_requests WHERE email=?').bind('a1@example.com').first()).toBeNull();
  });

  it('a failing Turnstile secret → 400', async () => {
    const { postRequestAccess } = await import('../src/access.js');
    const req = new Request('http://localhost/api/request-access', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.99' }, body: JSON.stringify({ email: 'x@example.com', turnstile: 't' }) });
    const r = await postRequestAccess(req, { ...env, TURNSTILE_SECRET: '2x0000000000000000000000000000000AA' });
    expect(r.status).toBe(400);
  });

  it('test secrets never pass in production', async () => {
    const { postRequestAccess } = await import('../src/access.js');
    const req = new Request('https://m.example.com/api/request-access', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.98' }, body: JSON.stringify({ email: 'x@example.com', turnstile: 't' }) });
    expect((await postRequestAccess(req, { ...env, ENVIRONMENT: 'production' })).status).toBe(400);
  });

  it('same reply for a new, a repeated and a known email; only the new one mails the admin', async () => {
    const before = (await mails('request')).length;
    const a = await (await ask('new.person@example.com', { note: 'hi <b>there</b>' })).json();
    const b = await (await ask('new.person@example.com')).json();
    const c = await (await ask(ADMIN)).json();
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(a.ok).toBe(true);
    const after = await mails('request');
    expect(after.length).toBe(before + 1);
    expect(after.at(-1).subject).toContain('new.person@example.com');
    expect(after.at(-1).body).toContain('/admin/decide?t=');
  });

  it('bad email → 400; body over 4 KB → 413', async () => {
    expect((await ask('not-an-email')).status).toBe(400);
    const big = await call('/api/request-access', { as: null, body: { email: 'b@example.com', note: 'x'.repeat(5000), turnstile: 't' } });
    expect(big.status).toBe(413);
  });

  it('rate limit: 5 per IP per hour', async () => {
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await ask(`rl${i}@example.com`, { ip: '192.0.2.200' })).status);
    expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
    expect(codes.slice(5)).toEqual([429, 429]);
  });

  it('a form POST gets an HTML page back', async () => {
    const r = await call('/api/request-access', { as: null, method: 'POST', ip: '192.0.2.31', body: form({ email: 'formy@example.com', 'cf-turnstile-response': 'tok' }), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/html');
    expect(await r.text()).toContain('If this address can be invited');
  });
});

describe('approve / reject', () => {
  it('GET on the link does nothing; admin POST approves once; reuse → 409', async () => {
    await ask('kid1@example.com');
    const t = await linkFor('kid1@example.com');
    const g = await call(`/admin/decide?t=${encodeURIComponent(t)}&action=approve`);
    expect(g.status).toBe(200);
    const html = await g.text();
    expect(html).toContain('kid1@example.com');
    expect(html).toContain('method="post"');
    expect((await env.DB.prepare('SELECT status FROM access_requests WHERE email=?').bind('kid1@example.com').first()).status).toBe('pending');
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE email=?').bind('kid1@example.com').first()).toBeNull();
    // the person can't get in yet
    expect((await call('/api/health', { as: 'kid1@example.com' })).status).toBe(403);

    const p = await post('/admin/decide', { t, action: 'approve' });
    expect(p.status).toBe(200);
    const page = await p.text();
    expect(page).toContain('Access');
    expect(page).toContain('kid1@example.com');
    expect((await env.DB.prepare('SELECT status FROM users WHERE email=?').bind('kid1@example.com').first()).status).toBe('active');
    expect((await call('/api/health', { as: 'kid1@example.com' })).status).toBe(200);

    const again = await post('/admin/decide', { t, action: 'reject' });
    expect(again.status).toBe(409);
    expect((await env.DB.prepare('SELECT status FROM users WHERE email=?').bind('kid1@example.com').first()).status).toBe('active');
    expect((await call(`/admin/decide?t=${encodeURIComponent(t)}`)).status).toBe(409);
  });

  it('a non-admin can neither open nor use the link', async () => {
    await ask('kid2@example.com');
    const t = await linkFor('kid2@example.com');
    await addUser('member@example.com');
    expect((await call(`/admin/decide?t=${encodeURIComponent(t)}`, { as: 'member@example.com' })).status).toBe(403);
    expect((await post('/admin/decide', { t, action: 'approve' }, { as: 'member@example.com' })).status).toBe(403);
    expect((await post('/admin/decide', { t, action: 'approve' }, { as: null })).status).toBe(401);
    expect((await env.DB.prepare('SELECT status FROM access_requests WHERE email=?').bind('kid2@example.com').first()).status).toBe('pending');
  });

  it('a cross-site POST is refused (CSRF)', async () => {
    await ask('kid3@example.com');
    const t = await linkFor('kid3@example.com');
    const r = await post('/admin/decide', { t, action: 'approve' }, { headers: { Origin: 'https://evil.example' } });
    expect(r.status).toBe(403);
    expect((await env.DB.prepare('SELECT status FROM access_requests WHERE email=?').bind('kid3@example.com').first()).status).toBe('pending');
  });

  it('reject leaves no user', async () => {
    await ask('kid4@example.com');
    const t = await linkFor('kid4@example.com');
    expect((await post('/admin/decide', { t, action: 'reject' })).status).toBe(200);
    expect((await env.DB.prepare('SELECT status FROM access_requests WHERE email=?').bind('kid4@example.com').first()).status).toBe('rejected');
    expect(await env.DB.prepare('SELECT 1 FROM users WHERE email=?').bind('kid4@example.com').first()).toBeNull();
  });

  it('tampered and expired tokens are refused', async () => {
    await ask('kid5@example.com');
    const t = await linkFor('kid5@example.com');
    const bad = t.slice(0, -3) + (t.endsWith('AAA') ? 'BBB' : 'AAA');
    expect((await post('/admin/decide', { t: bad, action: 'approve' })).status).toBe(400);
    const row = await env.DB.prepare('SELECT id, nonce FROM access_requests WHERE email=?').bind('kid5@example.com').first();
    const old = await signToken(env, { r: row.id, n: row.nonce, e: Date.now() - 1000 });
    expect((await post('/admin/decide', { t: old, action: 'approve' })).status).toBe(410);
    const wrongNonce = await signToken(env, { r: row.id, n: 'other', e: Date.now() + 60000 });
    expect((await post('/admin/decide', { t: wrongNonce, action: 'approve' })).status).toBe(409);
    expect((await env.DB.prepare('SELECT status FROM access_requests WHERE email=?').bind('kid5@example.com').first()).status).toBe('pending');
  });

  it('admin pages: requests list, approve there, users revoke', async () => {
    await ask('kid6@example.com');
    const list = await call('/admin/requests');
    expect(list.status).toBe(200);
    expect(await list.text()).toContain('kid6@example.com');
    const id = (await env.DB.prepare('SELECT id FROM access_requests WHERE email=?').bind('kid6@example.com').first()).id;
    expect((await post('/admin/requests', { id, action: 'approve' })).status).toBe(200);
    expect((await call('/api/health', { as: 'kid6@example.com' })).status).toBe(200);
    const rv = await post('/admin/users', { email: 'kid6@example.com', action: 'revoke' });
    expect(rv.status).toBe(303);
    expect((await call('/api/health', { as: 'kid6@example.com' })).status).toBe(403);
    // the admin can't be revoked from the page
    await post('/admin/users', { email: ADMIN, action: 'revoke' });
    expect((await call('/api/health')).status).toBe(200);
  });

  it('values in admin pages are escaped', async () => {
    await env.DB.prepare("INSERT INTO access_requests(id, email, note, at, nonce) VALUES ('req-xss', 'x@example.com', '<script>alert(1)</script>', ?, 'n')").bind(Date.now()).run();
    const html = await (await call('/admin/requests')).text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('every mail is kept and readable on /admin/mail (admin only), links to this site clickable', async () => {
    await ask('mailbox@example.com', { note: '<img src=x onerror=alert(1)>' });
    const html = await (await call('/admin/mail')).text();
    expect(html).toContain('access request from mailbox@example.com');
    expect(html).toMatch(/<a href="http:\/\/localhost\/admin\/decide\?t(=|&#61;)/);
    expect(html).toContain('Meowsic: access request');
    expect(html).not.toContain('<img src=x');
    await addUser('member2@example.com');
    expect((await call('/admin/mail', { as: 'member2@example.com' })).status).toBe(403);
  });
});
