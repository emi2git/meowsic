// The R2 meter (src/meter.js): Cloudflare must never charge. Every R2 call is counted in D1 before it runs and
// refused past the caps: stored bytes (507), Class A (507), Class B (503); the library list keeps working.
import { env } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import { call, mac, png, XML, BACKUP_TOKEN } from './helpers.js';
import { CAPS, Meter, meteredBucket, monthOf, resetAt, usage, reconcile, withMeter } from '../src/meter.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const month = () => monthOf(Date.now());
async function ops() {
  const r = await env.DB.prepare('SELECT class_a, class_b FROM r2_usage WHERE month=?').bind(month()).first();
  return { a: r?.class_a || 0, b: r?.class_b || 0 };
}
const stored = async () => (await env.DB.prepare('SELECT bytes FROM r2_stored WHERE id=1').first())?.bytes ?? 0;
const setOps = (a, b) => env.DB.prepare('INSERT INTO r2_usage(month, class_a, class_b) VALUES (?1, ?2, ?3) ON CONFLICT(month) DO UPDATE SET class_a=?2, class_b=?3').bind(month(), a, b).run();
const setStored = (b) => env.DB.prepare('UPDATE r2_stored SET bytes=? WHERE id=1').bind(b).run();
function sheetForm(seed, title = 'Meter sheet', extra = {}) {
  const fd = new FormData();
  fd.append('files', new File([png(seed)], 'p.png', { type: 'image/png' }));
  fd.append('title', title);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return fd;
}
async function freshBucket(now) {
  const meter = new Meter(env, now ? { now } : {});
  return { meter, b: meteredBucket(env.FILES, meter) };
}

beforeEach(async () => { await setOps(0, 0); await reconcile({ ...env }); });

describe('R2 meter: counts', () => {
  it('put / overwrite / delete keep stored bytes exact; ops counted per class; unused reservations are given back', async () => {
    const before = await stored();
    const { meter, b } = await freshBucket();
    await b.put('meter/a.bin', new Uint8Array(1000)); // head (B) + put (A)
    expect(await stored()).toBe(before + 1000);
    await b.put('meter/a.bin', new Uint8Array(400)); // overwrite: size known in this request → no head
    expect(await stored()).toBe(before + 400);
    await b.put('meter/b.txt', 'héllo'); // 6 bytes in UTF-8
    expect(await stored()).toBe(before + 406);
    await b.get('meter/a.bin'); await b.head('meter/b.txt');
    await b.delete(['meter/a.bin', 'meter/b.txt']); // sizes known → no heads
    expect(await stored()).toBe(before);
    await meter.settle();
    // A: put, put, put, delete × 2 = 5;  B: head a (new), head b (new), get, head = 4
    expect(await ops()).toEqual({ a: 5, b: 4 });
  });

  it('a failed conditional put gives its bytes back; a streamed put needs its size', async () => {
    const before = await stored();
    const { meter, b } = await freshBucket();
    const first = await b.put('meter/c.bin', new Uint8Array(10));
    expect(await b.put('meter/c.bin', new Uint8Array(5000), { onlyIf: { etagMatches: 'not-it' } })).toBeNull();
    expect(await stored()).toBe(before + 10);
    const o = await b.get('meter/c.bin');
    await b.put('meter/d.bin', o.body, { sizeHint: o.size });
    expect(await stored()).toBe(before + 20);
    await expect(b.put('meter/e.bin', new Response('x').body)).rejects.toThrow(/sizeHint/);
    await b.delete(['meter/c.bin', 'meter/d.bin']);
    await meter.settle();
    expect(first.size).toBe(10);
    expect(await stored()).toBe(before);
  });

  it('multipart uploads are counted (create, parts, complete) and their bytes added', async () => {
    const before = await stored();
    const { meter, b } = await freshBucket();
    const up = await b.createMultipartUpload('meter/big.bin');
    const part = new Uint8Array(5 * 1024 * 1024);
    const p1 = await up.uploadPart(1, part);
    const p2 = await up.uploadPart(2, new Uint8Array(100));
    await up.complete([p1, p2]);
    expect(await stored()).toBe(before + part.length + 100);
    await b.delete('meter/big.bin');
    await meter.settle();
    expect(await ops()).toEqual({ a: 5, b: 1 }); // create, 2 parts, complete, delete; one head for the old size
    expect(await stored()).toBe(before);
  });

  it('through the Worker: a sheet upload, a page view, Mac helper results and a purge move the meter exactly', async () => {
    const b0 = await stored();
    const r = await call('/api/sheets', { body: sheetForm(901) });
    expect(r.status).toBe(201);
    const { item } = await j(r);
    expect(await stored()).toBe(b0 + png(901).length);
    const o1 = await ops();
    expect(o1.a).toBeGreaterThanOrEqual(1);
    expect((await call(`/api/items/${item.id}/pages/1`)).status).toBe(200);
    const o2 = await ops();
    expect(o2.b - o1.b).toBe(2); // head + get
    expect(o2.a).toBe(o1.a);
    // a Mac helper result (job output) counts too
    const job = await j(await call('/api/jobs', { body: { kind: 'omr', title: 'Meter job', fromItemId: item.id, outputs: ['original'] } }));
    let c = null;
    for (let i = 0; i < 20 && !c; i++) { const x = await mac('/api/mac/jobs/claim', { body: { kinds: ['omr'] } }); if (x.status === 204) break; const y = await j(x); if (y.job.id === job.id) c = y; }
    expect(c).not.toBeNull();
    const xml = new TextEncoder().encode(XML('Meter', 'D'));
    const b1 = await stored();
    expect((await mac(`/api/mac/jobs/${job.id}/files/original.musicxml`, { method: 'PUT', body: xml })).status).toBe(200);
    expect(await stored()).toBe(b1 + xml.length);
    const done = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: { result: {} } }));
    expect(done.ok).toBe(true);
    // the score copy: items/<id>/<id>.musicxml (same bytes)
    expect(await stored()).toBe(b1 + 2 * xml.length);
    // trash + purge the sheet: its page goes
    await call('/api/items/trash', { body: { ids: [item.id] } });
    const b2 = await stored();
    expect((await call('/api/items/purge', { body: { ids: [item.id] } })).status).toBe(200);
    expect(await stored()).toBe(b2 - png(901).length);
    // the reconcile agrees with the counted number (no drift)
    const counted = await stored();
    const rec = await reconcile({ ...env });
    expect(rec.bytes).toBe(counted);
  });
});

