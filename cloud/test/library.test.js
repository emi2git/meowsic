import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, XML } from './helpers.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const newChords = async (title = 'Song A', extra = {}) => j(await call('/api/items', { body: { kind: 'chords', title, text: '[C]la [G]la', source: 'pasted', ...extra } }));

describe('items, tags, plays, ink, activity', () => {
  it('create, read, list (cached + refreshed after writes)', async () => {
    const c = await newChords('Alpha');
    expect(c).toMatchObject({ kind: 'chords', title: 'Alpha', tags: [], deleted: false, playCount: 0 });
    expect(c.id).toMatch(/^c-[a-z0-9]{7}$/);
    const l1 = await j(await call('/api/items'));
    expect(l1.some((x) => x.id === c.id)).toBe(true);
    const s = await j(await call('/api/items', { body: { kind: 'score', title: 'Beta', musicxmlText: XML(), version: 'lead' } }));
    expect(s).toMatchObject({ kind: 'score', version: 'lead', musicxml: `${s.id}.musicxml`, staves: 1 });
    const l2 = await j(await call('/api/items'));
    expect(l2.some((x) => x.id === s.id)).toBe(true); // the cache was rebuilt
    expect((await j(await call(`/api/items/${s.id}`))).title).toBe('Beta');
    expect((await call('/api/items/nope-1234567')).status).toBe(404);
  });

  it('the app picks the id; bad input → 400', async () => {
    const it_ = await j(await call('/api/items', { body: { id: 'c-mine123', kind: 'chords', title: 'Mine', text: 'x' } }));
    expect(it_.id).toBe('c-mine123');
    expect((await call('/api/items', { body: { kind: 'video', title: 'x' } })).status).toBe(400);
    expect((await call('/api/items', { body: { kind: 'score', title: 'x', musicxmlText: '<html>hi</html>' } })).status).toBe(400);
    expect((await call('/api/items', { body: { kind: 'chords', title: 'Web', source: 'ultimate-guitar', text: '' } })).status).toBe(400);
  });

  it('PATCH logs an undoable edit; view-only changes keep updatedAt; Undo puts it back', async () => {
    const c = await newChords('Gamma');
    const v = await j(await call(`/api/items/${c.id}`, { method: 'PATCH', body: { transpose: 2 } }));
    expect(v.transpose).toBe(2);
    expect(v.updatedAt).toBe(c.updatedAt);
    const p = await j(await call(`/api/items/${c.id}`, { method: 'PATCH', body: { title: 'Gamma 2', tags: ['Kids'], artist: '  The   Band ' } }));
    expect(p).toMatchObject({ title: 'Gamma 2', tags: ['Kids'], artist: 'The Band' });
    const acts = await j(await call('/api/activity?limit=50'));
    const a = acts.find((x) => x.type === 'edit' && x.undoText?.some((t) => t.includes('Gamma 2')));
    expect(a).toBeTruthy();
    expect(a.action).toBe('undo');
    expect(a.undoUntil).toBeGreaterThan(Date.now());
    const u = await j(await call(`/api/activity/${a.id}/undo`, { body: {} }));
    expect(u.ok).toBe(true);
    expect(await j(await call(`/api/items/${c.id}`))).toMatchObject({ title: 'Gamma', tags: [], artist: '' });
    expect((await call(`/api/activity/${a.id}/undo`, { body: {} })).status).toBe(409);
  });

  it('undo refuses when the field changed since (force allowed); Final after 24 h', async () => {
    const c = await newChords('Delta');
    await call(`/api/items/${c.id}`, { method: 'PATCH', body: { title: 'Delta 2' } });
    const a = (await j(await call('/api/activity?limit=50'))).find((x) => x.type === 'edit' && x.undoText?.some((t) => t.includes('Delta 2')));
    await env.DB.prepare('UPDATE item SET title=? WHERE id=?').bind('Delta 3', c.id).run();
    const r = await call(`/api/activity/${a.id}/undo`, { body: {} });
    expect(r.status).toBe(409);
    expect((await j(r)).detail).toMatchObject({ reason: 'conflict', canForce: true });
    expect((await call(`/api/activity/${a.id}/undo`, { body: { force: true } })).status).toBe(200);
    expect((await j(await call(`/api/items/${c.id}`))).title).toBe('Delta');
    const c2 = await newChords('Eps');
    await call(`/api/items/${c2.id}`, { method: 'PATCH', body: { title: 'Eps 2' } });
    const a2 = (await j(await call('/api/activity?limit=50'))).find((x) => x.undoText?.some((t) => t.includes('Eps 2')));
    await env.DB.prepare('UPDATE activity SET at=? WHERE id=?').bind(Date.now() - 25 * 3600_000, a2.id).run();
    const fin = await call(`/api/activity/${a2.id}/undo`, { body: {} });
    expect(fin.status).toBe(409);
    expect((await j(fin)).detail.reason).toBe('final');
  });

  it('Trash, restore, purge (only from the Trash), all with activities', async () => {
    const a = await newChords('Trash me'), b = await newChords('Keep me');
    expect((await j(await call('/api/items/purge', { body: { ids: [a.id] } }))).count).toBe(0); // not in Trash yet
    expect((await j(await call('/api/items/trash', { body: { ids: [a.id] } }))).count).toBe(1);
    expect((await j(await call('/api/items'))).some((x) => x.id === a.id)).toBe(false);
    expect((await j(await call('/api/items?deleted=1'))).some((x) => x.id === a.id)).toBe(true);
    const act = (await j(await call('/api/activity'))).find((x) => x.type === 'bin' && x.title === 'Trash me');
    await call(`/api/activity/${act.id}/undo`, { body: {} });
    expect((await j(await call(`/api/items/${a.id}`))).deleted).toBe(false);
    await call('/api/items/trash', { body: { ids: [a.id, b.id] } });
    await call('/api/items/restore', { body: { ids: [b.id] } });
    expect((await j(await call('/api/items/purge', { body: { ids: [a.id] } }))).count).toBe(1);
    expect((await call(`/api/items/${a.id}`)).status).toBe(404);
    expect((await call(`/api/items/${b.id}`)).status).toBe(200);
  });

  it('tags: add, set on many, rename (merge), delete — counts follow', async () => {
    const a = await newChords('T1'), b = await newChords('T2');
    await call('/api/tags', { body: { name: 'Piano' } });
    await call('/api/tags/set', { body: { ids: [a.id, b.id], add: ['Xmas', 'Piano'], remove: [] } });
    let tags = await j(await call('/api/tags'));
    expect(tags.find((t) => t.name === 'Xmas').count).toBe(2);
    await call('/api/tags/Xmas', { method: 'PATCH', body: { to: 'Christmas' } });
    expect((await j(await call(`/api/items/${a.id}`))).tags.sort()).toEqual(['Christmas', 'Piano']);
    await call('/api/tags/Christmas', { method: 'PATCH', body: { to: 'Piano' } }); // merge
    expect((await j(await call(`/api/items/${b.id}`))).tags).toEqual(['Piano']);
    await call('/api/tags/Piano', { method: 'DELETE' });
    expect((await j(await call(`/api/items/${b.id}`))).tags).toEqual([]);
    tags = await j(await call('/api/tags'));
    expect(tags.some((t) => t.name === 'Piano')).toBe(false);
  });

  it('plays (10 s minimum) and ink', async () => {
    const a = await newChords('Played');
    expect((await j(await call('/api/plays', { body: { itemId: a.id, openedAt: 1000, closedAt: 5000 } }))).logged).toBe(false);
    expect((await j(await call('/api/plays', { body: { itemId: a.id, openedAt: 1000, closedAt: 20000 } }))).logged).toBe(true);
    expect((await j(await call(`/api/items/${a.id}`))).playCount).toBe(1);
    const strokes = [{ tool: 'blue', pts: [[0.1, 0.2], [0.3, 0.4]] }];
    expect((await call(`/api/items/${a.id}/annotations/1`, { method: 'PUT', body: strokes })).status).toBe(200);
    expect(await j(await call(`/api/items/${a.id}/annotations/1`))).toEqual(strokes);
    expect((await j(await call(`/api/items/${a.id}`))).hasStrokes).toBe(true);
    expect((await call(`/api/items/${a.id}/annotations/1`, { method: 'PUT', body: { not: 'a list' } })).status).toBe(400);
  });

  it('backup export has the store shape (boot of the web app)', async () => {
    await newChords('Exported');
    const b = await j(await call('/api/backup'));
    expect(b.version).toBe(6);
    for (const k of ['items', 'tags', 'plays', 'jobs', 'activity', 'annotations', 'printed', 'settings']) expect(b).toHaveProperty(k);
    expect(b.items.some((x) => x.title === 'Exported')).toBe(true);
    await call('/api/settings', { method: 'PUT', body: { theme: 'light' } });
    expect((await j(await call('/api/backup'))).settings.theme).toBe('light');
  });

  it('feedback: add (idempotent id), edit, status lock, soft remove', async () => {
    const f = await j(await call('/api/feedback', { body: { id: 'fb-test1', text: 'The button is small', device: 'iPad' } }));
    expect(f.status).toBe('new');
    expect((await j(await call('/api/feedback', { body: { id: 'fb-test1', text: 'again' } }))).text).toBe('The button is small');
    await call('/api/feedback/fb-test1', { method: 'PATCH', body: { status: 'fixed', fixNote: 'bigger now' } });
    expect((await call('/api/feedback/fb-test1', { method: 'PATCH', body: { text: 'x' } })).status).toBe(409);
    expect((await j(await call('/api/feedback/fb-test1'))).history.length).toBe(1);
    const g = await j(await call('/api/feedback', { body: { text: 'remove me' } }));
    await call(`/api/feedback/${g.id}`, { method: 'DELETE' });
    expect((await j(await call('/api/feedback'))).some((x) => x.id === g.id)).toBe(false);
  });

  it('features that need the Mac / the browser engine answer 501 with a message', async () => {
    const a = await call('/api/photos/album');
    expect(a.status).toBe(501);
    expect(await j(a)).toMatchObject({ macOnly: true, feature: 'Add sheet music from Photos' });
    const e = await call('/api/items/m-abc1234/editnotes/preview', { body: { ops: [] } });
    expect(e.status).toBe(501);
    expect((await j(e)).engine).toBe(true);
    expect((await call('/api/chords/search?q=x')).status).toBe(501);
    expect((await call('/api/nothing-here')).status).toBe(404);
    expect((await call('/api/items', { method: 'DELETE' })).status).toBe(405);
  });

  it('JSON bodies over 1 MB → 413', async () => {
    const r = await call('/api/tags', { body: JSON.stringify({ name: 'x'.repeat(1.2 * 1024 * 1024) }), headers: { 'Content-Type': 'application/json' } });
    expect(r.status).toBe(413);
  });
});
