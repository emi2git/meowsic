// A Mac job from the cloud version (POST /api/jobs, kinds in cloud/src/jobs.js): the Mac helper takes it when it next
// looks (every 10–60 s), the app polls GET /api/jobs/{id} and gets the job's result. Used where the Mac server answered
// at once (Find chords online, Photos album, Simple piano's main note): the wait is shown as the job's last log line.
//   const result = await macJob({kind: 'chords', op: 'search', q}, (job) => show(job.log.at(-1)?.msg))
export async function macJob(body, onProgress, { every = 2000, maxMs = 20 * 60_000, signal } = {}) {
  const r = await fetch('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(typeof j.detail === 'string' ? j.detail : `Not queued (${r.status})`), { status: r.status });
  return waitJob(j, onProgress, { every, maxMs, signal });
}

export async function waitJob(job, onProgress, { every = 2000, maxMs = 20 * 60_000, signal } = {}) {
  const t0 = Date.now();
  onProgress?.(job);
  for (;;) {
    if (signal?.aborted) throw Object.assign(new Error('Stopped'), { aborted: true });
    if (job.status === 'done') return job.result;
    if (job.status === 'failed' || job.status === 'cancelled') throw new Error(job.log?.at(-1)?.msg || 'The Mac could not do it.');
    if (Date.now() - t0 > maxMs) throw new Error('The Mac has not taken it yet — it stays queued (Add music shows it).');
    await new Promise((res) => setTimeout(res, every));
    const r = await fetch(`/api/jobs/${encodeURIComponent(job.id)}`, { cache: 'no-store' });
    if (r.ok) { job = await r.json(); onProgress?.(job); }
  }
}

export const jobNote = (job) => (job.status === 'queued' ? 'Waiting for the Mac…' : job.log?.at(-1)?.msg || 'The Mac is on it…');
