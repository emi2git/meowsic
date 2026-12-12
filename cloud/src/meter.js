// R2 usage meter: Cloudflare must never charge. The account stays on the Free plan, and R2 is its only usage-billed
// part (free each month: 10 GB-month Standard storage, 1 M Class A ops, 10 M Class B ops). Meowsic and Emi Xiao Yang
// share the account: Meowsic gets CAPS below, Xiao Yang the rest of SHARE.account (cloud/SETUP.md "Never pay").
//
// Every R2 call of the Worker goes through meteredBucket() (index.js puts it in place of the raw binding for every
// request and the cron; nothing else may touch the raw binding: scripts/check-r2.mjs). Before an operation runs, it is
// RESERVED in D1 (table r2_usage, one row per UTC month) with a conditional UPDATE that fails past the cap, so a
// refused operation never reaches R2 and the count can never be under the real number:
//   - ops are reserved in small blocks per request (BLOCK) and what a request did not use is given back at its end
//     (Meter.settle). If that give-back is lost, the meter only over-counts (safe side).
//   - bytes: a put reserves (new size − old size) in r2_stored before it runs (old size from a list / head in the same
//     request, or a head); a failed put gives it back; a delete subtracts the sizes,
//     each object version once (r2_gone: two purges at the same time can't subtract it twice). The daily cron sets the exact
//     number from a full R2 list (reconcile) and keeps the difference as `drift`.
// D1 writes: about one per request that touches R2 (the free plan allows 100 k per day; Workers allow 100 k requests).
import { HttpError } from './http.js';

export const GB = 1000 ** 3; // decimal GB: smaller than GiB, so the cap errs on the safe side
// Meowsic's share. Account-wide: Meowsic + Xiao Yang ≤ 9 GB / 500 k / 5 M, half of the free 1 M / 10 M ops.
export const CAPS = { bytes: 7 * GB, classA: 400_000, classB: 4_000_000 };
export const SHARE = {
  free: { bytes: 10 * GB, classA: 1_000_000, classB: 10_000_000 },
  account: { bytes: 9 * GB, classA: 500_000, classB: 5_000_000 },
  xiaoYang: { bytes: 2 * GB, classA: 100_000, classB: 1_000_000 },
};
const BLOCK = { a: 1, b: 2 }; // a page view is head + get = 2 Class B: no give-back write for the common case

