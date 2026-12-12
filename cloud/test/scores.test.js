import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, XML, png } from './helpers.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const newScore = async (title = 'Song') => j(await call('/api/items', { body: { kind: 'score', title, musicxmlText: XML(title, 'C') } }));
const put = (id, text, o = {}) => call(`/api/items/${id}/musicxml`, { method: 'PUT', body: text, headers: { 'Content-Type': 'application/vnd.recordare.musicxml+xml', ...(o.headers || {}) } });

describe('MusicXML with ETag (no lost updates)', () => {
  it('GET gives an ETag; 304 on If-None-Match', async () => {
    const s = await newScore('Etag');
    const r = await call(`/api/items/${s.id}/musicxml`);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('musicxml');
    const tag = r.headers.get('etag');
    expect(tag).toMatch(/^".+"$/);
    expect(await r.text()).toContain('<step>C</step>');
    expect((await call(`/api/items/${s.id}/musicxml`, { headers: { 'If-None-Match': tag } })).status).toBe(304);
  });

  it('PUT needs If-Match (428); a stale ETag → 412; the right one saves, keeps the original and is undoable', async () => {
    const s = await newScore('Save');
    const tag = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
    expect((await put(s.id, XML('Save', 'D'))).status).toBe(428);
    expect((await put(s.id, XML('Save', 'D'), { headers: { 'If-Match': '"nope"' } })).status).toBe(412);
    const ok = await put(s.id, XML('Save', 'D'), { headers: { 'If-Match': tag } });
    expect(ok.status).toBe(200);
    const body = await j(ok);
    expect(body.musicxmlOriginal).toBe(`${s.id} (original).musicxml`);
    expect(ok.headers.get('etag')).not.toBe(tag);
    // a second writer still holding the old ETag loses nothing of the first: 412
    expect((await put(s.id, XML('Save', 'E'), { headers: { 'If-Match': tag } })).status).toBe(412);
    expect(await (await call(`/api/items/${s.id}/musicxml`)).text()).toContain('<step>D</step>');
    expect(await (await call(`/api/items/${s.id}/musicxml?original=1`)).text()).toContain('<step>C</step>');
    // Undo (24 h) puts the notes back
    const u = await j(await call(`/api/activity/${body.activity}/undo`, { body: {} }));
    expect(u.ok).toBe(true);
    expect(await (await call(`/api/items/${s.id}/musicxml`)).text()).toContain('<step>C</step>');
  });

  it('not MusicXML → 400; over 10 MB → 413', async () => {
    const s = await newScore('Bad');
    const tag = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
    expect((await put(s.id, '<html><script>x</script></html>', { headers: { 'If-Match': tag } })).status).toBe(400);
    const big = XML().replace('</score-partwise>', `<!--${'x'.repeat(10.5 * 1024 * 1024)}--></score-partwise>`);
    expect((await put(s.id, big, { headers: { 'If-Match': tag } })).status).toBe(413);
  });

  it('revert puts back the original notes (undoable)', async () => {
    const s = await newScore('Rev');
    expect((await call(`/api/items/${s.id}/musicxml/revert`, { body: {} })).status).toBe(409);
    const tag = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
    await put(s.id, XML('Rev', 'G'), { headers: { 'If-Match': tag } });
    const r = await j(await call(`/api/items/${s.id}/musicxml/revert`, { body: {} }));
    expect(r.ok).toBe(true);
    expect(await (await call(`/api/items/${s.id}/musicxml`)).text()).toContain('<step>C</step>');
    await call(`/api/activity/${r.activity}/undo`, { body: {} });
    expect(await (await call(`/api/items/${s.id}/musicxml`)).text()).toContain('<step>G</step>');
  });

  it('a new version from MusicXML text joins the song group', async () => {
    const s = await newScore('Group');
    const v = await j(await call('/api/items', { body: { fromItemId: s.id, musicxmlText: XML('Group', 'A'), version: 'easy' } }));
    expect(v).toMatchObject({ kind: 'score', version: 'easy', title: 'Group' });
    expect(v.groupId).toBeTruthy();
    expect((await j(await call(`/api/items/${s.id}`))).groupId).toBe(v.groupId);
  });
});

