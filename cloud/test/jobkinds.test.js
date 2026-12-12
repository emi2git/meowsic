// The Mac-only features through the job queue (cloudflare-features): lyrics, simplepiano (main note), midi, chords,
// photos, tags (AI). Params checked in the Worker, inputs fixed, result names / types / sizes fixed per kind, done → items.
import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, mac, png, XML } from './helpers.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const score = async (title = 'Song', extra = {}) => j(await call('/api/items', { body: { kind: 'score', title, musicxmlText: XML(title, 'C'), ...extra } }));
async function sheet(seed, title = 'Words sheet') {
  const fd = new FormData();
  fd.append('files', new File([png(seed)], 'p.png', { type: 'image/png' }));
  fd.append('title', title);
  return (await j(await call('/api/sheets', { body: fd }))).item;
}
async function claimJob(id, kinds) {
  for (let i = 0; i < 30; i++) {
    const r = await mac('/api/mac/jobs/claim', { body: { kinds } });
    if (r.status === 204) return null;
    const c = await j(r);
    if (c.job.id === id) return c;
  }
  return null;
}
const putFile = (jid, name, body) => mac(`/api/mac/jobs/${jid}/files/${encodeURIComponent(name)}`, { method: 'PUT', body });
const MXL = (n) => new TextEncoder().encode(XML('Made', n));
const JPG = (seed) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, seed & 255, 1, 2, 3, 4, 5, 6, 7]);
const sha = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');

describe('lyrics: words from a sheet → a new version of the score', () => {
  it('queued with the score + the sheet pages; done → a new version in the same group, undoable; 423 while edited', async () => {
    const s = await score('Words', { tags: ['Piano'] });
    const sh = await sheet(701);
    const r = await call('/api/jobs', { body: { kind: 'lyrics', fromItemId: s.id, sheetId: sh.id } });
    expect(r.status).toBe(201);
    const job = await j(r);
    expect(job).toMatchObject({ kind: 'lyrics', status: 'queued', gen: true, title: 'Words' });
    const c = await claimJob(job.id, ['lyrics']);
    expect(c.job.inputs.map((i) => i.name)).toEqual(['page-1.png', 'score.musicxml']);
    expect(c.job.params).toMatchObject({ fromItemId: s.id, sheetId: sh.id, sheetTitle: 'Words sheet', scoreTitle: 'Words', sourceVersion: 'original' });
    expect((await putFile(job.id, 'result.json', new TextEncoder().encode('{}'))).status).toBe(400); // not a lyrics result name
    expect((await putFile(job.id, 'original.musicxml', MXL('D'))).status).toBe(200);
    const d = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: { result: { scores: [{ version: 'original', title: 'Words', tags: ['Piano', 'Lyrics added'], source: 'From the score “Words” + lyrics from the sheet', files: { musicxml: 'original.musicxml' } }] } } }));
    const id = d.job.result[0];
    const it = await j(await call(`/api/items/${id}`));
    expect(it).toMatchObject({ kind: 'score', groupId: expect.any(String), tags: ['Piano', 'Lyrics added'] });
    expect((await j(await call(`/api/items/${s.id}`))).groupId).toBe(it.groupId);
    const act = await env.DB.prepare("SELECT id, title FROM activity WHERE type='lyrics-fit' ORDER BY at DESC LIMIT 1").first();
    expect(act.title).toBe('Fitted lyrics: Words');
    expect((await j(await call(`/api/activity/${act.id}/undo`, { body: {} }))).ok).toBe(true);
    expect((await j(await call(`/api/items/${id}`))).deleted).toBe(true);
    // locked: Edit notes open on the score → 423, nothing queued
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-lyrics-1' } });
    expect((await call('/api/jobs', { body: { kind: 'lyrics', fromItemId: s.id, sheetId: sh.id } })).status).toBe(423);
  });
  it('needs a sheet with pages', async () => {
    const s = await score('NoSheet');
    expect((await call('/api/jobs', { body: { kind: 'lyrics', fromItemId: s.id } })).status).toBe(400);
    expect((await call('/api/jobs', { body: { kind: 'lyrics', fromItemId: s.id, sheetId: s.id } })).status).toBe(400);
  });
});

