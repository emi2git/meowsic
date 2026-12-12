import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, mails, addUser, DEV } from './helpers.js';
import { parseUA } from '../src/devices.js';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const newDeviceMails = async (email) => (await mails('new-device')).filter((m) => m.subject.includes(email));

describe('devices and the new-device alert', () => {
  it('parses user agents', () => {
    expect(parseUA(IPHONE)).toEqual({ kind: 'iPhone', browser: 'Safari' });
    expect(parseUA(IPAD)).toEqual({ kind: 'iPad', browser: 'Home Screen app' });
    expect(parseUA(MAC)).toEqual({ kind: 'Mac', browser: 'Chrome' });
  });

  it('a first request sets an HttpOnly Secure SameSite=Lax device cookie and alerts once', async () => {
    await addUser('dev1@example.com');
    const r = await call('/api/health', { as: 'dev1@example.com', headers: { 'User-Agent': IPHONE } });
    expect(r.status).toBe(200);
    const c = r.headers.get('set-cookie');
    expect(c).toMatch(/^mz_device=[0-9a-f]{32}; /);
    expect(c).toContain('HttpOnly');
    expect(c).toContain('Secure');
    expect(c).toContain('SameSite=Lax');
    const id = /mz_device=([0-9a-f]{32})/.exec(c)[1];
    let m = await newDeviceMails('dev1@example.com');
    expect(m.length).toBe(1);
    expect(m[0].body).toContain('dev1@example.com');
    expect(m[0].body).toContain('iPhone · Safari');
    expect(m[0].body).toContain('203.0.113.7');
    expect(m[0].body).toContain(`/admin/devices?device=${id}`);
    // the same device again: no cookie set, no new alert, counts go up
    const r2 = await call('/api/items', { as: 'dev1@example.com', device: id, headers: { 'User-Agent': IPHONE } });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('set-cookie')).toBeNull();
    m = await newDeviceMails('dev1@example.com');
    expect(m.length).toBe(1);
    const row = await env.DB.prepare('SELECT requests, kind FROM devices WHERE id=?').bind(id).first();
    expect(row.kind).toBe('iPhone');
    expect(row.requests).toBeGreaterThanOrEqual(1);
  });

  it('a second device alerts again; a revoked device gets 403', async () => {
    await addUser('dev2@example.com');
    await call('/api/health', { as: 'dev2@example.com', device: DEV(1), headers: { 'User-Agent': MAC } });
    await call('/api/health', { as: 'dev2@example.com', device: DEV(2), headers: { 'User-Agent': IPAD } });
    await call('/api/health', { as: 'dev2@example.com', device: DEV(2), headers: { 'User-Agent': IPAD } });
    expect((await newDeviceMails('dev2@example.com')).length).toBe(2);
    const p = await call('/admin/devices', { method: 'POST', body: new URLSearchParams({ id: DEV(2), email: 'dev2@example.com', action: 'revoke' }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://localhost' } });
    expect(p.status).toBe(303);
    const r = await call('/api/health', { as: 'dev2@example.com', device: DEV(2) });
    expect(r.status).toBe(403);
    expect((await r.json()).auth).toBe('device-revoked');
    expect((await call('/api/health', { as: 'dev2@example.com', device: DEV(1) })).status).toBe(200);
  });

  it('the same device id for another user is a new device for that user', async () => {
    await addUser('dev3@example.com');
    await call('/api/health', { as: 'dev3@example.com', device: DEV(1) });
    expect((await newDeviceMails('dev3@example.com')).length).toBe(1);
  });

  it('alerts are rate limited (5 per user per hour)', async () => {
    await addUser('flood@example.com');
    for (let i = 0; i < 8; i++) await call('/api/health', { as: 'flood@example.com' }); // no cookie kept = a new device each time
    expect((await newDeviceMails('flood@example.com')).length).toBe(5);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE email=?').bind('flood@example.com').first()).n).toBe(8);
  });

  it('static files are not tracked; pages and /api are', async () => {
    await addUser('dev4@example.com');
    const r = await call('/css/app.css', { as: 'dev4@example.com' });
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect((await call('/css/app.css', { as: null })).status).toBe(401);
  });

  it('D1 writes per device are capped (F2): API GETs write nothing, pages at most once an hour; cron prunes visits over 90 days', async () => {
    await addUser('dev5@example.com');
    await call('/api/health', { as: 'dev5@example.com', device: DEV(55) }); // first sight: the device row + one visit
    const writes = async () => (await env.DB.prepare('SELECT requests, last_seen FROM devices WHERE id=?').bind(DEV(55)).first());
    const first = await writes();
    for (let i = 0; i < 5; i++) await call('/api/health', { as: 'dev5@example.com', device: DEV(55) });
    for (let i = 0; i < 3; i++) await call('/', { as: 'dev5@example.com', device: DEV(55), headers: { Accept: 'text/html' } });
    expect(await writes()).toEqual(first); // within the hour: nothing written
    await env.DB.prepare('UPDATE devices SET last_seen=last_seen-3700000 WHERE id=?').bind(DEV(55)).run();
    await call('/', { as: 'dev5@example.com', device: DEV(55), headers: { Accept: 'text/html' } });
    await new Promise((r) => setTimeout(r, 50)); // waitUntil
    expect((await writes()).requests).toBe(first.requests + 1);
    const v = await env.DB.prepare('SELECT requests FROM visits WHERE email=? AND device_id=?').bind('dev5@example.com', DEV(55)).all();
    expect(v.results.length).toBe(1);
    await env.DB.prepare("INSERT INTO visits(email, device_id, started, last, requests) VALUES ('old@example.com', 'x', 1, 1, 1)").run();
    const { daily } = await import('../src/index.js');
    await daily(env);
    expect(await env.DB.prepare("SELECT 1 FROM visits WHERE email='old@example.com'").first()).toBeNull();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM visits WHERE email=?').bind('dev5@example.com').first()).n).toBe(1);
  });

  it('the dashboard (admin only) shows who, where, which device and when', async () => {
    await addUser('dash@example.com');
    await call('/api/health', { as: 'dash@example.com', device: DEV(77), headers: { 'User-Agent': IPHONE + ' <script>x</script>' } });
    await call('/api/health', { as: 'dash@example.com', device: DEV(78), headers: { 'User-Agent': MAC } });
    const u = await (await call('/api/admin/usage')).json();
    const mine = u.devices.filter((d) => d.email === 'dash@example.com');
    expect(mine.map((d) => d.kind).sort()).toEqual(['Mac', 'iPhone']);
    expect(mine[0].ip).toBe('203.0.113.7');
    expect(u.users.find((x) => x.email === 'dash@example.com').devices).toBe(2);
    const html = await (await call('/admin')).text();
    expect(html).toContain('dash@example.com');
    expect(html).toContain('iPhone · Safari');
    expect(html).toContain('Mac · Chrome');
    expect(html).not.toContain('<script>x</script>');
    expect((await call('/admin', { as: 'dash@example.com' })).status).toBe(403);
    expect((await call('/admin/devices', { as: 'dash@example.com' })).status).toBe(403);
  });
});
