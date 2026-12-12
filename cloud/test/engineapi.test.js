// The Worker's side of the features that run in the browser engine (cloud/src/engineapi.js, scores.js X-Meowsic-Act).
import { env } from 'cloudflare:test';
import { describe, it, expect } from 'vitest';
import { call, XML } from './helpers.js';

const j = async (r) => { const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const newScore = async (title = 'Song', extra = {}) => j(await call('/api/items', { body: { kind: 'score', title, musicxmlText: XML(title, 'C'), ...extra } }));
const put = (id, text, tag, act) => call(`/api/items/${id}/musicxml`, { method: 'PUT', body: text,
  headers: { 'Content-Type': 'application/vnd.recordare.musicxml+xml', 'If-Match': tag, 'X-Meowsic-What': encodeURIComponent('3 → 1 rests'), ...(act ? { 'X-Meowsic-Act': act } : {}) } });

describe('Simple piano defaults (GET …/simplepiano)', () => {
  it('a plain score: level 0, main note off in the cloud', async () => {
    const s = await newScore('Plain');
    const r = await j(await call(`/api/items/${s.id}/simplepiano`));
    expect(r).toMatchObject({ allowed: true, transcribed: false, cloud: true, defaults: { level: 0, main: false, staccato: false, grace: false, marks: false } });
  });
  it('a transcription (a transcribe job made it): smoothing, staccato and grace on', async () => {
    const s = await newScore('Heard');
    await env.DB.prepare("INSERT INTO job(id, kind, title, outputs, status, log, started_at, params, result) VALUES ('job-heard1','transcribe','Heard','[]','done','[]',0,'{}',?)").bind(JSON.stringify([s.id])).run();
    const r = await j(await call(`/api/items/${s.id}/simplepiano`));
    expect(r.transcribed).toBe(true);
    expect(r.defaults).toMatchObject({ level: 60, main: false, staccato: true, grace: true });
  });
  it('POST preview / save are still the engine\'s (501 engine)', async () => {
    const s = await newScore('Eng');
    const r = await call(`/api/items/${s.id}/simplepiano/preview`, { body: { level: 10 } });
    expect(r.status).toBe(501);
    expect((await j(r)).engine).toBe(true);
  });
});

describe('Check bars data (GET …/check)', () => {
  it('no check kept → {none}', async () => {
    const s = await newScore('NoCheck');
    expect(await j(await call(`/api/items/${s.id}/check`))).toMatchObject({ none: true, bars: [] });
  });
  it('an omr result\'s check.json with its page pictures (names as mac.js keeps them)', async () => {
    const s = await newScore('Checked');
    const data = { bars: [{ bar: 2, reasons: ['disagree'], page: 1, alternatives: [{ id: 'a1', label: 'Reading 2', musicxml: '<measure number="2"/>' }] }], pages: [{ page: 1, file: 'original.check-p1.jpg' }] };
    for (const [name, body, type] of [['original.check.json', JSON.stringify(data), 'application/json'], ['original.check-p1.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0]), 'image/jpeg']]) {
      await env.FILES.put(`items/${s.id}/${name}`, body);
      await env.DB.prepare("INSERT INTO item_file(item_id, name, key, size, type, sha256, updated_at) VALUES (?,?,?,?,?,'',0)").bind(s.id, name, `items/${s.id}/${name}`, 4, type).run();
    }
    const r = await j(await call(`/api/items/${s.id}/check`));
    expect(r.cloud).toBe(true);
    expect(r.bars[0].alternatives[0].id).toBe('a1');
    expect(r.pages[0].url).toBe(`/api/items/${s.id}/file/original.check-p1.jpg`);
    expect((await call(r.pages[0].url)).status).toBe(200);
  });
  it('POST …/check stays the engine\'s (501)', async () => {
    const s = await newScore('CheckPost');
    expect((await call(`/api/items/${s.id}/check`, { body: { bar: 1, action: 'ok' } })).status).toBe(501);
  });
});

describe('Saves from the engine: X-Meowsic-Act names the Activities row (24 h Undo)', () => {
  for (const [act, title] of [['simple-piano', 'Simple piano'], ['bar-check', 'Checked a bar'], ['lyrics-fit', 'Fitted lyrics']]) {
    it(`${act} → "${title}: …", undoable`, async () => {
      const s = await newScore(`Act ${act}`);
      const tag = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
      const r = await j(await put(s.id, XML('x', 'D'), tag, act));
      const row = await env.DB.prepare('SELECT type, title, detail FROM activity WHERE id=?').bind(r.activity).first();
      expect(row).toMatchObject({ type: act, title: `${title}: Act ${act}`, detail: '3 → 1 rests' });
      expect((await j(await call(`/api/activity/${r.activity}/undo`, { body: {} }))).ok).toBe(true);
      expect(await (await call(`/api/items/${s.id}/musicxml`)).text()).toContain('<step>C</step>');
    });
  }
  it('an unknown act is a note edit; a 423 lock still holds', async () => {
    const s = await newScore('Act other');
    const tag = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
    const r = await j(await put(s.id, XML('x', 'D'), tag, 'drop-table'));
    expect((await env.DB.prepare('SELECT type FROM activity WHERE id=?').bind(r.activity).first()).type).toBe('edit-notes');
    await call(`/api/items/${s.id}/editsession`, { body: { session: 'sess-other-1' } });
    const tag2 = (await call(`/api/items/${s.id}/musicxml`)).headers.get('etag');
    expect((await put(s.id, XML('x', 'E'), tag2, 'simple-piano')).status).toBe(423);
  });
  it('a new version made by Simple piano gets its tag and Activities type', async () => {
    const s = await newScore('Src', { tags: ['Piano'] });
    const r = await j(await call('/api/items', { body: { fromItemId: s.id, musicxmlText: XML('x', 'E'), version: 'clear', note: 'Simple piano', made: 'simple-piano' } }));
    expect(r.tags).toEqual(['Piano', 'Simple piano']);
    expect(r.version).toBe('clear');
    expect((await env.DB.prepare('SELECT type FROM activity WHERE id=?').bind(r.activity).first()).type).toBe('simple-piano');
    const bad = await j(await call('/api/items', { body: { fromItemId: s.id, musicxmlText: XML('x', 'E'), made: 'Verified' } }));
    expect(bad.tags).toEqual(['Piano']);
  });
});
