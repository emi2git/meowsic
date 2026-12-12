// Fixed-window counters in D1 (table `rate`). hit() returns true while the key is under its limit.
export async function hit(env, key, limit, windowMs) {
  const t = Date.now();
  const start = Math.floor(t / windowMs) * windowMs;
  const k = `${key}:${start}`;
  const row = await env.DB.prepare('INSERT INTO rate(key, n, until) VALUES (?1, 1, ?2) ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n')
    .bind(k, start + windowMs).first();
  return (row?.n ?? 1) <= limit;
}

/** Adds n (e.g. bytes) to a fixed-window counter; true while the total stays ≤ limit. */
export async function add(env, key, n, limit, windowMs) {
  const t = Date.now();
  const start = Math.floor(t / windowMs) * windowMs;
  const row = await env.DB.prepare('INSERT INTO rate(key, n, until) VALUES (?1, ?3, ?2) ON CONFLICT(key) DO UPDATE SET n = n + ?3 RETURNING n')
    .bind(`${key}:${start}`, start + windowMs, Math.max(0, Math.floor(n))).first();
  return (row?.n ?? n) <= limit;
}

export async function prune(env) {
  await env.DB.prepare('DELETE FROM rate WHERE until < ?').bind(Date.now()).run();
}
