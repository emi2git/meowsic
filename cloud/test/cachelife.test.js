// Load speed (2026-12-13): browser-cache lifetimes of the static files. Long-lived (a year, immutable, private) only
// for vendor/ and icons; the page, sw.js, the app's JS / CSS and /api stay revalidated. Every file still needs the
// sign-in (run_worker_first) and keeps every security header.
import { describe, it, expect } from 'vitest';
import { call, nav } from './helpers.js';
import { cacheControlFor } from '../src/index.js';

const LONG = 'private, max-age=31536000, immutable';
const secure = (r) => ['x-content-type-options', 'referrer-policy', 'strict-transport-security', 'x-frame-options', 'content-security-policy']
  .every((h) => r.headers.get(h));

describe('static file cache lifetimes', () => {
  it('vendor/ and icons are long-lived, with every security header', async () => {
    for (const p of ['/vendor/osmd.min.js', '/vendor/piano/piano-060.mp3', '/icon-512.png', '/icon.svg?v=2']) {
      const r = await call(p);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('cache-control'), p).toBe(LONG);
      expect(secure(r), p).toBe(true);
      await r.arrayBuffer();
    }
  });
  it('the page, sw.js, app JS / CSS, the manifest and /api are not long-lived', async () => {
    const page = await nav('/');
    expect(page.headers.get('cache-control')).toBe('no-cache');
    await page.text();
    for (const p of ['/sw.js', '/js/app.js', '/css/app.css', '/manifest.webmanifest']) {
      const r = await call(p);
      expect(r.status, p).toBe(200);
      expect(r.headers.get('cache-control'), p).toBe('no-cache');
      expect(secure(r), p).toBe(true);
      await r.arrayBuffer();
    }
    const h = await call('/api/health');
    expect(h.headers.get('cache-control') || '').not.toContain('max-age=31536000');
    await h.arrayBuffer();
    expect(cacheControlFor('/vendor/pyodide/pyodide.asm.wasm')).toBe(LONG);
    expect(cacheControlFor('/fonts/x.woff2')).toBe(LONG);
    expect(cacheControlFor('/index.html')).toBe('no-cache');
  });
  it('a static file still needs the sign-in', async () => {
    for (const p of ['/vendor/osmd.min.js', '/icon-512.png', '/js/app.js', '/sw.js']) {
      const r = await call(p, { as: null });
      expect(r.status, p).toBe(401);
      expect(r.headers.get('cache-control') || '', p).not.toContain('max-age=31536000');
      await r.arrayBuffer();
    }
  });
});
