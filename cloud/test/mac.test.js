import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, mac, png, XML, BACKUP_TOKEN } from './helpers.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
async function sheet(seed, title = 'OMR sheet') {
  const fd = new FormData();
  fd.append('files', new File([png(seed)], 'p.png', { type: 'image/png' }));
  fd.append('title', title);
  return (await j(await call('/api/sheets', { body: fd }))).item;
}
// claim until we get the job we want (other test files' jobs may be queued in the same storage)
async function claimJob(id, kinds) {
  for (let i = 0; i < 20; i++) {
    const r = await mac('/api/mac/jobs/claim', { body: { kinds } });
    if (r.status === 204) return null;
    const c = await j(r);
    if (c.job.id === id) return c;
  }
  return null;
}
const MXL = (n) => new TextEncoder().encode(XML('Made', n));

describe('Mac helper API: tokens and scopes', () => {
  it('no / bad token → 401; constant-time hash check; scopes are separate', async () => {
    expect((await mac('/api/mac/jobs/claim', { token: '', body: {} })).status).toBe(401);
    expect((await mac('/api/mac/jobs/claim', { token: 'x'.repeat(40), body: {} })).status).toBe(401);
    expect((await mac('/api/mac/jobs/claim', { token: BACKUP_TOKEN, body: {} })).status).toBe(403);
    expect((await mac('/api/mac/backup/tables')).status).toBe(403);
    expect((await mac('/api/mac/backup/tables', { token: BACKUP_TOKEN })).status).toBe(200);
    // an Access user (no bearer) can't use it either
    expect((await call('/api/mac/backup/tables')).status).toBe(401);
  });

  it('bad tokens are rate limited per IP', async () => {
    const codes = [];
    for (let i = 0; i < 23; i++) codes.push((await mac('/api/mac/jobs/claim', { token: 'y'.repeat(40), ip: '192.0.2.77', body: {} })).status);
    expect(codes.slice(0, 20).every((c) => c === 401)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });
});

describe('Mac helper API: a job from claim to done', () => {
  it('omr: claim with lease, input download only while held, heartbeat, result upload checks, done makes the score', async () => {
    const sh = await sheet(501);
    const job = await j(await call('/api/jobs', { body: { kind: 'omr', title: 'From photo', fromItemId: sh.id, outputs: ['original'] } }));
    expect(job.status).toBe('queued');
    const c = await claimJob(job.id, ['omr']);
    expect(c.leaseSeconds).toBe(300);
    expect(c.job).toMatchObject({ id: job.id, kind: 'omr', params: { fromItemId: sh.id } });
    expect(c.job.inputs).toEqual([expect.objectContaining({ name: 'page-1.png', key: `items/${sh.id}/${sh.id} 1.png`, size: png(501).length })]);
    expect(c.job.inputs[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    // nobody else gets it now
    expect(await claimJob(job.id, ['omr'])).toBeNull();
    // inputs: only listed keys
    const f = await mac(`/api/mac/files/${c.job.inputs[0].key.split('/').map(encodeURIComponent).join('/')}`);
    expect(f.status).toBe(200);
    expect(new Uint8Array(await f.arrayBuffer()).length).toBe(png(501).length);
    const other = await sheet(502, 'Not mine');
    expect((await mac(`/api/mac/files/items/${other.id}/${encodeURIComponent(`${other.id} 1.png`)}`)).status).toBe(403);
    expect((await mac('/api/mac/files/cache/items.json')).status).toBe(403);
    // heartbeat
    const hb = await mac(`/api/mac/jobs/${job.id}/heartbeat`, { body: { progress: 0.5, message: 'Reading the notes' } });
    expect(hb.status).toBe(200);
    const st = await j(await call(`/api/jobs/${job.id}`));
    expect(st).toMatchObject({ status: 'running', progress: 0.5 });
    expect(st.log.at(-1).msg).toBe('Reading the notes');
    // results: fixed names, real types, size caps
    expect((await mac(`/api/mac/jobs/${job.id}/files/evil.sh`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })).status).toBe(400);
    expect((await mac(`/api/mac/jobs/${job.id}/files/vocal.m4a`, { method: 'PUT', body: new Uint8Array([1, 2, 3]) })).status).toBe(400);
    expect((await mac(`/api/mac/jobs/${job.id}/files/original.musicxml`, { method: 'PUT', body: new TextEncoder().encode('<html>no</html>') })).status).toBe(415);
    expect((await mac(`/api/mac/jobs/${job.id}/files/original.mid`, { method: 'PUT', body: new Uint8Array(3 * 1024 * 1024) })).status).toBe(413);
    expect((await mac(`/api/mac/jobs/${job.id}/files/original.musicxml`, { method: 'PUT', body: MXL('E') })).status).toBe(200);
    const mid = new Uint8Array(32); mid.set(new TextEncoder().encode('MThd'));
    expect((await mac(`/api/mac/jobs/${job.id}/files/original.mid`, { method: 'PUT', body: mid })).status).toBe(200);
    const d = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: { result: { key: 'C', bpm: 96 } } }));
    expect(d.job.status).toBe('done');
    const ids = d.job.result;
    expect(ids.length).toBe(1);
    const made = await j(await call(`/api/items/${ids[0]}`));
    expect(made).toMatchObject({ kind: 'score', title: 'From photo', version: 'original', key: 'C', bpm: 96, midi: `${ids[0]}.mid` });
    expect(await (await call(`/api/items/${ids[0]}/musicxml`)).text()).toContain('<step>E</step>');
    // after done the inputs are closed again
    expect((await mac(`/api/mac/files/${c.job.inputs[0].key.split('/').map(encodeURIComponent).join('/')}`)).status).toBe(403);
    expect((await mac(`/api/mac/jobs/${job.id}/heartbeat`, { body: {} })).status).toBe(409);
    // the job shows in Activities with an Undo that moves its score to the Trash
    const act = (await j(await call('/api/activity'))).find((a) => a.id === job.id);
    expect(act.action).toBe('undo');
    await call(`/api/activity/${job.id}/undo`, { body: {} });
    expect((await j(await call(`/api/items/${ids[0]}`))).deleted).toBe(true);
  });

  it('M-MAC done shape: result.scores with files (musicxml, pdf, check data); params the helper reads', async () => {
    const sh = await sheet(601, 'Mac shape');
    const job = await j(await call('/api/jobs', { body: { kind: 'omr', title: 'Mac shape', fromItemId: sh.id, outputs: ['original'] } }));
    const c = await claimJob(job.id, ['omr']);
    expect(c.job.params).toMatchObject({ sheetTitle: 'Mac shape', outputs: ['original'], tags: [] });
    await mac(`/api/mac/jobs/${job.id}/files/original.musicxml`, { method: 'PUT', body: MXL('F') });
    await mac(`/api/mac/jobs/${job.id}/files/original.pdf`, { method: 'PUT', body: new TextEncoder().encode('%PDF-1.4 test') });
    await mac(`/api/mac/jobs/${job.id}/files/original.check.json`, { method: 'PUT', body: new TextEncoder().encode('{"pages":[{"file":"original.check-p1.jpg"}]}') });
    const jpg = new Uint8Array(16); jpg.set([0xff, 0xd8, 0xff, 0xe0]);
    await mac(`/api/mac/jobs/${job.id}/files/original.check-p1.jpg`, { method: 'PUT', body: jpg });
    expect((await mac(`/api/mac/jobs/${job.id}/files/original.check-p1.jpg`, { method: 'PUT', body: new Uint8Array([1, 2, 3, 4]) })).status).toBe(415);
    const d = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: { result: { scores: [{ version: 'original', title: 'Mac shape', artist: 'Band', album: 'Show', tags: ['Kids'], key: 'G', bpm: 88, staves: 2, source: 'From the sheet “Mac shape”',
      files: { musicxml: 'original.musicxml', pdf: 'original.pdf', check: 'original.check.json', checkPages: ['original.check-p1.jpg'] } }], message: 'ok' } } }));
    const id = d.job.result[0];
    const it_ = await j(await call(`/api/items/${id}`));
    expect(it_).toMatchObject({ artist: 'Band', album: 'Show', tags: ['Kids'], key: 'G', bpm: 88, staves: 2, pdf: `${id}.pdf`, source: 'From the sheet “Mac shape”' });
    expect(await env.FILES.head(`items/${id}/original.check-p1.jpg`)).not.toBeNull();
  });

  it('an expired lease can be claimed again; the old holder is locked out (X-Lease-Id)', async () => {
    const job = await j(await call('/api/jobs', { body: { kind: 'transcribe', title: 'Link', url: 'https://youtu.be/abcdefghijk', outputs: ['original'] } }));
    expect(job.source).toBe('YouTube');
    const first = await claimJob(job.id, ['transcribe']);
    expect(first.job.params.url).toBe('https://youtu.be/abcdefghijk');
    await env.DB.prepare('UPDATE job SET lease_until=? WHERE id=?').bind(Date.now() - 1000, job.id).run();
    expect((await mac(`/api/mac/jobs/${job.id}/heartbeat`, { body: {} })).status).toBe(409);
    const second = await claimJob(job.id, ['transcribe']);
    expect(second.job.lease).not.toBe(first.job.lease);
    expect((await mac(`/api/mac/jobs/${job.id}/heartbeat`, { body: {}, headers: { 'X-Lease-Id': first.job.lease } })).status).toBe(409);
    expect((await mac(`/api/mac/jobs/${job.id}/heartbeat`, { body: {}, headers: { 'X-Lease-Id': second.job.lease } })).status).toBe(200);
    expect((await env.DB.prepare('SELECT attempts FROM job WHERE id=?').bind(job.id).first()).attempts).toBe(2);
  });

  it('transcribe links: only YouTube / Facebook', async () => {
    expect((await call('/api/jobs', { body: { kind: 'transcribe', title: 'x', url: 'https://evil.example/a' } })).status).toBe(400);
    expect((await call('/api/jobs', { body: { kind: 'transcribe', title: 'x', url: 'file:///etc/passwd' } })).status).toBe(400);
    expect((await call('/api/jobs', { body: { kind: 'tags', title: 'x' } })).status).toBe(400);
  });

  it('failed → Failed jobs log; retry queues it again', async () => {
    const job = await j(await call('/api/jobs', { body: { kind: 'transcribe', title: 'Will fail', url: 'https://www.facebook.com/watch?v=1', outputs: ['original'] } }));
    await claimJob(job.id, ['transcribe']);
    expect((await mac(`/api/mac/jobs/${job.id}/failed`, { body: { error: 'download refused' } })).status).toBe(200);
    expect((await j(await call(`/api/jobs/${job.id}`))).status).toBe('failed');
    const f = (await j(await call('/api/failures'))).rows.find((x) => x.jobId === job.id);
    expect(f).toMatchObject({ source: 'facebook', error: 'download refused', canRetry: true });
    const re = await j(await call(`/api/failures/${f.id}/retry`, { body: {} }));
    expect(re.job.status).toBe('queued');
    expect((await call(`/api/failures/${f.id}/retry`, { body: {} })).status).toBe(409);
  });

  it('a cancelled job tells the helper to stop (409 cancelled)', async () => {
    const job = await j(await call('/api/jobs', { body: { kind: 'transcribe', title: 'Stop me', url: 'https://youtu.be/zzzzzzzzzzz' } }));
    await claimJob(job.id, ['transcribe']);
    await call(`/api/jobs/${job.id}/cancel`, { body: {} });
    const r = await mac(`/api/mac/jobs/${job.id}/heartbeat`, { body: {} });
    expect(r.status).toBe(409);
    expect((await j(r)).cancelled).toBe(true);
  });

  it('sing: vocal.m4a (+ vocal.wav) becomes the score’s sung audio', async () => {
    const s = await j(await call('/api/items', { body: { kind: 'score', title: 'Sung', musicxmlText: XML('Sung') } }));
    const job = await j(await call('/api/jobs', { body: { kind: 'sing', title: 'Sung', fromItemId: s.id, outputs: ['voice'] } }));
    const c = await claimJob(job.id, ['sing']);
    expect(c.job.inputs[0]).toMatchObject({ name: 'score.musicxml', key: `items/${s.id}/${s.id}.musicxml`, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const m4a = new Uint8Array(64); m4a.set(new TextEncoder().encode('\0\0\0 ftypM4A '));
    await mac(`/api/mac/jobs/${job.id}/files/vocal.m4a`, { method: 'PUT', body: m4a });
    const wav = new Uint8Array(64); wav.set(new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt '));
    expect((await mac(`/api/mac/jobs/${job.id}/files/vocal.wav`, { method: 'PUT', body: wav })).status).toBe(200);
    expect((await mac(`/api/mac/jobs/${job.id}/files/score.musicxml`, { method: 'PUT', body: MXL('A') })).status).toBe(400);
    await mac(`/api/mac/jobs/${job.id}/done`, { body: { result: { bpm: 100 } } });
    const it_ = await j(await call(`/api/items/${s.id}`));
    expect(it_).toMatchObject({ vocalAudio: `${s.id} vocal.m4a`, vocalBpm: 100 });
    expect((await call(`/api/items/${s.id}/vocal`, { headers: { Range: 'bytes=0-9' } })).status).toBe(206);
  });

  it('lyrics jobs stay on the Mac: refused (501 macOnly) at create and at retry, never queued', async () => {
    const s = await j(await call('/api/items', { body: { kind: 'score', title: 'Words', musicxmlText: XML('Words') } }));
    const sh = await sheet(503, 'Words sheet');
    const r = await call('/api/jobs', { body: { kind: 'lyrics', title: 'Words', fromItemId: s.id, sheetId: sh.id } });
    expect(r.status).toBe(501);
    const b = await j(r);
    expect(b).toMatchObject({ macOnly: true, detail: expect.stringContaining('need the Mac') });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM job WHERE kind='lyrics'").first()).n).toBe(0);
    // an old lyrics job imported from the Mac (failed) can't be retried into the cloud queue either
    await env.DB.prepare("INSERT INTO job(id, kind, title, outputs, status, started_at, params) VALUES ('job-old-lyr', 'lyrics', 'Old', '[]', 'failed', 1, '{}')").run();
    await env.DB.prepare(`INSERT INTO failure(id, at, source, name, refs, job_id, error, retry) VALUES ('fail-old-lyr', 1, 'lyrics', 'Old', '{}', 'job-old-lyr', 'x', '{"kind":"job","jobId":"job-old-lyr"}')`).run();
    const rr = await call('/api/failures/fail-old-lyr/retry', { body: {} });
    expect(rr.status).toBe(501);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM job WHERE kind='lyrics'").first()).n).toBe(1);
  });
});

describe('Mac helper API: backup scope', () => {
  it('tables, paged rows, R2 list and object', async () => {
    const t = await j(await mac('/api/mac/backup/tables', { token: BACKUP_TOKEN }));
    const names = t.tables.map((x) => x.name);
    for (const name of ['item', 'score', 'users', 'devices', 'visits', 'job', 'info_mark', 'photo_check', 'photo_handled']) expect(names).toContain(name);
    // d1_migrations too: a D1 restored from the backup must know which migrations it has (wrangler d1 migrations apply)
    expect(names).toContain('d1_migrations');
    const mig = await j(await mac('/api/mac/backup/table/d1_migrations', { token: BACKUP_TOKEN }));
    expect(mig.rows.map((r) => r.name)).toEqual(expect.arrayContaining(['0001_init.sql', '0003_device_session.sql']));
    expect(t.tables.find((x) => x.name === 'item')).toMatchObject({ sql: expect.stringContaining('CREATE TABLE'), rows: expect.any(Number) });
    expect(t.indexes.length).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) await call('/api/items', { body: { kind: 'chords', title: `Backup ${i}`, text: 'x' } });
    const p1 = await j(await mac('/api/mac/backup/table/item?after=0&limit=2', { token: BACKUP_TOKEN }));
    expect(p1.rows.length).toBe(2);
    expect(p1.next).toBe(p1.rows[1]._rowid);
    const p2 = await j(await mac(`/api/mac/backup/table/item?after=${p1.next}&limit=2`, { token: BACKUP_TOKEN }));
    expect(p2.rows[0]._rowid).toBeGreaterThan(p1.next);
    expect((await mac('/api/mac/backup/table/sqlite_master', { token: BACKUP_TOKEN })).status).toBe(404);
    expect((await mac('/api/mac/backup/table/item%22%3B%20DROP', { token: BACKUP_TOKEN })).status).toBe(404);
    const l = await j(await mac('/api/mac/backup/r2', { token: BACKUP_TOKEN }));
    expect(Array.isArray(l.objects)).toBe(true);
    await env.FILES.put('backup-probe.txt', 'hello');
    const o = await mac('/api/mac/backup/r2/backup-probe.txt', { token: BACKUP_TOKEN });
    expect(await o.text()).toBe('hello');
  });
});