describe('simplepiano: main note only (music21 on the Mac) → a new clear version', () => {
  it('settings checked; done → version with Activities undo', async () => {
    const s = await score('Plain');
    for (const bad of [{ level: 101 }, { level: 'x' }, { main: 'yes' }, { evil: true }, []]) {
      expect((await call('/api/jobs', { body: { kind: 'simplepiano', fromItemId: s.id, settings: bad } })).status).toBe(400);
    }
    const job = await j(await call('/api/jobs', { body: { kind: 'simplepiano', fromItemId: s.id, settings: { level: 40, staccato: true } } }));
    expect(job.status).toBe('queued');
    const c = await claimJob(job.id, ['simplepiano']);
    expect(c.job.params.settings).toEqual({ level: 40, main: true, staccato: true, grace: false, marks: false });
    await putFile(job.id, 'clear.musicxml', MXL('E'));
    const d = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: { result: { scores: [{ version: 'clear', title: 'Plain', tags: ['Simple piano'], files: { musicxml: 'clear.musicxml' } }] } } }));
    const it = await j(await call(`/api/items/${d.job.result[0]}`));
    expect(it).toMatchObject({ version: 'clear', tags: ['Simple piano'] });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM activity WHERE type='simple-piano'").first()).n).toBeGreaterThan(0);
  });
});

describe('midi: the MIDI made again from the score as it is', () => {
  it('done → <id>.mid; a score changed meanwhile → stale, nothing written; only score.mid (MThd)', async () => {
    const s = await score('Midi');
    const job = await j(await call('/api/jobs', { body: { kind: 'midi', fromItemId: s.id, artist: 'dropped' } }));
    const c = await claimJob(job.id, ['midi']);
    expect(Object.keys(c.job.params).sort()).toEqual(['fromItemId', 'musicxml', 'sha256']);
    expect((await putFile(job.id, 'score.mid', new TextEncoder().encode('nope'))).status).toBe(415);
    expect((await putFile(job.id, 'other.mid', new TextEncoder().encode('MThd'))).status).toBe(400);
    expect((await putFile(job.id, 'score.mid', new TextEncoder().encode('MThd\0\0\0\x06'))).status).toBe(200);
    const d = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: {} }));
    expect(d.job.result).toMatchObject({ ids: [s.id], midi: `${s.id}.mid` });
    expect((await j(await call(`/api/items/${s.id}`))).midi).toBe(`${s.id}.mid`);
    // stale: the score changed after the job was queued
    const job2 = await j(await call('/api/jobs', { body: { kind: 'midi', fromItemId: s.id } }));
    const tag = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
    await call(`/api/items/${s.id}/musicxml`, { method: 'PUT', body: XML('Midi', 'G'), headers: { 'Content-Type': 'application/vnd.recordare.musicxml+xml', 'If-Match': tag } });
    await claimJob(job2.id, ['midi']);
    await putFile(job2.id, 'score.mid', new TextEncoder().encode('MThd\0\0\0\x06'));
    expect((await j(await mac(`/api/mac/jobs/${job2.id}/done`, { body: {} }))).job.result).toMatchObject({ stale: true });
  });
});

describe('chords: Find chords online through the Mac', () => {
  it('search / fetch params; only the chord sites; result.json is the answer', async () => {
    for (const bad of [{ op: 'search' }, { op: 'search', q: 'x', lang: 'fr' }, { op: 'fetch', url: 'https://evil.example.com/x' }, { op: 'fetch', url: 'http://hopamchuan.com/song/1' },
      { op: 'fetch', url: 'https://user:pw' + '@hopamchuan.com/x' }, { op: 'fetch', url: 'https://hopamchuan.com:8443/x' }, { op: 'run' }]) {
      expect((await call('/api/jobs', { body: { kind: 'chords', ...bad } })).status).toBe(400);
    }
    const job = await j(await call('/api/jobs', { body: { kind: 'chords', op: 'search', q: 'some song', fromItemId: 'x', url: 'https://youtu.be/x' } }));
    const c = await claimJob(job.id, ['chords']);
    expect(c.job.params).toEqual({ op: 'search', q: 'some song', lang: 'auto' });
    expect(c.job.inputs).toEqual([]);
    expect((await putFile(job.id, 'result.json', new TextEncoder().encode('{"results":[{"title":"A","url":"https://hopamchuan.com/song/1/a"}]}'))).status).toBe(200);
    const d = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: {} }));
    expect(d.job.result.results[0].title).toBe('A');
    const f = await j(await call('/api/jobs', { body: { kind: 'chords', op: 'fetch', url: 'https://tabs.ultimate-guitar.com/tab/x/y-123' } }));
    expect(f.status).toBe('queued');
  });
});