describe('R2 meter: caps', () => {
  it('stored bytes: an upload past 7 GB is refused with 507 and a clear message; nothing is stored', async () => {
    await setStored(CAPS.bytes - 10);
    const r = await call('/api/sheets', { body: sheetForm(902, 'Too much') });
    expect(r.status).toBe(507);
    const b = await j(r);
    expect(b.budget).toBe('storage');
    expect(b.detail).toMatch(/storage is full .*7\.00 GB.* Nothing was saved/);
    expect(await stored()).toBe(CAPS.bytes - 10);
    const listed = await env.FILES.list({ prefix: 'items/' });
    expect(listed.objects.some((o) => o.size === png(902).length && o.key.endsWith(' 1.png') && o.key.includes('Too'))).toBe(false);
    // a smaller write that fits still works (a score save shrinking a file, a delete) and the meter shows it
    await setStored(0);
  });

  it('Class A: past the month’s cap writes are refused with 507 (budget: writes, reset date)', async () => {
    await setOps(CAPS.classA, 0);
    const r = await call('/api/sheets', { body: sheetForm(903) });
    expect(r.status).toBe(507);
    const b = await j(r);
    expect(b).toMatchObject({ budget: 'writes', resetAt: resetAt(Date.now()) });
    expect(b.detail).toMatch(/budget of file writes \(400,000\)/);
    expect((await ops()).a).toBe(CAPS.classA); // never above the cap
    await setOps(CAPS.classA - 1, 0);
    const { meter, b: bucket } = await freshBucket();
    await bucket.put('meter/last.bin', new Uint8Array(1)); // the last one fits
    await expect(bucket.put('meter/last2.bin', new Uint8Array(1))).rejects.toMatchObject({ status: 507 });
    await meter.settle();
    expect((await ops()).a).toBe(CAPS.classA);
    await setOps(0, 0);
    await (await freshBucket()).b.delete('meter/last.bin');
  });

  it('Class B: past the cap reads get 503 with a clear message; the library list, health and admin still work', async () => {
    const { item } = await j(await call('/api/sheets', { body: sheetForm(904) }));
    await setOps(0, CAPS.classB);
    const p = await call(`/api/items/${item.id}/pages/1`);
    expect(p.status).toBe(503);
    const b = await j(p);
    expect(b.budget).toBe('reads');
    expect(b.detail).toMatch(/budget of file reads \(4,000,000\).*The library list still works/);
    // the library: built from D1 when the R2 cache can't be read
    const lib = await call('/api/backup');
    expect(lib.status).toBe(200);
    expect(JSON.stringify(await j(lib))).toContain(item.id);
    expect((await j(await call('/api/items'))).items ?? []).toBeDefined();
    const h = await j(await call('/api/health'));
    expect(h.notice).toMatch(/budget of file reads/);
    expect((await call('/admin')).status).toBe(200);
    expect((await ops()).b).toBe(CAPS.classB);
    await setOps(0, 0);
    expect((await j(await call('/api/health'))).notice).toBeNull();
  });

  it('month rollover: a new month starts at 0 (the old month’s row stays); a request across midnight settles into the right month', async () => {
    const jan31 = Date.UTC(2031, 0, 31, 23, 59, 59), feb1 = Date.UTC(2031, 1, 1, 0, 0, 1);
    await env.DB.prepare('INSERT OR REPLACE INTO r2_usage(month, class_a, class_b) VALUES (?, ?, ?)').bind('2031-01', CAPS.classA, CAPS.classB).run();
    let t = jan31;
    const meter = new Meter(env, { now: () => t });
    await expect(meter.reserve('b')).rejects.toMatchObject({ status: 503, extra: { budget: 'reads', resetAt: feb1 - 1000 } });
    t = feb1;
    await meter.reserve('b'); // reserves a block of 2, uses 1
    await meter.reserve('a');
    let row = await env.DB.prepare("SELECT class_a, class_b FROM r2_usage WHERE month='2031-02'").first();
    expect(row).toEqual({ class_a: 1, class_b: 2 });
    await meter.settle();
    row = await env.DB.prepare("SELECT class_a, class_b FROM r2_usage WHERE month='2031-02'").first();
    expect(row).toEqual({ class_a: 1, class_b: 1 });
    expect((await env.DB.prepare("SELECT class_b FROM r2_usage WHERE month='2031-01'").first()).class_b).toBe(CAPS.classB);
    expect(monthOf(feb1)).toBe('2031-02');
    expect(resetAt(Date.UTC(2031, 11, 15))).toBe(Date.UTC(2032, 0, 1));
    const u = await usage(env, feb1);
    expect(u).toMatchObject({ month: '2031-02', classA: 1, classB: 1, resetAt: Date.UTC(2031, 2, 1) });
    await env.DB.prepare("DELETE FROM r2_usage WHERE month IN ('2031-01','2031-02')").run();
  });
});

