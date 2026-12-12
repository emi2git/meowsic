// Fresh-tester round (2026-12-13): self-update stamp, the 423 text, live drafts of another device.
import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, nav, XML } from './helpers.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };

describe('self-update: the shell version', () => {
  it('/api/health says the shell of web/sw.js', async () => {
    const h = await j(await call('/api/health'));
    expect(h.shell).toMatch(/^meowsic-shell-v\d+$/);
  });
  it('index.html carries the same shell in <meta name="meowsic-build">', async () => {
    const h = await j(await call('/api/health'));
    const r = await nav('/');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain(`<meta name="meowsic-build" content="${h.shell}">`);
  });
});

describe('the app page CSP', () => {
  it('a conditional page load (If-None-Match) still gets the inline scripts\' hashes', async () => {
    const a = await nav('/');
    const csp = a.headers.get('content-security-policy');
    expect(csp).toMatch(/'sha256-/);
    const etag = a.headers.get('etag');
    const b = await nav('/', { headers: { 'If-None-Match': etag || '"x"' } });
    expect(b.headers.get('content-security-policy')).toBe(csp);
    expect(await b.text()).toContain('<script');
  });
});

describe('Edit notes on two devices', () => {
  it('the 423 text gives no UTC clock time', async () => {
    const s = await j(await call('/api/items', { body: { kind: 'score', title: 'Locked', musicxmlText: XML('Locked') } }));
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'dev-a-1234' } });
    const r = await call(`/api/items/${s.id}`, { method: 'PATCH', body: { title: 'x' } });
    expect(r.status).toBe(423);
    const b = await j(r);
    expect(b.detail).not.toMatch(/UTC/);
    expect(b.detail).toMatch(/opened just now|opened \d+ min ago/);
  });
  it("a draft whose editor is still open is marked live (another device's), a closed one is not", async () => {
    const s = await j(await call('/api/items', { body: { kind: 'score', title: 'Drafts', musicxmlText: XML('Drafts') } }));
    await call(`/api/items/${s.id}/editnotes/draft`, { body: { session: 'dev-a-live', ops: [{ op: 'pitch' }], n: 1 } });
    await call(`/api/items/${s.id}/editnotes/draft`, { body: { session: 'dev-b-gone', ops: [{ op: 'pitch' }], n: 1 } });
    await env.DB.prepare('UPDATE edit_session SET beat_at=0 WHERE id=?').bind('dev-b-gone').run();
    const { drafts } = await j(await call(`/api/items/${s.id}/editnotes/draft`));
    const by = Object.fromEntries(drafts.map((d) => [d.session, d]));
    expect(by['dev-a-live'].live).toBe(true);
    expect(by['dev-a-live'].since).toBeGreaterThan(0);
    expect(by['dev-b-gone'].live).toBeUndefined();
  });
});