describe('photos: the Photos album on the Mac → sheets', () => {
  it('known.json goes with the job; pages become sheets once; photo ids remembered; undo → Trash', async () => {
    const first = png(905);
    await sheet(905, 'Already here');
    const job = await j(await call('/api/jobs', { body: { kind: 'photos', album: 'SHEET', url: 'x' } }));
    const c = await claimJob(job.id, ['photos']);
    expect(c.job.params).toEqual({ album: 'SHEET' });
    expect(c.job.inputs.map((i) => i.name)).toEqual(['known.json']);
    const known = await j(await mac(`/api/mac/files/${c.job.inputs[0].key.split('/').map(encodeURIComponent).join('/')}`));
    expect(known.sha256).toContain(await sha(first));
    expect((await putFile(job.id, 'page-1.jpg', png(1))).status).toBe(415); // not a JPEG
    expect((await putFile(job.id, 'page-1.png', png(1))).status).toBe(400);
    for (const n of [1, 2, 3]) expect((await putFile(job.id, `page-${n}.jpg`, JPG(n))).status).toBe(200);
    const res = { songs: [{ title: 'Song A', pages: [{ file: 'page-1.jpg', photoId: 'ph-1', sha256: await sha(JPG(1)), takenAt: 1700000000000 }, { file: 'page-2.jpg', photoId: 'ph-2', sha256: await sha(JPG(2)) }] },
      { title: 'Dupe', pages: [{ file: 'page-3.jpg', photoId: 'ph-3', sha256: await sha(first) }] }, { title: 'Ghost', pages: [{ file: '../x.jpg' }] }] };
    await putFile(job.id, 'result.json', new TextEncoder().encode(JSON.stringify(res)));
    const d = await j(await mac(`/api/mac/jobs/${job.id}/done`, { body: {} }));
    expect(d.job.result).toMatchObject({ skipped: 1 });
    expect(d.job.result.ids.length).toBe(1);
    const it = await j(await call(`/api/items/${d.job.result.ids[0]}`));
    expect(it).toMatchObject({ kind: 'sheet', title: 'Song A', pages: 2 });
    expect((await call(`/api/items/${it.id}/pages/2`)).status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM photo_handled WHERE photo_id IN ('ph-1','ph-2') AND state='added'").first()).n).toBe(2);
    const job2 = await j(await call('/api/jobs', { body: { kind: 'photos' } }));
    const c2 = await claimJob(job2.id, ['photos']);
    const known2 = await j(await mac(`/api/mac/files/${c2.job.inputs[0].key.split('/').map(encodeURIComponent).join('/')}`));
    expect(known2.photoIds).toEqual(expect.arrayContaining(['ph-1', 'ph-2']));
    expect(known2.lastCheck).toBeGreaterThan(0);
    const act = await env.DB.prepare("SELECT id FROM activity WHERE type='photo-import' ORDER BY at DESC LIMIT 1").first();
    expect((await j(await call(`/api/activity/${act.id}/undo`, { body: {} }))).ok).toBe(true);
    expect((await j(await call(`/api/items/${it.id}`))).deleted).toBe(true);
  });
});

describe('tags: the offline tag AI on the Mac', () => {
  it('/api/ai/autotag and /collections queue a tags job with rows.json; result.json is the answer the app polls', async () => {
    const s = await score('Tagged song', { tags: ['Piano'] });
    expect((await call('/api/ai/autotag', { body: { ids: [] } })).status).toBe(400);
    expect((await call('/api/ai/autotag', { body: { ids: ['../x'] } })).status).toBe(400);
    expect((await call('/api/ai/collections', { body: { scope: 'evil' } })).status).toBe(400);
    expect((await call('/api/ai/collections', { body: { look: ['work', 'drop'] } })).status).toBe(400);
    const r = await j(await call('/api/ai/autotag', { body: { ids: [s.id] } }));
    expect(r.job).toMatchObject({ kind: 'tags', status: 'queued', title: 'Auto-tag 1 item' });
    const c = await claimJob(r.job.id, ['tags']);
    expect(c.job.params).toEqual({ mode: 'autotag', count: 1 });
    const rows = await j(await mac(`/api/mac/files/${c.job.inputs[0].key.split('/').map(encodeURIComponent).join('/')}`));
    expect(rows.rows[0]).toMatchObject({ id: s.id, kind: 'score', title: 'Tagged song', tags: ['Piano'], printed: false });
    expect(rows.vocab).toContain('Piano');
    await putFile(r.job.id, 'result.json', new TextEncoder().encode(JSON.stringify({ suggestions: [{ id: s.id, add: ['Piano'], remove: [], why: 'x' }] })));
    await mac(`/api/mac/jobs/${r.job.id}/done`, { body: {} });
    expect((await j(await call(`/api/jobs/${r.job.id}`))).result.suggestions[0].id).toBe(s.id);
    const col = await j(await call('/api/ai/collections', { body: { scope: 'score', look: ['work'] } }));
    expect(col.job.kind).toBe('tags');
    expect((await j(await call('/api/ai/status'))).runsOn).toBe('mac');
  });
});
