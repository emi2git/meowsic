import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, mails, addUser, DEV, nav, cookieOf, newDevice, jwt } from './helpers.js';
import { WRITE_CAPS } from '../src/quota.js';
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

  it('a first page load sets an HttpOnly Secure SameSite=Lax device cookie and alerts once', async () => {
    await addUser('dev1@example.com');
    const r = await nav('/', { as: 'dev1@example.com', headers: { 'User-Agent': IPHONE } });
    expect(r.status).toBe(200);
    const c = r.headers.get('set-cookie');
    expect(c).toMatch(/^mz_device=[0-9a-f]{32}; /);
    expect(c).toContain('HttpOnly');
    expect(c).toContain('Secure');
    expect(c).toContain('SameSite=Lax');
    const id = cookieOf(r);
    let m = await newDeviceMails('dev1@example.com');
    expect(m.length).toBe(1);
    expect(m[0].body).toContain('dev1@example.com');
    expect(m[0].body).toContain('iPhone · Safari');
    expect(m[0].body).toContain('203.0.113.7');
    expect(m[0].body).toContain(`/admin/devices?device=${id}`);
    // the same device again: no cookie set, no new alert
    const r2 = await call('/api/items', { as: 'dev1@example.com', device: id, headers: { 'User-Agent': IPHONE } });
    expect(r2.status).toBe(200);
    expect(r2.headers.get('set-cookie')).toBeNull();
    expect((await newDeviceMails('dev1@example.com')).length).toBe(1);
    const row = await env.DB.prepare('SELECT requests, kind, session FROM devices WHERE id=?').bind(id).first();
    expect(row.kind).toBe('iPhone');
    expect(row.session).toMatch(/^[0-9a-f]{32}$/); // bound to the Access sign-in session (a hash, not the token)
  });

  it('API calls without a known device cookie are served but write nothing (no row, no visit, no cookie)', async () => {
    await addUser('api1@example.com');
    const n = async () => (await env.DB.prepare('SELECT (SELECT COUNT(*) FROM devices WHERE email=?1) + (SELECT COUNT(*) FROM visits WHERE email=?1) AS n').bind('api1@example.com').first()).n;
    for (let i = 0; i < 5; i++) {
      const r = await call('/api/health', { as: 'api1@example.com' });
      expect(r.status).toBe(200);
      expect(r.headers.get('set-cookie')).toBeNull();
    }
    expect((await call('/api/items', { as: 'api1@example.com', device: DEV(424242) })).status).toBe(200); // a made-up cookie: same
    expect((await call('/', { as: 'api1@example.com', headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' } })).headers.get('set-cookie')).toBeNull(); // not top level
    expect(await n()).toBe(0);
    expect((await newDeviceMails('api1@example.com')).length).toBe(0);
  });

  it('a browser that drops its cookie makes one row per day (same user + UA + IP), not one per page load', async () => {
    await addUser('nocookie@example.com');
    const ids = new Set();
    for (let i = 0; i < 6; i++) ids.add(cookieOf(await nav('/', { as: 'nocookie@example.com', headers: { 'User-Agent': MAC } })));
    expect(ids.size).toBe(1); // the same device id comes back
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE email=?').bind('nocookie@example.com').first()).n).toBe(1);
    expect((await newDeviceMails('nocookie@example.com')).length).toBe(1);
    // another IP or another browser is another device
    await nav('/', { as: 'nocookie@example.com', ip: '198.51.100.9', headers: { 'User-Agent': MAC } });
    await nav('/', { as: 'nocookie@example.com', headers: { 'User-Agent': IPHONE } });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE email=?').bind('nocookie@example.com').first()).n).toBe(3);
  });

  it('device and visit rows count against the daily write cap; past it the page is served untracked', async () => {
    await addUser('capped@example.com');
    const day = 86400_000, start = Math.floor(Date.now() / day) * day;
    await env.DB.prepare('INSERT INTO rate(key, n, until) VALUES (?, ?, ?)').bind(`w:capped@example.com:n:${start}`, WRITE_CAPS.writes - 1, start + day).run();
    const r = await nav('/', { as: 'capped@example.com', headers: { 'User-Agent': MAC } });
    expect(r.status).toBe(200);
    expect(r.headers.get('set-cookie')).toBeNull();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE email=?').bind('capped@example.com').first()).n).toBe(0);
    // and a device's rows use up the same counter API writes use
    await addUser('count@example.com');
    await newDevice('count@example.com');
    expect((await env.DB.prepare('SELECT n FROM rate WHERE key=?').bind(`w:count@example.com:n:${start}`).first()).n).toBe(2);
    const w = await call('/api/items', { as: 'count@example.com', body: { kind: 'chords', title: 'cap', text: 'x' } });
    expect(w.status).toBe(201);
    expect((await env.DB.prepare('SELECT n FROM rate WHERE key=?').bind(`w:count@example.com:n:${start}`).first()).n).toBe(3);
  });

  it('a second device alerts again; a revoked device gets 403', async () => {
    await addUser('dev2@example.com');
    // two browsers = two Access sign-ins (each its own token)
    const macTok = await jwt('dev2@example.com', { claims: { iat: 1000 } }), ipadTok = await jwt('dev2@example.com', { claims: { iat: 2000 } });
    const d1 = await newDevice('dev2@example.com', { token: macTok, headers: { 'User-Agent': MAC } });
    const d2 = await newDevice('dev2@example.com', { token: ipadTok, headers: { 'User-Agent': IPAD } });
    await call('/api/health', { as: 'dev2@example.com', token: ipadTok, device: d2, headers: { 'User-Agent': IPAD } });
    expect((await newDeviceMails('dev2@example.com')).length).toBe(2);
    const p = await call('/admin/devices', { method: 'POST', body: new URLSearchParams({ id: d2, email: 'dev2@example.com', action: 'revoke' }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://localhost' } });
    expect(p.status).toBe(303);
    const r = await call('/api/health', { as: 'dev2@example.com', token: ipadTok, device: d2, headers: { 'User-Agent': IPAD } });
    expect(r.status).toBe(403);
    expect((await r.json()).auth).toBe('device-revoked');
    expect((await call('/api/health', { as: 'dev2@example.com', token: macTok, device: d1, headers: { 'User-Agent': MAC } })).status).toBe(200); // the other browser is not touched
  });

  it('revoke is not undone by dropping the cookie: the Access session and the same UA + IP stay refused; full lockout = user revoke', async () => {
    await addUser('thief@example.com');
    const iat = Math.floor(Date.now() / 1000) - 60;
    const token = await jwt('thief@example.com', { claims: { iat } }); // one Access sign-in = one token, sent on every request
    const id = await newDevice('thief@example.com', { token, headers: { 'User-Agent': IPHONE } });
    await call('/admin/devices', { method: 'POST', body: new URLSearchParams({ id, email: 'thief@example.com', action: 'revoke' }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://localhost' } });
    // the cookie dropped, same session, other IP and browser string: refused (API and page)
    for (const o of [{ path: '/api/health' }, { path: '/', page: true }]) {
      const r = await (o.page ? nav : call)(o.path, { as: 'thief@example.com', token, ip: '198.51.100.77', headers: { 'User-Agent': MAC } });
      expect(r.status).toBe(403);
      if (o.page) expect(r.headers.get('clear-site-data')).toContain('cookies'); // Access's cookie too: Google sign-in again
    }
    // a new sign-in (new Access session) from the same browser + IP: refused for 30 days
    const fresh = () => jwt('thief@example.com', { claims: { iat: iat + 30 } });
    expect((await nav('/', { as: 'thief@example.com', token: await fresh(), headers: { 'User-Agent': IPHONE } })).status).toBe(403);
    expect((await call('/api/health', { as: 'thief@example.com', token: await fresh(), headers: { 'User-Agent': IPHONE } })).status).toBe(403);
    await env.DB.prepare('UPDATE devices SET revoked_at=? WHERE id=?').bind(Date.now() - 31 * 86400_000, id).run();
    expect((await call('/api/health', { as: 'thief@example.com', token: await fresh(), headers: { 'User-Agent': IPHONE } })).status).toBe(200);
    // a new sign-in from another browser / network: a new device, and the admin is told
    const before = (await newDeviceMails('thief@example.com')).length;
    await nav('/', { as: 'thief@example.com', token: await fresh(), ip: '198.51.100.78', headers: { 'User-Agent': MAC } });
    expect((await newDeviceMails('thief@example.com')).length).toBe(before + 1);
    // "Allow again" lifts all of it
    await env.DB.prepare('UPDATE devices SET revoked_at=? WHERE id=?').bind(Date.now(), id).run();
    await call('/admin/devices', { method: 'POST', body: new URLSearchParams({ id, email: 'thief@example.com', action: 'allow' }).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'http://localhost' } });
    expect((await call('/api/health', { as: 'thief@example.com', token, headers: { 'User-Agent': IPHONE } })).status).toBe(200);
    const html = await (await call('/admin/devices', { headers: { Accept: 'text/html' } })).text();
    expect(html).toContain('Full lockout = revoke the <a href="/admin/users">user</a> and remove their email from the Cloudflare Access policy.');
  });

  it('the same device id for another user is a new device for that user', async () => {
    await addUser('dev3a@example.com');
    await addUser('dev3@example.com');
    const id = await newDevice('dev3a@example.com');
    const r = await nav('/', { as: 'dev3@example.com', device: id, ip: '198.51.100.3' });
    expect(cookieOf(r)).toMatch(/^[0-9a-f]{32}$/);
    expect(cookieOf(r)).not.toBe(id);
    expect((await newDeviceMails('dev3@example.com')).length).toBe(1);
  });

  it('alerts are rate limited (5 per user per hour)', async () => {
    await addUser('flood@example.com');
    for (let i = 0; i < 8; i++) await nav('/', { as: 'flood@example.com', ip: `198.51.100.${100 + i}` }); // no cookie kept, a new IP each time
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
    const D55 = await newDevice('dev5@example.com'); // first sight: the device row + one visit
    const writes = async () => (await env.DB.prepare('SELECT requests, last_seen FROM devices WHERE id=?').bind(D55).first());
    const first = await writes();
    for (let i = 0; i < 5; i++) await call('/api/health', { as: 'dev5@example.com', device: D55 });
    for (let i = 0; i < 3; i++) await call('/', { as: 'dev5@example.com', device: D55, headers: { Accept: 'text/html' } });
    expect(await writes()).toEqual(first); // within the hour: nothing written
    await env.DB.prepare('UPDATE devices SET last_seen=last_seen-3700000 WHERE id=?').bind(D55).run();
    await call('/', { as: 'dev5@example.com', device: D55, headers: { Accept: 'text/html' } });
    await new Promise((r) => setTimeout(r, 50)); // waitUntil
    expect((await writes()).requests).toBe(first.requests + 1);
    const v = await env.DB.prepare('SELECT requests FROM visits WHERE email=? AND device_id=?').bind('dev5@example.com', D55).all();
    expect(v.results.length).toBe(1);
    await env.DB.prepare("INSERT INTO visits(email, device_id, started, last, requests) VALUES ('old@example.com', 'x', 1, 1, 1)").run();
    const { daily } = await import('../src/index.js');
    await daily(env);
    expect(await env.DB.prepare("SELECT 1 FROM visits WHERE email='old@example.com'").first()).toBeNull();
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM visits WHERE email=?').bind('dev5@example.com').first()).n).toBe(1);
  });

  it('the dashboard (admin only) shows who, where, which device and when', async () => {
    await addUser('dash@example.com');
    await newDevice('dash@example.com', { headers: { 'User-Agent': IPHONE + ' <script>x</script>' } });
    await newDevice('dash@example.com', { headers: { 'User-Agent': MAC } });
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
  it('GET /api/admin/badge: admins only, counts waiting requests + devices new since the admin last opened Devices, writes nothing', async () => {
    await addUser('badge@example.com');
    expect((await call('/api/admin/badge', { as: 'badge@example.com' })).status).toBe(403);
    await call('/admin/devices', { headers: { Accept: 'text/html' } }); // seen: start from now
    const b0 = await (await call('/api/admin/badge')).json();
    expect(b0).toMatchObject({ requests: expect.any(Number), newDevices: 0, url: '/admin' });
    await new Promise((r) => setTimeout(r, 5));
    await newDevice('badge@example.com', { headers: { 'User-Agent': MAC } });
    await newDevice('badge@example.com', { headers: { 'User-Agent': IPHONE } });
    await env.DB.prepare("INSERT INTO access_requests(id, email, at, status, nonce) VALUES ('req-badge', 'asker@example.com', ?, 'pending', 'n')").bind(Date.now()).run();
    const count = async () => (await env.DB.prepare('SELECT (SELECT COUNT(*) FROM rate) + (SELECT COUNT(*) FROM cloud_meta) + (SELECT COALESCE(SUM(n),0) FROM rate) AS n').first()).n;
    const before = await count();
    const b1 = await (await call('/api/admin/badge')).json();
    expect(await count()).toBe(before); // a poll writes nothing
    expect(b1.newDevices).toBe(2);
    expect(b1.requests).toBe(b0.requests + 1);
    expect(b1.total).toBe(b1.requests + b1.newDevices);
    await call('/admin/devices', { headers: { Accept: 'text/html' } });
    expect((await (await call('/api/admin/badge')).json()).newDevices).toBe(0);
  });
});