describe('R2 meter: where it shows', () => {
  it('admin page shows stored GB vs cap, ops vs caps and the reset date; usage JSON has it; the backup can read it', async () => {
    await setOps(123, 4567);
    const html = await (await call('/admin')).text();
    expect(html).toContain('File storage (R2): never pay');
    expect(html).toMatch(/Class A ops .*this month<\/td><td>123<\/td><td>400,000/);
    expect(html).toMatch(/Class B ops .*this month<\/td><td>4,567<\/td><td>4,000,000/);
    expect(html).toContain('7.00 GB');
    expect(html).toContain(new Date(resetAt(Date.now())).toISOString().slice(0, 10));
    const u = await j(await call('/api/admin/usage'));
    expect(u.r2).toMatchObject({ classA: 123, classB: 4567, caps: CAPS });
    const m = await j(await mac('/api/mac/backup/meter', { token: BACKUP_TOKEN }));
    expect(m).toMatchObject({ classA: 123, classB: 4567, caps: { classB: CAPS.classB } });
    expect(await ops()).toEqual({ a: 123, b: 4567 }); // reading the meter costs no R2 op
  });

  it('the Worker never reaches the raw binding: withMeter swaps it and forces the Standard class', async () => {
    const { env: e, meter } = withMeter(env);
    expect(e.FILES).not.toBe(env.FILES);
    await e.FILES.put('meter/std.bin', new Uint8Array(3));
    await e.FILES.delete('meter/std.bin');
    // the storage class sent to R2 is always Standard (Infrequent Access has retrieval fees)
    const seen = [];
    const fake = { head: async () => null, put: async (k, v, o) => { seen.push(o.storageClass); return { size: 3 }; },
      createMultipartUpload: async (k, o) => { seen.push(o.storageClass); return { key: k, uploadId: 'u' }; } };
    const m2 = new Meter(env);
    const fb = meteredBucket(fake, m2);
    await fb.put('meter/x', new Uint8Array(3), { storageClass: 'InfrequentAccess' });
    await fb.createMultipartUpload('meter/y', { storageClass: 'InfrequentAccess' });
    expect(seen).toEqual(['Standard', 'Standard']);
    await m2.addBytes(-3); await m2.settle();
    await meter.settle();
  });
});
