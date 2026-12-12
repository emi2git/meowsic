// Score features answered in this browser (store engine mode 'browser', the cloud) instead of by the Mac, with the
// Mac endpoint's answers, so the views don't know the difference. Paths as the views send them (no '/api'):
//   POST /items/{id}/simplepiano/preview  {settings}           -> simplepiano_preview + sha    (simplepiano_api.preview)
//   POST /items/{id}/simplepiano          {settings, mode, sha} -> Save into this score / as a new version (…api.save)
//   POST /items/{id}/check                {bar | bars, action, alt?, sha?, act?} -> barcheck_api.post_check
//   GET  /items/{id}/lyrics[?line=]                            -> lyricsedit.melody            (lyrics_api.get_lyrics)
//   POST /items/{id}/lyrics/preview       {body}               -> the MusicXML text            (lyrics_api.preview)
//   POST /items/{id}/lyrics               {body, mode, sha?}   -> lyrics_api.save
//   GET  /items/{id}/score-chords                              -> {chords, from}               (scorechords.py)
//   POST /items/{id}/credit               {dryRun?}            -> {ok, by, files, activity}    (items.refresh_credit)
// The reads (GET …/simplepiano defaults, GET …/check data) stay with the store (the Worker: cloud/src/engineapi.js).
// A save is GET MusicXML + ETag → the engine → PUT + If-Match with X-Meowsic-Act / X-Meowsic-What (the Activities
// row, 24 h Undo); 412 (changed meanwhile) → the same settings made again on the score as it is now (a rebase: these
// features are functions of the current score); 423 (someone is editing it) → said, nothing saved.
import { engine } from './engine.js';
import { getScore, putScore, newVersion, fail } from './editlocal.js';

const enc = encodeURIComponent;
const TRIES = 3;

