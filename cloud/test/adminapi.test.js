// The app's admin screen (web/js/views/admin.js, #/admin): JSON reads and writes under /api/admin, admins only, the
// same CSRF rules as every /api write, the same owner guards as the form pages; a browser opening /admin lands in the app.
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { call, ADMIN, addUser, DEV, newDevice } from './helpers.js';

const nav = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', Accept: 'text/html' };

describe('admin API for the app', () => {
  it('admins only: every read and write is 403 for a member, 401 signed out', async () => {
    await addUser('member-a@example.com');
    for (const p of ['requests', 'users', 'devices', 'mail', 'usage', 'badge']) {
      expect((await call(`/api/admin/${p}`, { as: 'member-a@example.com' })).status, p).toBe(403);
      expect((await call(`/api/admin/${p}`, { as: null })).status, p).toBe(401);
    }
    for (const p of ['requests', 'users', 'devices']) expect((await call(`/api/admin/${p}`, { as: 'member-a@example.com', body: { action: 'revoke', email: ADMIN, id: 'x' } })).status, p).toBe(403);
    expect((await call('/api/admin/users', { as: 'member-a@example.com', body: { action: 'add', email: 'sneak@example.com' } })).status).toBe(403);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE email='sneak@example.com'").first()).toBeNull();
  });

  it('CSRF: a cross-site or non-JSON write is refused before anything changes', async () => {
    await addUser('victim@example.com');
    const evil = await call('/api/admin/users', { body: { email: 'victim@example.com', action: 'revoke' }, headers: { Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    const form = await call('/api/admin/users', { body: 'email=victim%40example.com&action=revoke', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(form.status).toBe(415);
    expect((await env.DB.prepare("SELECT status FROM users WHERE email='victim@example.com'").first()).status).toBe('active');
  });

  it('requests: list (no nonce), approve → invite + Access step, reject, a second decision is 409', async () => {
    const t = Date.now();
    await env.DB.prepare("INSERT INTO access_requests(id, email, at, nonce) VALUES ('rq-a1','ask1@example.com',?,'n1'),('rq-a2','ask2@example.com',?,'n2')").bind(t, t).run();
    const list = await (await call('/api/admin/requests')).json();
    const row = list.requests.find((r) => r.id === 'rq-a1');
    expect(row).toMatchObject({ email: 'ask1@example.com', status: 'pending' });
    expect(row.nonce).toBeUndefined();
    const a = await call('/api/admin/requests', { body: { id: 'rq-a1', action: 'approve' } });
    expect(a.status).toBe(200);
    const aj = await a.json();
    expect(aj.invite).toContain('ask1@example.com');
    expect(aj.dash).toMatch(/^https:\/\/one\.dash\.cloudflare\.com\//);
    expect((await env.DB.prepare("SELECT status FROM users WHERE email='ask1@example.com'").first()).status).toBe('active');
    expect((await call('/api/admin/requests', { body: { id: 'rq-a2', action: 'reject' } })).status).toBe(200);
    expect((await call('/api/admin/requests', { body: { id: 'rq-a2', action: 'approve' } })).status).toBe(409);
    expect((await call('/api/admin/requests', { body: { id: 'rq-a2', action: 'nope' } })).status).toBe(400);
  });

  it('users: add, revoke, let in; the owner can never be revoked', async () => {
    const add = await (await call('/api/admin/users', { body: { email: 'New.Kid@Example.com', action: 'add' } })).json();
    expect(add).toMatchObject({ email: 'new.kid@example.com', approved: true });
    expect(add.invite).toContain('new.kid@example.com');
    expect((await call('/api/admin/users', { body: { email: 'new.kid@example.com', action: 'revoke' } })).status).toBe(200);
    const u = (await (await call('/api/admin/users')).json()).users.find((x) => x.email === 'new.kid@example.com');
    expect(u.status).toBe('revoked');
    expect((await call('/api/admin/users', { body: { email: ADMIN, action: 'revoke' } })).status).toBe(403);
    expect((await call('/api/admin/users', { body: { email: 'bad', action: 'add' } })).status).toBe(400);
  });

  it("devices: list marks them seen; revoke / allow; another admin can't revoke the owner's", async () => {
    const mine = await newDevice(ADMIN);
    const d = await (await call(`/api/admin/devices?device=${mine}`)).json();
    expect(d.focus).toBe(mine);
    expect(d.devices[0]).toMatchObject({ id: mine, email: ADMIN });
    expect(d.devices[0].session).toBeUndefined();
    expect((await (await call('/api/admin/badge')).json()).newDevices).toBe(0);
    expect((await call('/api/admin/devices', { body: { id: mine, email: ADMIN, action: 'nope' } })).status).toBe(400);
    await addUser('admin2@example.com', 'active', 'admin');
    expect((await call('/api/admin/devices', { as: 'admin2@example.com', body: { id: mine, email: ADMIN, action: 'revoke' } })).status).toBe(403);
    await addUser('dv@example.com');
    const dv = await newDevice('dv@example.com');
    expect((await call('/api/admin/devices', { body: { id: dv, email: 'dv@example.com', action: 'revoke' } })).status).toBe(200);
    expect((await env.DB.prepare('SELECT revoked_at FROM devices WHERE id=?').bind(dv).first()).revoked_at).toBeGreaterThan(0);
    expect((await call('/api/admin/devices', { body: { id: dv, email: 'dv@example.com', action: 'allow' } })).status).toBe(200);
    expect((await env.DB.prepare('SELECT revoked_at FROM devices WHERE id=?').bind(dv).first()).revoked_at).toBeNull();
  });

  it('mail: the log with the site origin', async () => {
    const m = await (await call('/api/admin/mail')).json();
    expect(Array.isArray(m.mail)).toBe(true);
    expect(m.origin).toBe('http://localhost');
  });

  it('a browser opening /admin pages lands on the app screen (#/admin…); fetches, POSTs and /admin/decide stay server pages', async () => {
    const r = await call('/admin', { headers: nav });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe('/#/admin');
    expect((await call('/admin/requests', { headers: nav })).headers.get('location')).toBe('/#/admin/requests');
    expect((await call(`/admin/devices?device=${DEV(9)}`, { headers: nav })).headers.get('location')).toBe(`/#/admin/devices?device=${DEV(9)}`);
    expect((await call('/admin/devices?device=%22%3E%3Cx', { headers: nav })).headers.get('location')).toBe('/#/admin/devices');
    expect((await call('/admin', { as: 'member-a@example.com', headers: nav })).status).toBe(403);
    expect((await call('/admin')).status).toBe(200); // not a navigation: the server page
    expect((await call('/admin/decide?t=x', { headers: nav })).status).not.toBe(303);
  });
});
