import { describe, it, expect } from 'vitest';
import { call } from './helpers.js';

const sha = async (s) => 'sha256-' + btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))));

describe('security headers', () => {
  it('the app page: CSP with hashes of exactly its inline scripts, no frames, HSTS, nosniff', async () => {
    const r = await call('/', { headers: { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' } });
    expect(r.status).toBe(200);
    const html = await r.text();
    const csp = r.headers.get('content-security-policy');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    expect(inline.length).toBeGreaterThan(0);
    for (const s of inline) expect(csp).toContain(`'${await sha(s)}'`);
    expect(r.headers.get('strict-transport-security')).toContain('max-age=');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('referrer-policy')).toBe('same-origin');
  });

  it('API answers and errors carry the headers too', async () => {
    for (const r of [await call('/api/health'), await call('/api/health', { as: null }), await call('/api/nope')]) {
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('signed-out navigation shows a page pointing to Request access', async () => {
    const r = await call('/', { as: 'nobody@example.com', headers: { Accept: 'text/html' } });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain('/request-access');
  });
});