async function item(id) {
  const r = await fetch(`/api/items/${enc(id)}`, { cache: 'no-store' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail(r.status, typeof j.detail === 'string' ? j.detail : `Not found (${r.status})`);
  return j;
}

// make(text) -> {xml, what} for the score now; saved with If-Match; on 412 made again on the newer score
async function saveInto(id, act, make) {
  for (let i = 0; i < TRIES; i++) {
    const cur = await getScore(id);
    const out = await make(cur.text, i);
    const put = await putScore(id, out.xml, cur.etag, null, out.what, act);
    if (!put.stale) return { put, out, before: cur.text };
  }
  throw fail(409, 'This score keeps changing on another device — try again in a moment');
}

// ---------- Simple piano ----------
const SP_KEYS = ['level', 'main', 'staccato', 'grace', 'marks'];
const spSettings = (b) => ({ main: false, ...Object.fromEntries(SP_KEYS.filter((k) => k in (b || {})).map((k) => [k, b[k]])) }); // main note: a Mac job
const spWhat = (a, b, s) => `${a.rests} → ${b.rests} rests${s.level ? `, level ${s.level}` : ''}`;

// "Main note only" needs music21 (the Mac): the preview leaves it out and says so; Save as new queues a Mac job
async function spPreview(id, body) {
  const cur = await getScore(id);
  const s = spSettings(body);
  const p = await engine.call('simplepiano_preview', { xml: cur.text, settings: { ...s, main: false } });
  return { ...p, ...(s.main ? { mainOnMac: true, changed: true } : {}), sha: await engine.sha(cur.text) };
}

async function spJob(id, s) {
  const r = await fetch('/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'simplepiano', fromItemId: id, settings: s }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw fail(r.status, typeof j.detail === 'string' ? j.detail : `Not queued (${r.status})`);
  return { ok: true, mode: 'job', job: j };
}

async function spSave(id, body) {
  const s = spSettings(body);
  const first = await getScore(id);
  if (body.sha && body.sha !== (await engine.sha(first.text))) throw fail(409, 'This score was changed since the preview — open Simple piano again');
  if (s.main) {
    if (body.mode !== 'new') throw fail(409, 'Main note only runs on the Mac: use Save as new version (the Mac makes it)');
    return spJob(id, s);
  }
  if (body.mode === 'new') {
    const p = await engine.call('simplepiano_preview', { xml: first.text, settings: s });
    if (!p.changed) throw fail(422, 'Nothing to change with these settings');
    const it = await item(id);
    const made = await newVersion(it, p.xml, { version: 'clear', note: 'Simple piano', made: 'simple-piano' });
    return { ok: true, mode: 'new', item: made, activity: made.activity, before: p.before, after: p.after, found: p.found };
  }
  let stats = null;
  const { put, out } = await saveInto(id, 'simple-piano', async (text) => {
    const p = await engine.call('simplepiano_preview', { xml: text, settings: s });
    if (!p.changed) throw fail(422, 'Nothing to change with these settings');
    stats = p;
    return { xml: p.xml, what: spWhat(p.before, p.after, p.settings || s) };
  });
  return { ok: true, mode: 'this', item: put.item, activity: put.activity, sha: await engine.sha(out.xml), before: stats.before, after: stats.after, found: stats.found };
}

// ---------- Check bars ----------
// the bars still to check, from the MusicXML (views/checkbars.js markedBars; barcheck.open_bars)
const openBars = (xml) => { const m = /<miscellaneous-field[^>]*name="meowsic-check-bars"[^>]*>([^<]*)</.exec(xml || ''); return m ? [...new Set(m[1].split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number))].sort((a, b) => a - b) : []; };

async function checkSave(id, body) {
  const action = body.action;
  if (!['ok', 'use'].includes(action)) throw fail(400, 'action is ok or use');
  const first = await getScore(id);
  if (body.sha && body.sha !== (await engine.sha(first.text))) throw fail(409, 'This score was changed since — open the check again');
  let alt = null;
  if (action === 'use') {
    const r = await fetch(`/api/items/${enc(id)}/check`, { cache: 'no-store' });
    const data = r.ok ? await r.json() : {};
    const entry = (data.bars || []).find((b) => +b.bar === +body.bar);
    alt = (entry?.alternatives || []).find((a) => a.id === body.alt) || null;
    if (!alt) throw fail(400, 'No such other reading for this bar');
  }
  let bars = [];
  const { put, out } = await saveInto(id, 'bar-check', async (text) => {
    const open = openBars(text);
    if (body.bars !== undefined && body.bars !== null) {
      if (action !== 'ok') throw fail(400, 'Several bars at once: action ok only');
      const want = body.bars === 'all' ? open : Array.isArray(body.bars) ? body.bars.map(Number) : null;
      if (!want || want.some((b) => !Number.isInteger(b))) throw fail(400, 'bars is "all" or a list of bar numbers');
      bars = want.filter((b) => open.includes(b));
      if (!bars.length) throw fail(409, 'No bars are waiting for a check');
    } else {
      const b = Number(body.bar);
      if (!Number.isInteger(b)) throw fail(400, 'bar (a number) is required');
      if (!open.includes(b)) throw fail(409, `Bar ${b} is not waiting for a check`);
      bars = [b];
    }
    let xml = text;
    for (const b of bars) xml = (await engine.call('check_bar', { xml, bar: b, action, alt: alt ? alt.musicxml : null })).xml;
    const what = bars.length > 1 ? `${bars.length} bars marked OK` : `bar ${bars[0]}: ${action === 'ok' ? 'marked OK' : `${alt.label || 'the other reading'} put in`}`;
    return { xml, what };
  });
  return { ok: true, activity: put.activity, sha: await engine.sha(out.xml), open: openBars(out.xml), item: put.item };
}

// ---------- lyrics by hand ----------
const syllables = (vs) => Object.values(vs || {}).reduce((n, v) => n + (v?.notes || []).filter((x) => String(x?.text || '').trim()).length, 0);

async function lyricsGet(id, line) {
  const cur = await getScore(id);
  return engine.call('lyrics_melody', { xml: cur.text, line: line ?? null });
}
async function lyricsPreview(id, body) {
  const cur = await getScore(id);
  return (await engine.call('lyrics_apply', { xml: cur.text, body })).xml;
}
async function lyricsSave(id, body) {
  const first = await getScore(id);
  if (body.sha && body.sha !== (await engine.sha(first.text))) throw fail(409, 'This score was changed since the editor opened it — close the editor and open it again');
  const n = syllables(body.verses && typeof body.verses === 'object' && Object.keys(body.verses).length ? body.verses : { v: { notes: body.notes } }), what = `${n} syllable${n === 1 ? '' : 's'}`; // counts only, never the words
  if (body.mode === 'new') {
    const xml = (await engine.call('lyrics_apply', { xml: first.text, body })).xml;
    const it = await item(id);
    const made = await newVersion(it, xml, { note: 'lyrics fitted by hand', made: 'lyrics-fit' });
    return { ok: true, mode: 'new', item: made, activity: made.activity };
  }
  const { put, out } = await saveInto(id, 'lyrics-fit', async (text) => ({ xml: (await engine.call('lyrics_apply', { xml: text, body })).xml, what }));
  return { ok: true, mode: 'this', item: put.item, activity: put.activity, sha: await engine.sha(out.xml) };
}

// ---------- chords from notes ----------
async function scoreChords(id) {
  const cur = await getScore(id);
  return engine.call('score_chords', { xml: cur.text });
}

// ---------- credits (items.refresh_credit; only the current file: the cloud has no PUT for the original) ----------
async function credit(id, body) {
  const it = await item(id);
  const first = await getScore(id);
  const c = await engine.call('credit', { xml: first.text, source: it.source || '', ai: it.ai || 0 });
  const out = { ok: true, by: c.by, files: c.changed ? [it.musicxml] : [], activity: null };
  if (!c.changed || body.dryRun) return out;
  const { put } = await saveInto(id, 'credit', async (text) => ({ xml: (await engine.call('credit', { xml: text, source: it.source || '', ai: it.ai || 0 })).xml, what: `credits: ${c.by}` }));
  return { ...out, activity: put.activity };
}

const ROUTES = [
  ['POST', /^\/items\/([^/?]+)\/simplepiano\/preview$/, (id, b) => spPreview(id, b)],
  ['POST', /^\/items\/([^/?]+)\/simplepiano$/, (id, b) => spSave(id, b)],
  ['POST', /^\/items\/([^/?]+)\/check$/, (id, b) => checkSave(id, b)],
  ['GET', /^\/items\/([^/?]+)\/lyrics(?:\?(.*))?$/, (id, b, q) => lyricsGet(id, new URLSearchParams(q || '').get('line'))],
  ['POST', /^\/items\/([^/?]+)\/lyrics\/preview$/, (id, b) => lyricsPreview(id, b)],
  ['POST', /^\/items\/([^/?]+)\/lyrics$/, (id, b) => lyricsSave(id, b)],
  ['GET', /^\/items\/([^/?]+)\/score-chords$/, (id) => scoreChords(id)],
  ['POST', /^\/items\/([^/?]+)\/credit$/, (id, b) => credit(id, b)],
];

/** The handler for (method, path) when this browser answers it, else null. */
export function localRoute(method, path) {
  for (const [m, re, f] of ROUTES) {
    const mm = m === method && re.exec(path);
    if (mm) return (body) => f(decodeURIComponent(mm[1]), body || {}, mm[2]);
  }
  return null;
}

/** (method, path, body) -> the Mac endpoint's answer, run here; null when this browser does not answer that path. */
export function localApi(method, path, body) {
  const h = localRoute(method, path);
  return h ? h(body) : null;
}