describe('edit sessions: the 423 lock (editsafe semantics)', () => {
  it('while Edit notes is open, other writers get 423; the editor itself passes; it lets go after 2 min or at end', async () => {
    const s = await newScore('Locked');
    const tag = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
    const st = await j(await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-one' } }));
    expect(st).toMatchObject({ ok: true, session: 'sess-one', others: 0 });
    expect((await j(await call(`/api/items/${s.id}/editsession`))).active).toBe(true);
    const r = await put(s.id, XML('Locked', 'F'), { headers: { 'If-Match': tag } });
    expect(r.status).toBe(423);
    expect((await j(r)).locked).toBe(true);
    expect((await call(`/api/items/${s.id}`, { method: 'PATCH', body: { title: 'x' } })).status).toBe(423);
    expect((await call('/api/items/trash', { body: { ids: [s.id] } })).status).toBe(423);
    expect((await call(`/api/items/${s.id}/musicxml/revert`, { body: {} })).status).toBe(423);
    // reads are fine, and drafts / heartbeats are not writes to the score
    expect((await call(`/api/items/${s.id}/musicxml`)).status).toBe(200);
    // the editor's own write passes
    const own = await put(s.id, XML('Locked', 'F'), { headers: { 'If-Match': tag, 'X-Edit-Session': 'sess-one' } });
    expect(own.status).toBe(200);
    // heartbeat keeps it; 2 minutes without one lets go
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-one', beat: true } });
    await env.DB.prepare('UPDATE edit_session SET beat_at=? WHERE id=?').bind(Date.now() - 121_000, 'sess-one').run();
    expect((await call(`/api/items/${s.id}`, { method: 'PATCH', body: { transpose: 1 } })).status).toBe(200);
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-two' } });
    expect((await call(`/api/items/${s.id}`, { method: 'PATCH', body: { transpose: 2 } })).status).toBe(423);
    // end (sendBeacon sends text/plain)
    await call(`/api/items/${s.id}/editsession/end`, { body: JSON.stringify({ session: 'sess-two' }), headers: { 'Content-Type': 'text/plain' } });
    expect((await call(`/api/items/${s.id}`, { method: 'PATCH', body: { transpose: 3 } })).status).toBe(200);
  });

  it('a lyrics job on a locked score → 423', async () => {
    const s = await newScore('Lyr');
    const fd = new FormData();
    fd.append('files', new File([png(901)], 'p.png', { type: 'image/png' }));
    fd.append('title', 'Words');
    const sheet = (await j(await call('/api/sheets', { body: fd }))).item;
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-lyr' } });
    expect((await call('/api/jobs', { body: { kind: 'lyrics', title: 'Lyr', fromItemId: s.id, sheetId: sheet.id } })).status).toBe(423);
  });

  it('drafts: save (also a heartbeat), list, read, delete', async () => {
    const s = await newScore('Drafty');
    const d = await j(await call(`/api/items/${s.id}/editnotes/draft`, { body: { session: 'sess-d1', sha: 'abc123', ops: [{ op: 'pitch', refs: [0], step: 1 }], xml: XML('Drafty', 'B') } }));
    expect(d.ok).toBe(true);
    expect((await j(await call(`/api/items/${s.id}/editsession`))).active).toBe(true);
    const list = await j(await call(`/api/items/${s.id}/editnotes/draft`));
    expect(list.drafts[0]).toMatchObject({ session: 'sess-d1', sha: 'abc123', n: 1 });
    expect((await j(await call(`/api/items/${s.id}/editnotes/draft/sess-d1`))).ops.length).toBe(1);
    expect(await env.FILES.head(`drafts/${s.id}/sess-d1.musicxml`)).not.toBeNull();
    expect((await j(await call(`/api/items/${s.id}/editnotes/draft`, { method: 'DELETE' }))).deleted).toBe(1);
    expect(await env.FILES.head(`drafts/${s.id}/sess-d1.musicxml`)).toBeNull();
    expect((await call(`/api/items/${s.id}/editnotes/draft`, { body: { session: 'bad session!', ops: [] } })).status).toBe(400);
  });
});