export const monthOf = (t) => new Date(t).toISOString().slice(0, 7);
export function resetAt(t) { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
const day = (t) => new Date(t).toISOString().slice(0, 10);
const fmtN = (n) => Number(n).toLocaleString('en-US');
const fmtGB = (b) => `${(b / GB).toFixed(2)} GB`;

export function storageFull(used = CAPS.bytes) {
  return new HttpError(507, `Meowsic's file storage is full (${fmtGB(used)} of ${fmtGB(CAPS.bytes)}). Nothing was saved. Empty the Trash or ask the admin.`, { budget: 'storage' });
}
export function budgetError(cls, t) {
  const r = resetAt(t);
  if (cls === 'a') return new HttpError(507, `Meowsic has used this month's budget of file writes (${fmtN(CAPS.classA)}). Nothing was saved. It starts again on ${day(r)}.`, { budget: 'writes', resetAt: r });
  return new HttpError(503, `Meowsic has used this month's budget of file reads (${fmtN(CAPS.classB)}): pages, scores and audio can't be opened until ${day(r)}. The library list still works.`, { budget: 'reads', resetAt: r });
}

export class Meter {
  constructor(env, { now = Date.now } = {}) {
    this.db = env.DB;
    this.now = now;
    this.left = { a: 0, b: 0 };
    this.month = null;
    this.sizes = new Map(); // key → size seen in this request (list / head / get / put / delete)
    this.versions = new Map(); // key → the R2 object version that size belongs to
  }

  /** Reserve n operations of class 'a' | 'b'; throws the budget error past the cap. */
  async reserve(cls, n = 1) {
    const t = this.now(), m = monthOf(t);
    if (this.month !== m) { await this.settle(); this.month = m; } // a new month: what was left was counted in the old one
    if (this.left[cls] >= n) { this.left[cls] -= n; return; }
    const need = n - this.left[cls];
    const col = cls === 'a' ? 'class_a' : 'class_b', cap = cls === 'a' ? CAPS.classA : CAPS.classB;
    for (const k of [...new Set([Math.max(need, BLOCK[cls]), need])]) {
      const r = await this.db.prepare(`INSERT INTO r2_usage(month, ${col}, updated_at) VALUES (?1, ?2, ?4)
        ON CONFLICT(month) DO UPDATE SET ${col} = ${col} + ?2, updated_at = ?4 WHERE ${col} + ?2 <= ?3 RETURNING ${col} AS n`).bind(m, k, cap, t).first();
      if (r && r.n <= cap) { this.left[cls] += k - n; return; }
    }
    throw budgetError(cls, t);
  }

  /** Give back what this request reserved and did not use. */
  async settle() {
    const { a, b } = this.left;
    if (!this.month || (!a && !b)) return;
    this.left = { a: 0, b: 0 };
    await this.db.prepare('UPDATE r2_usage SET class_a = MAX(0, class_a - ?1), class_b = MAX(0, class_b - ?2) WHERE month = ?3').bind(a, b, this.month).run();
  }

  async reserveBytes(delta) {
    if (!(delta > 0)) return;
    const r = await this.db.prepare(`INSERT INTO r2_stored(id, bytes, objects) VALUES (1, ?1, 0)
      ON CONFLICT(id) DO UPDATE SET bytes = bytes + ?1 WHERE bytes + ?1 <= ?2 RETURNING bytes`).bind(delta, CAPS.bytes).first();
    if (!r || r.bytes > CAPS.bytes) {
      const cur = await this.db.prepare('SELECT bytes FROM r2_stored WHERE id=1').first();
      throw storageFull(cur?.bytes ?? CAPS.bytes);
    }
  }

  /** Deleted objects ({key, version, size}): subtract each once, even when two requests delete it at the same time
   *  (the first to record key + version in r2_gone subtracts; the other one finds the row and does not). */
  async freeOnce(gone, t = this.now()) {
    if (!gone.length) return;
    const st = this.db.prepare('INSERT INTO r2_gone(key, version, at) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING RETURNING key');
    const res = await this.db.batch(gone.map((g) => st.bind(g.key, g.version, t)));
    let freed = 0;
    res.forEach((r, i) => { if (r.results?.length) freed += gone[i].size; });
    await this.addBytes(-freed);
  }

  async addBytes(delta) {
    if (!delta) return;
    await this.db.prepare('UPDATE r2_stored SET bytes = MAX(0, bytes + ?1) WHERE id=1').bind(delta).run();
  }
}

function sizeOf(value, hint) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return new TextEncoder().encode(value).byteLength;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return value.size;
  if (Number.isFinite(hint) && hint >= 0) return hint;
  throw new Error('meter: a streamed put needs sizeHint');
}

