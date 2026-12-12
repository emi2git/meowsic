import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, png } from './helpers.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
function form(files, fields = {}) {
  const fd = new FormData();
  for (const [name, bytes, type] of files) fd.append('files', new File([bytes], name, { type }));
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

describe('sheet upload and item files', () => {
  it('uploads pages (type sniffed), serves them with ETag / 304 / range and nosniff + sandbox', async () => {
    const r = await call('/api/sheets', { body: form([['a.png', png(1), 'image/png'], ['b.png', png(2), 'image/png']], { title: 'Two pages', tags: '["Kids"]', last_modified: '[1700000000000, 1700000001000]' }) });
    expect(r.status).toBe(201);
    const { item, skipped } = await j(r);
    expect(item).toMatchObject({ kind: 'sheet', title: 'Two pages', pages: 2, tags: ['Kids'], originAt: 1700000000000 });
    expect(item.pageFiles).toEqual([`${item.id} 1.png`, `${item.id} 2.png`]);
    expect(skipped).toEqual([]);
    const p = await call(`/api/items/${item.id}/pages/1`);
    expect(p.status).toBe(200);
    expect(p.headers.get('content-type')).toBe('image/png');
    expect(p.headers.get('x-content-type-options')).toBe('nosniff');
    expect(p.headers.get('content-security-policy')).toContain('sandbox');
    const bytes = new Uint8Array(await p.arrayBuffer());
    expect(bytes.length).toBe(png(1).length);
    expect((await call(`/api/items/${item.id}/pages/1`, { headers: { 'If-None-Match': p.headers.get('etag') } })).status).toBe(304);
    const part = await call(`/api/items/${item.id}/file/${encodeURIComponent(`${item.id} 2.png`)}`, { headers: { Range: 'bytes=0-7' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 0-7/${png(2).length}`);
    expect((await call(`/api/items/${item.id}/thumb/1?w=240`)).status).toBe(200);
    expect((await call(`/api/items/${item.id}/pages/3`)).status).toBe(404);
    // the D1 files index
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM item_file WHERE item_id=?').bind(item.id).first()).n).toBe(2);
  });

  it('adds pages to an existing sheet; duplicates are skipped; all duplicates → 409', async () => {
    const { item } = await j(await call('/api/sheets', { body: form([['a.png', png(10), 'image/png']], { title: 'Dup' }) }));
    const more = await j(await call('/api/sheets', { body: form([['b.png', png(11), 'image/png'], ['a-again.png', png(10), 'image/png']], { item_id: item.id }) }));
    expect(more.item.pages).toBe(2);
    expect(more.skipped).toEqual([{ file: 'a-again.png', duplicateOf: item.id }]);
    expect((await call('/api/sheets', { body: form([['c.png', png(10), 'image/png']]) })).status).toBe(409);
  });

  it('refuses what is not an image (whatever its name / type), PDFs need the Mac, big uploads → 413', async () => {
    const html = new TextEncoder().encode('<html><script>alert(1)</script></html>');
    expect((await call('/api/sheets', { body: form([['evil.png', html, 'image/png']]) })).status).toBe(415);
    const pdf = new TextEncoder().encode('%PDF-1.4\n%fake test pdf\n');
    const r = await call('/api/sheets', { body: form([['book.pdf', pdf, 'application/pdf']]) });
    expect(r.status).toBe(501);
    expect((await j(r)).macOnly).toBe(true);
    const big = new Uint8Array(26 * 1024 * 1024); big.set(png(3));
    expect((await call('/api/sheets', { body: form([['big.png', big, 'image/png']]) })).status).toBe(413);
    const fd = form([['a.png', png(4), 'image/png']]);
    expect((await call('/api/sheets', { body: fd, headers: { 'Content-Length': String(70 * 1024 * 1024) } })).status).toBe(413);
  });

  it('paths cannot leave the item; unknown types download as attachments', async () => {
    const { item } = await j(await call('/api/sheets', { body: form([['a.png', png(20), 'image/png']], { title: 'Paths' }) }));
    expect((await call(`/api/items/${item.id}/file/..%2F..%2Fcache%2Fitems.json`)).status).toBe(400);
    expect((await call(`/api/items/${item.id}/file/.history%2Fx`)).status).toBe(400);
    await env.FILES.put(`items/${item.id}/notes.html`, '<script>alert(1)</script>');
    const r = await call(`/api/items/${item.id}/file/notes.html`);
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    expect(r.headers.get('content-disposition')).toBe('attachment');
  });

  it('an audio upload makes a queued transcribe job; non-audio is refused', async () => {
    const fd = new FormData();
    const m4a = new Uint8Array(64); m4a.set(new TextEncoder().encode('\0\0\0 ftypM4A '));
    fd.append('file', new File([m4a], 'tune.m4a'));
    fd.append('title', 'Tune'); fd.append('outputs', '["original","easy"]');
    const r = await call('/api/jobs/upload', { body: fd });
    expect(r.status).toBe(201);
    const job = await j(r);
    expect(job).toMatchObject({ kind: 'transcribe', status: 'queued', title: 'Tune', outputs: ['original', 'easy'] });
    // F12: the input carries the upload's real SHA-256 (the Mac helper refuses inputs without one)
    const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', m4a))].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect((await env.DB.prepare('SELECT sha256 FROM job_input WHERE job_id=?').bind(job.id).first()).sha256).toBe(hex);
    const bad = new FormData();
    bad.append('file', new File(['<html></html>'], 'x.html'));
    expect((await call('/api/jobs/upload', { body: bad })).status).toBe(415);
  });
});
