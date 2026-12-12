// Second security review (Low 3, 5, 6; H1 mitigation): regression tests.
import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, png, XML, addUser } from './helpers.js';
import { Meter, meteredBucket, reconcile } from '../src/meter.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const stored = async () => (await env.DB.prepare('SELECT bytes FROM r2_stored WHERE id=1').first())?.bytes ?? 0;
const ask = (email, ip) => call('/api/request-access', { as: null, ip, body: { email, turnstile: 'XXXX.DUMMY.TOKEN' } });
const dayKey = () => `ra:all:${Math.floor(Date.now() / 86400_000) * 86400_000}`;
const globalCount = async () => (await env.DB.prepare('SELECT n FROM rate WHERE key=?').bind(dayKey()).first())?.n ?? 0;

describe('Low 6: private caching and a sandboxed MusicXML', () => {
  it('thumbs are cached privately (never by a shared cache)', async () => {
    const fd = new FormData();
    fd.append('files', new File([png(901)], 'a.png', { type: 'image/png' }));
    fd.append('title', 'Thumb');
    const { item } = await j(await call('/api/sheets', { body: fd }));
    const r = await call(`/api/items/${item.id}/thumb/1`);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('private, max-age=86400');
  });

  it('MusicXML is served with CSP sandbox (and nosniff)', async () => {
    const s = await j(await call('/api/items', { body: { kind: 'score', title: 'Sandboxed', musicxmlText: XML('Sandboxed') } }));
    const r = await call(`/api/items/${s.id}/musicxml`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-security-policy')).toContain('sandbox');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('Low 5: concurrent deletes subtract the stored bytes once', () => {
  it('two requests that both saw the object delete it: stored bytes go down by its size once', async () => {
    await reconcile({ ...env });
    const base = await stored();
    const w = meteredBucket(env.FILES, new Meter(env));
    await w.put('race/x.bin', new Uint8Array(5000));
    expect(await stored()).toBe(base + 5000);
    // two purges: both look the object up (head) before either deletes it
    const a = meteredBucket(env.FILES, new Meter(env)), b = meteredBucket(env.FILES, new Meter(env));
    await a.head('race/x.bin'); await b.head('race/x.bin');
    await Promise.all([a.delete('race/x.bin'), b.delete('race/x.bin')]);
    expect(await stored()).toBe(base);
    // the same key uploaded again is a new version: its delete subtracts again
    await meteredBucket(env.FILES, new Meter(env)).put('race/x.bin', new Uint8Array(700)); // a later request
    expect(await stored()).toBe(base + 700);
    const c = meteredBucket(env.FILES, new Meter(env));
    await c.delete('race/x.bin');
    expect(await stored()).toBe(base);
  });

  it('deleting what is already gone subtracts nothing', async () => {
    await reconcile({ ...env });
    const base = await stored();
    await meteredBucket(env.FILES, new Meter(env)).delete(['race/never.bin']);
    expect(await stored()).toBe(base);
  });
});

describe('Low 3: request access from a known or pending email is a no-op', () => {
  it('a pending or active email writes nothing and does not use the daily cap; new ones still count', async () => {
    await addUser('member-sr2@example.com');
    expect((await ask('pending-sr2@example.com', '192.0.2.211')).status).toBe(200);
    const n0 = await globalCount();
    const rows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM access_requests WHERE email IN ('pending-sr2@example.com','member-sr2@example.com')").first()).n;
    const r0 = await rows();
    for (let i = 0; i < 40; i++) {
      const r = await ask(i % 2 ? 'pending-sr2@example.com' : 'Member-SR2@example.com', `192.0.2.${i + 1}`);
      expect(r.status).toBe(200);
      expect((await j(r)).message).toContain('If this address can be invited');
    }
    expect(await globalCount()).toBe(n0); // no counter moved
    expect(await rows()).toBe(r0); // no new request rows
    expect((await ask('fresh-sr2@example.com', '192.0.2.212')).status).toBe(200);
    expect(await globalCount()).toBe(n0 + 1);
  });

  it('with the daily cap used up, a pending email still gets the same 200 (no write), a new one 429', async () => {
    await env.DB.prepare('INSERT INTO rate(key, n, until) VALUES (?1, 30, ?2) ON CONFLICT(key) DO UPDATE SET n = 30').bind(dayKey(), Date.now() + 86400_000).run();
    expect((await ask('fresh-sr2@example.com', '192.0.2.213')).status).toBe(200); // pending since the test above
    expect((await ask('another-sr2@example.com', '192.0.2.214')).status).toBe(429);
  });
});

describe('H1 mitigation: the request page is static; the Worker gives only the site key and takes the POST', () => {
  it('GET /api/request-access: the Turnstile site key, no sign-in, strict JSON CSP', async () => {
    const r = await call('/api/request-access', { as: null });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ siteKey: '1x00000000000000000000AA' });
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect((await call('/api/request-access', { as: null, method: 'PUT', body: {} })).status).toBe(405);
  });
});