/** The R2 binding as the app sees it: same calls, each counted (and refused past the caps). Standard class only. */
export function meteredBucket(raw, meter) {
  const seen = (key, o) => { meter.sizes.set(key, o ? o.size : 0); if (o) meter.versions.set(key, o.version); else meter.versions.delete(key); };
  const known = async (key) => {
    if (meter.sizes.has(key)) return meter.sizes.get(key);
    await meter.reserve('b');
    const h = await raw.head(key);
    seen(key, h);
    return h ? h.size : 0;
  };
  const wrapUpload = (up, old) => {
    let parts = 0;
    return {
      key: up.key, uploadId: up.uploadId,
      async uploadPart(n, value, opts = {}) {
        const { sizeHint, ...o } = opts;
        const size = sizeOf(value, sizeHint);
        await meter.reserve('a');
        await meter.reserveBytes(size);
        try { const p = await up.uploadPart(n, value, o); parts += size; return p; } catch (e) { await meter.addBytes(-size); throw e; }
      },
      async complete(list) {
        await meter.reserve('a');
        const obj = await up.complete(list);
        await meter.addBytes(obj.size - parts - old); // the old object (if any) is replaced
        seen(up.key, obj);
        return obj;
      },
      async abort() { await meter.reserve('a'); await up.abort(); await meter.addBytes(-parts); parts = 0; },
    };
  };
  return {
    async head(key) {
      await meter.reserve('b');
      const h = await raw.head(key);
      seen(key, h);
      return h;
    },
    async get(key, opts) {
      await meter.reserve('b');
      const o = await raw.get(key, opts);
      if (o) seen(key, o);
      return o;
    },
    async list(opts) {
      await meter.reserve('a');
      const l = await raw.list(opts);
      for (const o of l.objects) seen(o.key, o);
      return l;
    },
    async put(key, value, opts = {}) {
      const { sizeHint, storageClass: _ignored, ...o } = opts;
      const size = sizeOf(value, sizeHint);
      const old = await known(key);
      await meter.reserve('a');
      const delta = size - old;
      await meter.reserveBytes(delta);
      let obj;
      try { obj = await raw.put(key, value, { ...o, storageClass: 'Standard' }); } // never Infrequent Access (retrieval fees)
      catch (e) { await meter.addBytes(-Math.max(delta, 0)); throw e; }
      if (!obj) { await meter.addBytes(-Math.max(delta, 0)); return null; } // onlyIf did not match: nothing written
      await meter.addBytes(obj.size - size + Math.min(delta, 0));
      seen(key, obj);
      return obj;
    },
    async delete(keys) {
      const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
      if (!list.length) return;
      const gone = [];
      for (const k of list) { const size = await known(k); if (size > 0) gone.push({ key: k, version: meter.versions.get(k) || '?', size }); }
      await meter.reserve('a', list.length); // DeleteObject is free at Cloudflare today; counted anyway (safe side)
      await raw.delete(list);
      for (const k of list) seen(k, null);
      await meter.freeOnce(gone); // a concurrent delete of the same object version subtracts it only once
    },
    async createMultipartUpload(key, opts = {}) {
      const old = await known(key);
      await meter.reserve('a');
      const { storageClass: _ignored, ...o } = opts;
      return wrapUpload(await raw.createMultipartUpload(key, { ...o, storageClass: 'Standard' }), old);
    },
    resumeMultipartUpload() { throw new Error('meter: resumeMultipartUpload is not supported (parts would go uncounted)'); },
  };
}

/** The meter as numbers (admin page, health, the Mac backup). */
export async function usage(env, t = Date.now()) {
  const m = monthOf(t);
  const [ops, st] = await env.DB.batch([
    env.DB.prepare('SELECT class_a, class_b FROM r2_usage WHERE month=?').bind(m),
    env.DB.prepare('SELECT bytes, objects, reconciled_at, drift FROM r2_stored WHERE id=1'),
  ]);
  const o = ops.results[0] || {}, s = st.results[0] || {};
  return {
    month: m, resetAt: resetAt(t),
    bytes: s.bytes || 0, objects: s.objects || 0, reconciledAt: s.reconciled_at ?? null, drift: s.drift ?? null,
    classA: o.class_a || 0, classB: o.class_b || 0, caps: CAPS, share: SHARE,
  };
}

/** What the app should tell its user (null when all is well). */
export function blocked(u) {
  const out = [];
  if (u.classB >= CAPS.classB) out.push(budgetError('b', u.resetAt - 1).message);
  if (u.classA >= CAPS.classA) out.push(budgetError('a', u.resetAt - 1).message);
  if (u.bytes >= CAPS.bytes * 0.99) out.push(storageFull(u.bytes).message);
  return out.length ? out.join(' ') : null;
}

/** Cron: the exact stored bytes from a full R2 list (through the metered bucket: the lists count as Class A). */
export async function reconcile(env) {
  let cursor, bytes = 0, objects = 0;
  do {
    const l = await env.FILES.list({ cursor, limit: 1000 });
    for (const o of l.objects) { bytes += o.size; objects++; }
    cursor = l.truncated ? l.cursor : undefined;
  } while (cursor);
  await env.DB.prepare(`INSERT INTO r2_stored(id, bytes, objects, reconciled_at, drift) VALUES (1, ?1, ?2, ?3, 0)
    ON CONFLICT(id) DO UPDATE SET drift = bytes - ?1, bytes = ?1, objects = ?2, reconciled_at = ?3`).bind(bytes, objects, Date.now()).run();
  return { bytes, objects };
}

/** env with the metered bucket in place of the raw one (the only way the app reaches R2). */
export function withMeter(env, opts) {
  const meter = new Meter(env, opts);
  return { env: { ...env, FILES: meteredBucket(env.FILES, meter) }, meter };
}
