// Regression tests for the independent security review of branch cloudflare (findings F1–F12, 2026-12-12).
// Each finding's attack must stay refused here.
import { describe, it, expect } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import worker from '../src/index.js';
import { postRequestAccess } from '../src/access.js';
import { cleanLink } from '../src/jobs.js';
import { QUOTA, d1Write } from '../src/quota.js';
import { call, mac, addUser, png, XML, DEV, ADMIN } from './helpers.js';

const ctx = { waitUntil() {}, passThroughOnException() {} };
const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const score = async (title = 'Sec') => j(await call('/api/items', { body: { kind: 'score', title, musicxmlText: XML(title) } }));
async function claimJob(id, kinds) {
  for (let i = 0; i < 30; i++) {
    const r = await mac('/api/mac/jobs/claim', { body: { kinds } });
    if (r.status === 204) return null;
    const c = await j(r);
    if (c.job.id === id) return c;
  }
  return null;
}

describe('security review fixes', () => {
  it('F1: a write from another origin, or without Origin / Sec-Fetch-Site, is refused (CSRF)', async () => {
    const body = { kind: 'chords', title: 'csrf', text: 'x' };
    expect((await call('/api/items', { body, origin: 'https://evil.example.net' })).status).toBe(403);
    expect((await call('/api/items', { body, origin: null })).status).toBe(403);
    expect((await call('/api/items', { body, origin: null, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
    expect((await call('/api/items', { body, origin: null, headers: { 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(201);
    expect((await call('/api/items', { body })).status).toBe(201); // the app's own page
    // a form post (text/plain, urlencoded, multipart) can't reach a JSON route even same-origin
    for (const ct of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      expect((await call('/api/items', { body: JSON.stringify(body), headers: { 'Content-Type': ct } })).status).toBe(415);
    }
    // but sendBeacon's text/plain on editsession/end still works, and the upload routes take multipart
    const s = await score('Beacon');
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-beacon' } });
    expect((await call(`/api/items/${s.id}/editsession/end`, { body: JSON.stringify({ session: 'sess-beacon' }), headers: { 'Content-Type': 'text/plain' } })).status).toBe(200);
    // production: the Origin must be PUBLIC_ORIGIN
    const prod = { ...env, ENVIRONMENT: 'production', PUBLIC_ORIGIN: 'https://meowsic.example.com' };
    const r = await worker.fetch(new Request('https://meowsic.example.com/api/items', { method: 'POST', headers: { Origin: 'https://meowsic.example.com.evil.example.net', 'Content-Type': 'application/json' }, body: '{}' }), prod, ctx);
    expect(r.status).toBe(403);
  });

  it('F2: request access checks Turnstile before any D1 write; writes need a Content-Length', async () => {
    const before = (await env.DB.prepare('SELECT COUNT(*) AS n FROM rate').first()).n;
    for (let i = 0; i < 5; i++) {
      const req = new Request('http://localhost/api/request-access', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `192.0.2.${120 + i}` }, body: JSON.stringify({ email: 'flood@example.com', turnstile: 't' }) });
      expect((await postRequestAccess(req, { ...env, TURNSTILE_SECRET: '2x0000000000000000000000000000000AA' })).status).toBe(400);
    }
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM rate').first()).n).toBe(before); // nothing written
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"kind":"chords","title":"x","text":"y"}')); c.close(); } });
    const r = await SELF.fetch('http://localhost/api/items', { method: 'POST', body: stream, duplex: 'half', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost', 'Cf-Access-Jwt-Assertion': await (await import('./helpers.js')).jwt(ADMIN) } });
    expect(r.status).toBe(411);
  });

  it('F4: the device pages say a device revoke is one browser only; held-back alerts are logged once an hour', async () => {
    const html = await (await call('/admin/devices', { headers: { Accept: 'text/html' } })).text();
    expect(html).toContain('signs out <strong>one browser</strong>');
    await addUser('many@example.com');
    for (let i = 0; i < 8; i++) await call('/api/health', { as: 'many@example.com', device: DEV(4000 + i) });
    const held = await env.DB.prepare("SELECT COUNT(*) AS n FROM email_log WHERE kind='new-device-held' AND subject LIKE '%many@example.com%'").first();
    expect(held.n).toBe(1);
  });

  it('F5: a revoked device can still sign out (wipe), and a revoked navigation gets Clear-Site-Data', async () => {
    await addUser('gone5@example.com');
    await call('/api/health', { as: 'gone5@example.com', device: DEV(5005) });
    await env.DB.prepare('UPDATE devices SET revoked_at=? WHERE id=?').bind(Date.now(), DEV(5005)).run();
    const nav = await call('/', { as: 'gone5@example.com', device: DEV(5005), headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' } });
    expect(nav.status).toBe(403);
    expect(nav.headers.get('clear-site-data')).toContain('storage');
    const so = await call('/signout', { as: 'gone5@example.com', device: DEV(5005), method: 'POST' });
    expect(so.status).toBe(303);
    expect(so.headers.get('clear-site-data')).toContain('storage');
    expect((await call('/signout', { as: null, method: 'POST', origin: 'https://evil.example.net' })).status).toBe(403);
    await env.DB.prepare("UPDATE users SET status='revoked' WHERE email='gone5@example.com'").run();
    const r = await call('/', { as: 'gone5@example.com', headers: { Accept: 'text/html' } });
    expect(r.status).toBe(403);
    expect(r.headers.get('clear-site-data')).toContain('cookies');
  });

  it('F6: ink, settings and drafts have size limits; JSON writes stop when D1 is nearly full', async () => {
    const s = await score('Ink');
    expect((await call(`/api/items/${s.id}/annotations/k${'x'.repeat(30)}`, { method: 'PUT', body: [] })).status).toBe(400); // free-form keys
    expect((await call(`/api/items/${s.id}/annotations/99999`, { method: 'PUT', body: [] })).status).toBe(400);
    const big = [{ d: 'x'.repeat(QUOTA.inkPage) }];
    expect((await call(`/api/items/${s.id}/annotations/1`, { method: 'PUT', body: big })).status).toBe(413);
    const ok = [{ d: 'x'.repeat(QUOTA.inkPage - 1000) }];
    let last = 0;
    for (let p = 1; p <= 9; p++) last = (await call(`/api/items/${s.id}/annotations/${p}`, { method: 'PUT', body: ok })).status;
    expect(last).toBe(413); // over the per-item total
    expect((await call('/api/settings', { method: 'PUT', body: { big: 'x'.repeat(QUOTA.setting) } })).status).toBe(413);
    expect((await call('/api/settings', { method: 'PUT', body: { 'bad key!': 1 } })).status).toBe(400);
    const d = await call(`/api/items/${s.id}/editnotes/draft`, { body: { session: 'sess-d6', ops: ['x'.repeat(QUOTA.draftOps)] } });
    expect(d.status).toBe(413);
    expect((await env.DB.prepare('SELECT 1').run()).meta.size_after).toBeGreaterThan(0); // D1 reports its size
    // the whole database: a stand-in D1 that reports a size over the limit
    const fullDb = { prepare: (q) => ({ bind: () => fullDb.prepare(q), first: async () => ({ n: 1 }), run: async () => ({ meta: { size_after: QUOTA.dbMax + 1 } }) }) };
    await expect(d1Write({ DB: fullDb }, 'x@example.com', 10)).rejects.toMatchObject({ status: 507 });
  });

  it('F7: /api/mac needs the Access service-token header outside dev; normalised dot segments are refused', async () => {
    const prod = { ...env, ENVIRONMENT: 'production', PUBLIC_ORIGIN: 'https://meowsic.example.com' };
    const req = (path, h = {}) => new Request(`https://meowsic.example.com${path}`, { method: 'POST', headers: { Authorization: `Bearer ${env.TEST_MAC_TOKEN}`, 'Content-Type': 'application/json', ...h }, body: '{}' });
    expect((await worker.fetch(req('/api/mac/jobs/claim'), prod, ctx)).status).toBe(403);
    expect([200, 204]).toContain((await worker.fetch(req('/api/mac/jobs/claim', { 'cf-access-client-id': 'id.access' }), prod, ctx)).status);
    // the reviewer's path: URL parsing turns it into /api/mac/jobs/claim before the Worker sees it, so the Access
    // header check above is what stops it (without that header, production refuses every /api/mac call)
    const norm = new Request('https://meowsic.example.com/request-access/.%2e/api/mac/jobs/claim', { method: 'POST', headers: { Authorization: `Bearer ${env.TEST_MAC_TOKEN}` }, body: '{}' });
    expect(new URL(norm.url).pathname).toBe('/api/mac/jobs/claim');
    expect((await worker.fetch(norm, prod, ctx)).status).toBe(403);
  });

  it('F8: job params are checked in the Worker (link hosts, userinfo, port, redirects, outputs, types)', async () => {
    for (const url of ['https://evil.example.com/x', 'https://user:pw' + '@youtube.com/x', 'https://youtube.com:8443/x', 'https://www.youtube.com/redirect?q=https://evil.example.com',
      'https://l.facebook.com/l.php?u=x', 'https://evil.com\\.youtube.com/', 'javascript:alert(1)', 'https://www.youtube.com/a%2f..%2fb', 'https://youtube.com.evil.example.com/']) {
      expect((await call('/api/jobs', { body: { kind: 'transcribe', title: 'x', url } })).status).toBe(400);
    }
    expect(cleanLink('youtu.be/abc')).toBe('https://youtu.be/abc');
    expect(cleanLink('https://www.youtube.com/watch?v=1')).toBe('https://www.youtube.com/watch?v=1');
    const bad = [{ outputs: ['../x'] }, { outputs: 'original' }, { artist: { a: 1 } }, { tags: 'x' }, { tags: [1] }, { key: 'H#' }, { fromItemId: '../x' }];
    for (const b of bad) expect((await call('/api/jobs', { body: { kind: 'transcribe', title: 'x', url: 'https://youtu.be/a', ...b } })).status).toBe(400);
    const s = await score('Oct');
    expect((await call('/api/jobs', { body: { kind: 'sing', fromItemId: s.id, octave: 9 } })).status).toBe(400);
    expect((await call('/api/jobs', { body: { kind: 'sing', fromItemId: s.id, voice: '../x' } })).status).toBe(400);
  });

  it('F10: job calls and input downloads need this job’s lease; If-Match: * never overwrites; tags / version honour the edit lock', async () => {
    const fd = new FormData();
    fd.append('files', new File([png(1010)], 'p.png', { type: 'image/png' }));
    fd.append('title', 'Lease sheet');
    const sheet = (await j(await call('/api/sheets', { body: fd }))).item;
    const job = await j(await call('/api/jobs', { body: { kind: 'omr', fromItemId: sheet.id } }));
    const c = await claimJob(job.id, ['omr']);
    const key = c.job.inputs[0].key;
    expect((await mac(`/api/mac/files/${key}`, { headers: { 'X-Lease-Id': 'not-the-lease' } })).status).toBe(403);
    expect((await call(`/api/mac/files/${key}`, { as: null, headers: { Authorization: `Bearer ${env.TEST_MAC_TOKEN}` } })).status).toBe(403); // no lease
    expect((await mac(`/api/mac/files/${key}`)).status).toBe(200);
    expect((await call(`/api/mac/jobs/${job.id}/heartbeat`, { as: null, body: {}, headers: { Authorization: `Bearer ${env.TEST_MAC_TOKEN}` } })).status).toBe(409);
    expect((await mac(`/api/mac/jobs/${job.id}/heartbeat`, { body: {} })).status).toBe(200);

    const s = await score('Star');
    const star = await call(`/api/items/${s.id}/musicxml`, { method: 'PUT', body: XML('Star', 'G'), headers: { 'Content-Type': 'application/vnd.recordare.musicxml+xml', 'If-Match': '*' } });
    expect(star.status).toBe(412);
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-f10' } });
    expect((await call('/api/tags/set', { body: { ids: [s.id], add: ['X'] } })).status).toBe(423);
    const c2 = await j(await call('/api/items', { body: { kind: 'chords', title: 'Lockv', text: 'x' } }));
    await call(`/api/items/${c2.id}/editsession`, { body: { session: 'sess-f10b' } });
    expect((await call('/api/items/version', { body: { ids: [c2.id], version: '' } })).status).toBe(423);
    await call(`/api/items/${s.id}/editsession/end`, { body: { session: 'sess-f10' } });
    expect((await call('/api/tags/set', { body: { ids: [s.id], add: ['X'] } })).status).toBe(200);
  });

  it('F11: the app page may not compile WebAssembly; only the engine worker and Pyodide may', async () => {
    const page = await call('/', { headers: { Accept: 'text/html' } });
    expect(page.headers.get('content-security-policy')).not.toContain('wasm-unsafe-eval');
    expect((await call('/js/app.js')).headers.get('content-security-policy')).not.toContain('wasm-unsafe-eval');
    expect((await call('/js/engine/worker.js')).headers.get('content-security-policy')).toContain('wasm-unsafe-eval');
  });
});
