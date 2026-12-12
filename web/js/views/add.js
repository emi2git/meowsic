// Adding music: sheet photos / PDFs (with grouping review), chord search, score from audio.
import { store } from '../store.js';
import { $, esc, icon, toast, platformOf, tagPicker, sheet as modal, CAT, ago } from '../ui.js';
import { go } from '../app.js';
import { CHORD_CHARTS, SEARCH_EXTRA, TUNES } from '../mock.js';
import { parseChordPro, linesHtml, diagramsHtml } from '../chordchart.js';
import { VERSIONS } from '../musicxml.js';
import { autoTag } from './autotag.js';
import { suggestTags, tagChips } from '../tagchips.js';
import { keySelect } from './chordsview.js';
import { sheetUrl } from '../sheet-art.js';
import { isTouch, isDesktop } from '../device.js';
import { photoImportView } from './photoimport.js';
import { macJob, jobNote } from '../macjob.js';

const titleCase = (s) => s.replace(/\s+/g, ' ').trim().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
const fold = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase();

// ================= sheets =================
// the cloud takes photos only (a PDF needs the Mac's renderer: the Worker answers 501); the Mac takes PDFs too
const ACCEPT = () => (store.cloud ? 'image/*' : 'image/*,application/pdf');
const isPdf = (f) => /pdf$/i.test(f.type || '') || /\.pdf$/i.test(f.name || '');
const okFile = (f) => /^image\//.test(f.type || '') || (!store.cloud && isPdf(f));
let pending = null; // [{title, tags, pages:[{name, url, pdf}] , dup}]

export function addSheetsView(main) {
  if (pending) return reviewSheets(main);
  // with the Mac: straight to the new photos in the Sheet album; Files / Camera (PDFs, iPad camera) stay as small options
  if (store.mode === 'server') return photoImportView(main, { sources: (el, stop) => smallSources(main, el, stop) });
  main.innerHTML = `
    <header class="top"><a class="icon-btn back" href="#/library?kind=sheet" aria-label="Back">‹ Back</a><h1>Add sheet music</h1></header>
    <div class="pad narrow add-src" id="drop">
      <div class="src-row">
        <label class="src-btn primary" id="src-files">${icon('upload')}<b>Files</b><input type="file" id="files" accept="${ACCEPT()}" multiple hidden></label>
        ${isTouch() ? `<label class="src-btn" id="src-camera">${icon('photo')}<b>Camera</b><input type="file" id="camera" accept="image/*" capture="environment" hidden></label>` : ''}
        ${store.mode === 'mock' ? `<button class="src-btn" id="sample">${icon('sheet')}<b>Samples</b></button>` : ''}
      </div>
      <p class="muted small center">${isDesktop() ? 'Or drop files here · ' : ''}<a class="link" href="#/help">Help</a></p>
    </div>`;
  const input = $('#files', main);
  input.onchange = () => input.files.length && analyse(main, [...input.files]);
  const cam = $('#camera', main);
  if (cam) cam.onchange = () => cam.files.length && analyse(main, [...cam.files]);
  const drop = $('#drop', main);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); analyse(main, [...e.dataTransfer.files].filter(okFile)); };
  $('#sample', main)?.addEventListener('click', () => {
    const names = ['Edelweiss 1', 'Moon River 1', 'Moon River 2', 'Castle on a Cloud 1', 'Castle on a Cloud 2', 'Castle on a Cloud 3', 'Arirang 1'];
    analyse(main, names.map((n, i) => ({ name: n + '.jpg', type: 'image/jpeg', lastModified: Date.now() - (names.length - i) * 30000, sample: true })));
  });
}

// the "Or add from" row under the album (server mode): Files, Camera on touch, drop on the Mac
function smallSources(main, el, stop) {
  el.innerHTML = `<span class="muted small">Or add from</span>
    <label class="src-btn" id="src-files">${icon('upload')}<b>Files</b><input type="file" id="files" accept="${ACCEPT()}" multiple hidden></label>
    ${isTouch() ? `<label class="src-btn" id="src-camera">${icon('photo')}<b>Camera</b><input type="file" id="camera" accept="image/*" capture="environment" hidden></label>` : ''}
    <a class="link small" href="#/help">Help</a>`;
  const take = (files) => { if (!files.length) return; stop(); analyse(main, files); };
  for (const inp of el.querySelectorAll('input[type=file]')) inp.onchange = () => take([...inp.files]);
  if (!isDesktop()) return;
  const files = (e) => {
    if (!el.isConnected) { main.ondragover = main.ondragleave = main.ondrop = null; return false; }  // left this view
    return [...(e.dataTransfer?.types || [])].includes('Files');
  };
  main.ondragover = (e) => { if (!files(e) || el.hidden) return; e.preventDefault(); el.classList.add('over'); };
  main.ondragleave = () => el.classList.remove('over');
  main.ondrop = (e) => {
    if (!files(e) || el.hidden) return;
    e.preventDefault(); el.classList.remove('over');
    take([...e.dataTransfer.files].filter(okFile));
  };
}

function analyse(main, files) {
  if (store.cloud && files.some(isPdf)) {
    toast('PDFs need the Mac app for now: add the pages as photos (JPEG / PNG) instead.');
    files = files.filter((f) => !isPdf(f));
  }
  if (!files.length) return;
  main.innerHTML = `<header class="top"><h1>Reading pages…</h1></header><div class="pad narrow center">
    <p id="an-msg">Reading page 1 of ${files.length}</p><progress id="an-prog" max="${files.length}" value="0"></progress></div>`;
  files.sort((a, b) => a.lastModified - b.lastModified);
  let i = 0;
  const t = setInterval(() => {
    i++;
    const p = $('#an-prog', main), m = $('#an-msg', main);
    if (!p) return clearInterval(t);
    p.value = i;
    m.textContent = i < files.length ? `Reading page ${i + 1} of ${files.length}` : 'Grouping pages into sheets…';
    if (i >= files.length) { clearInterval(t); setTimeout(() => { pending = group(files); reviewSheets(main); }, 350); }
  }, Math.max(80, 1400 / files.length));
}

// mock grouping: same name without its page number = same sheet; a PDF is one sheet
function group(files) {
  const groups = [];
  const existing = new Set(store.items().map((x) => fold(x.title)));
  for (const f of files) {
    const pdf = /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name);
    const stem = titleCase(f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s*(p(age)?\s*)?\d+$/i, '')) || 'Untitled';
    const url = f.sample ? sheetUrl(stem, 1 + groups.filter((g) => g.title === stem).reduce((n, g) => n + g.pages.length, 0)) : pdf ? null : URL.createObjectURL(f);
    const page = { name: f.name, url, pdf, file: f.sample ? null : f };
    const last = groups.at(-1);
    if (!pdf && last && !last.pdf && last.stem === stem) last.pages.push(page);
    else groups.push({ stem, title: stem, tags: [], pages: [page], pdf, dup: existing.has(fold(stem)), skip: false });
  }
  for (const g of groups) if (g.pdf) g.pdfPages = 2; // phase 2 counts real PDF pages
  return groups;
}

function reviewSheets(main) {
  const groups = pending;
  const live = () => groups.filter((g) => !g.skip && g.pages.length);
  main.innerHTML = `
    <header class="top"><button class="icon-btn back" id="rv-cancel" aria-label="Cancel">Cancel</button><h1>Check your sheets</h1><span class="grow"></span>
      <button class="primary" id="rv-add"></button></header>
    <p class="pad muted hint">Tap <b>${icon('split')} New sheet here</b> between pages to split, or <b>${icon('merge')} Join</b> to put a sheet's pages onto the one before.</p>
    <div class="review" id="review"></div>`;
  const draw = () => {
    $('#review', main).innerHTML = groups.map((g, gi) => !g.pages.length ? '' : `
      <section class="rv-card ${g.skip ? 'skipped' : ''}" data-g="${gi}">
        <div class="rv-head">
          <input class="rv-title" value="${esc(g.title)}" aria-label="Title" data-f="title">
          ${gi > 0 ? `<button class="icon-btn" data-act="join" title="Join onto the sheet before">${icon('merge')}<span>Join</span></button>` : ''}
          <button class="icon-btn" data-act="skip">${g.skip ? 'Include' : 'Skip'}</button>
        </div>
        ${g.dup ? `<p class="warn">${icon('info')} A sheet called “${esc(g.title)}” is already in your library.</p>` : ''}
        <div class="rv-pages">${g.pages.map((p, pi) => `
          ${pi > 0 ? `<button class="rv-split" data-act="split" data-p="${pi}" title="Start a new sheet at this page">${icon('split')}<span>New sheet here</span></button>` : ''}
          <figure class="rv-page">${p.pdf ? `<div class="pdf">PDF<br><small>${store.mode === 'mock' ? `${g.pdfPages} pages` : 'pages counted when added'}</small></div>` : `<img src="${p.url}" alt="">`}
            <figcaption>${esc(p.name)}</figcaption>
            <button class="rv-x" data-act="drop" data-p="${pi}" aria-label="Remove page">Remove</button></figure>`).join('')}
        </div>
        <div class="rv-tags"><span class="muted">Tags</span> <span class="rv-tagslot"></span></div>
      </section>`).join('');
    main.querySelectorAll('.rv-card').forEach((card) => {
      const g = groups[+card.dataset.g];
      card.querySelector('.rv-tagslot').append(tagPicker([...store.db.tags], g.tags, (v) => (g.tags = v)));
    });
    const n = live().length;
    $('#rv-add', main).textContent = n ? `Add ${n} sheet${n > 1 ? 's' : ''}` : 'Nothing to add';
    $('#rv-add', main).disabled = !n;
  };
  draw();
  $('#review', main).addEventListener('input', (e) => { if (e.target.dataset.f === 'title') groups[+e.target.closest('.rv-card').dataset.g].title = e.target.value; });
  $('#review', main).addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const gi = +b.closest('.rv-card').dataset.g, g = groups[gi];
    const act = b.dataset.act, pi = +b.dataset.p;
    if (act === 'skip') g.skip = !g.skip;
    if (act === 'drop') g.pages.splice(pi, 1);
    if (act === 'split') groups.splice(gi + 1, 0, { ...g, title: g.title + ' (2)', tags: [...g.tags], pages: g.pages.splice(pi), dup: false });
    if (act === 'join') { const prev = groups.slice(0, gi).reverse().find((x) => x.pages.length); if (prev) { prev.pages.push(...g.pages); g.pages = []; } }
    draw();
  });
  $('#rv-cancel', main).onclick = () => { pending = null; go('#/library?kind=sheet'); };
  $('#rv-add', main).onclick = async () => {
    if (store.mode !== 'mock') return uploadSheets(main, live());
    const made = live().map((g) => {
      const it = store.add({ kind: 'sheet', title: g.title.trim() || 'Untitled', artist: '', tags: g.tags, pages: g.pdf ? g.pdfPages : g.pages.length, source: g.pdf ? 'pdf' : 'photos', upload: !g.pdf });
      g.pages.forEach((p, i) => p.url && store.sessionImage(`${it.id}:${i + 1}`, p.url));
      return it;
    });
    pending = null;
    store.logEvent('add-sheet', made.length > 1 ? `${made.length} sheets` : made[0].title, made.map((x) => `${x.title} (${x.pages} p)`).join(', '));
    toast(`Added ${made.length} sheet${made.length > 1 ? 's' : ''}`);
    go('#/library?kind=sheet');
  };
}

// send each sheet's files to the Mac (one request per sheet); the server names the folder and files
async function uploadSheets(main, groups) {
  const btn = $('#rv-add', main);
  btn.disabled = true;
  const made = [], skipped = [], errors = [];
  for (const [i, g] of groups.entries()) {
    btn.textContent = `Adding ${i + 1} of ${groups.length}…`;
    const fd = new FormData();
    const files = g.pages.filter((p) => p.file).map((p) => p.file);
    for (const p of g.pages) if (p.file) fd.append('files', p.file, p.name);
    fd.append('title', g.title.trim() || 'Untitled');
    fd.append('tags', JSON.stringify(g.tags));
    fd.append('last_modified', JSON.stringify(g.pages.filter((p) => p.file).map((p) => p.file.lastModified)));
    try {
      // the cloud: each page's SHA-256 from the browser (R2 checks it; the Worker can't hash pages over 2 MB)
      const headers = store.cloud ? await (await import('../sha256.js')).filesShaHeaders(files) : {};
      const r = await fetch('/api/sheets', { method: 'POST', body: fd, headers });
      const body = await r.json().catch(() => ({}));
      // detail: text, or {message, skipped} (409: every page is already in the library)
      if (!r.ok) throw new Error((typeof body.detail === 'string' ? body.detail : body.detail?.message) || `Upload failed (${r.status})`);
      store.putItem(body.item);
      made.push(body.item);
      skipped.push(...(body.skipped || []));
    } catch (e) { errors.push(`${g.title || 'Untitled'}: ${String(e.message || 'Upload failed').replace(/\.+$/, '')}`); }
  }
  pending = null;
  if (made.length) autoTag(made.map((x) => x.id), { quiet: true });
  if (made.length) store.logEvent('add-sheet', made.length > 1 ? `${made.length} sheets` : made[0].title, made.map((x) => `${x.title} (${x.pages} p)`).join(', '));
  // one message: what was added, and each sheet that was not (and why); never "Added 0 sheets" over an error
  const added = made.length ? `Added ${made.length} sheet${made.length === 1 ? '' : 's'}${skipped.length ? ` · ${skipped.length} page${skipped.length > 1 ? 's' : ''} already in the library were skipped` : ''}` : '';
  toast([added, ...errors.map((x) => `Not added — ${x}.`)].filter(Boolean).join(' · ') || 'Nothing was added');
  go('#/library?kind=sheet');
}

// songbook-style lines (from the server's chord fetch) → ChordPro text
const toChordPro = (lines) => lines.map((l) => (l.t === 'blank' ? '' : l.t === 'section' ? `{c: ${l.text}}` : (l.parts || []).map((p) => (p.chord ? `[${p.chord}]` : '') + (p.text || '')).join(''))).join('\n');

// ================= chords =================
// Search (left) and preview (right); on a narrow screen one at a time, with "‹ Results" back.
// Save opens a sheet: title, artist and the tags picked for you (chips; "+ Tag" adds more).
const chordState = { q: '', src: 'auto', picked: null };
const siteName = (s) => (s === 'hopamchuan' ? 'Hợp Âm Chuẩn' : 'Ultimate Guitar');

export function addChordsView(main) {
  main.innerHTML = `
    <div class="addch" id="addch">
    <header class="top"><a class="icon-btn back" href="#/library?kind=sheet" aria-label="Back" id="ac-back">‹ Back</a><h1>Add chords</h1></header>
    <div class="ac-body">
      <div class="ac-list">
        <form class="ac-form" id="cs-form">
          <label class="search big">${icon('search')}<input type="search" id="cs-q" placeholder="Song name, e.g. Amazing Grace or Cò lả" value="${esc(chordState.q)}" aria-label="Song name" enterkeyhint="search"></label>
          <div class="seg small" id="cs-src">${[['auto', 'Auto'], ['en', 'English'], ['vi', 'Vietnamese']].map(([k, l]) =>
            `<button type="button" data-s="${k}" class="${chordState.src === k ? 'on' : ''}">${l}</button>`).join('')}</div>
        </form>
        <ul class="rows compact" id="cs-results"></ul>
        <p class="ac-more"><button class="src-btn" id="cs-paste">${icon('text')}<b>Paste</b></button> <a class="link small" href="#/help">Help</a></p>
      </div>
      <div class="ac-preview" id="cs-preview"><div class="empty">${CAT}<p>Search for a song, then pick a result to preview it.</p></div></div>
    </div></div>`;
  const root = $('#addch', main);
  let all = store.mode === 'mock' ? [...CHORD_CHARTS, ...SEARCH_EXTRA] : [];
  const inLib = new Set(store.items().filter((x) => x.kind === 'chords').map((x) => fold(x.title)));
  const results = () => {
    const words = fold(chordState.q).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const vi = chordState.src === 'vi' || (chordState.src === 'auto' && /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i.test(chordState.q));
    return all.filter((c) => {
      if (chordState.src === 'en' && c.source !== 'ultimate-guitar') return false;
      if (chordState.src === 'vi' && c.source !== 'hopamchuan') return false;
      const hay = fold(c.title + ' ' + c.artist);
      return words.every((w) => hay.includes(w));
    }).sort((a, b) => (vi ? (b.source === 'hopamchuan') - (a.source === 'hopamchuan') : 0));
  };
  let searching = 0;
  const drawResults = async () => {
    if (store.mode !== 'mock' && chordState.q.trim()) { // search the web through the Mac
      const n = ++searching;
      $('#cs-results', main).innerHTML = '<li class="muted pad">Searching…</li>';
      const lang = chordState.src === 'auto' ? 'auto' : chordState.src;
      let res;
      if (store.cloud) { // the cloud: a 'chords' job the Mac runs (only on Search / Enter, not per key)
        const out = $('#cs-results', main), stop = new AbortController();  // stops polling when this screen is gone
        const say = (t) => { if (!out.isConnected) stop.abort(); else if (n === searching) out.innerHTML = `<li class="muted pad">${esc(t)}</li>`; };
        try { res = await macJob({ kind: 'chords', op: 'search', q: chordState.q.trim(), lang }, (j) => say(jobNote(j)), { signal: stop.signal }); }
        catch (e) { say(e.message); return; }
      } else res = await store.api('GET', `/chords/search?q=${encodeURIComponent(chordState.q)}&lang=${lang}`, undefined, { queue: false });
      if (n !== searching) return;
      all = (res?.results || []).map((c) => ({ ...c, key: c.key || '' }));
      if (!res) { $('#cs-results', main).innerHTML = '<li class="muted pad">Chord search needs the Mac.</li>'; return; }
    }
    const r = store.mode === 'mock' ? results() : all;
    const ul = $('#cs-results', main);
    if (!chordState.q.trim()) { ul.innerHTML = `<li class="muted pad">Try “grace”, “danny”, “cò lả” or “clementine”.</li>`; return; }
    ul.innerHTML = r.length ? r.map((c) => `<li class="row" data-i="${all.indexOf(c)}">
        <span class="thumb t-chords">${esc(c.key)}</span>
        <div class="row-main"><div class="row-title">${esc(c.title)}</div>
        <div class="row-sub"><span>${esc(c.artist)}</span><span class="dot">·</span><span>${siteName(c.source)}</span>${c.key ? `<span class="dot">·</span><span>Key ${esc(c.key)}</span>` : ''}</div></div>
        ${inLib.has(fold(c.title)) ? '<span class="pill">In library</span>' : ''}</li>`).join('')
      : `<li class="muted pad">No results for “${esc(chordState.q)}”.</li>`;
  };
  let t;
  $('#cs-q', main).oninput = (e) => { chordState.q = e.target.value; clearTimeout(t); if (!store.cloud) t = setTimeout(drawResults, store.mode === 'mock' ? 200 : 450); };
  $('#cs-form', main).onsubmit = (e) => { e.preventDefault(); $('#cs-q', main).blur(); drawResults(); };
  $('#cs-src', main).onclick = (e) => { const b = e.target.closest('[data-s]'); if (!b) return; chordState.src = b.dataset.s; main.querySelectorAll('#cs-src button').forEach((x) => x.classList.toggle('on', x === b)); drawResults(); };
  $('#cs-results', main).onclick = (e) => {
    const li = e.target.closest('[data-i]'); if (!li) return;
    main.querySelectorAll('#cs-results .row').forEach((x) => x.classList.toggle('sel', x === li));
    root.classList.add('picked');
    preview(main, all[+li.dataset.i]);
  };
  $('#cs-paste', main).onclick = () => pasteChart();
  drawResults();
}

// the chords of one search result, from the Mac: {text, key, capo, …} or {error}. Never an empty chart.
async function fetchChart(c) {
  if (store.cloud) { // the cloud: a 'chords' job the Mac runs
    try {
      const body = await macJob({ kind: 'chords', op: 'fetch', url: c.url });
      const text = body?.text ?? (body?.lines ? toChordPro(body.lines) : '');
      if (!String(text).trim()) return { error: 'No chords came back for this song.' };
      return { ...body, text };
    } catch (e) { return { error: e.message }; }
  }
  try {
    const r = await fetch(`/api/chords/fetch?url=${encodeURIComponent(c.url)}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return { error: body.detail || `The Mac could not fetch this song (${r.status}).` };
    const text = body.text ?? (body.lines ? toChordPro(body.lines) : '');
    if (!String(text).trim()) return { error: 'No chords came back for this song.' };
    return { ...body, text };
  } catch { return { error: 'Chord search needs the Mac.' }; }
}

const hasChart = (c) => String(c?.text || '').trim().length > 0;

async function preview(main, c) {
  const pane = $('#cs-preview', main), root = $('#addch', main);
  const backRow = `<button type="button" class="ac-back link" id="pv-back">‹ Results</button>`;
  const failed = (msg) => {
    pane.innerHTML = `<div class="ac-pad">${backRow}<div class="ac-error" role="alert"><p><b>${esc(c.title)}</b></p><p>${esc(msg)}</p>
      <button class="primary" id="pv-retry">Try again</button></div></div>`;
    $('#pv-retry', pane).onclick = () => preview(main, c);
    $('#pv-back', pane).onclick = () => root.classList.remove('picked');
  };
  if (!hasChart(c) && store.mode !== 'mock') { // fetch the chords for this result
    pane.innerHTML = `<div class="ac-pad">${backRow}<p class="muted">Fetching chords…</p></div>`;
    $('#pv-back', pane).onclick = () => root.classList.remove('picked');
    const song = await fetchChart(c);
    if (song.error) return failed(song.error);
    c = { ...c, ...song, key: song.key || c.key || '', capo: +song.capo || 0 };
  }
  if (!hasChart(c)) return failed('No chords came back for this song.');
  const chart = { ...c, lines: parseChordPro(c.text), transpose: null, tags: c.tags ? [...c.tags] : [] };
  const draw = () => {
    pane.innerHTML = `<div class="ac-pad">${backRow}
      <div class="pv-head"><h2>${esc(chart.title)}</h2><p class="muted small">${[chart.artist, siteName(chart.source), chart.key ? `original key ${chart.key}` : ''].filter(Boolean).map(esc).join(' · ')}</p></div>
      <div class="pv-bar">${keySelect(chart)}<span class="grow"></span><button class="primary" id="pv-save">Save to library</button></div>
      <div class="chart pv-chart"><div class="diagrams">${diagramsHtml(chart)}</div><div class="lyrics">${linesHtml(chart)}</div></div></div>`;
    $('#cv-key', pane).onchange = (e) => { chart.transpose = +e.target.value; draw(); };
    $('#pv-back', pane).onclick = () => root.classList.remove('picked');
    $('#pv-save', pane).onclick = () => saveSheet(main, chart, () => preview(main, c));
  };
  draw();
  pane.scrollTop = 0;
  $('#main').scrollTop = 0;
}

// the save step: title / artist, the tags picked for you, Save. Refuses a chart with no text (Try again refetches).
function saveSheet(main, chart, retry) {
  const counts = store.tagCounts();
  const vocab = [...store.db.tags].sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0) || a.localeCompare(b));
  let tags = suggestTags({ title: chart.title, artist: chart.artist, album: chart.album, source: chart.source }, store.items(), vocab, counts);
  const s = modal(`<h2>Save to library</h2>
    <form id="sv-form" class="sv-form">
      <label class="field">Title <input id="sv-title" value="${esc(chart.title)}" required autocomplete="off"></label>
      <label class="field">Artist <input id="sv-artist" value="${esc(chart.artist || '')}" autocomplete="off"></label>
      <div class="field"><span>Tags</span><div id="sv-tags"></div></div>
      <div class="ac-error" id="sv-err" hidden role="alert"><p>This song has no chords or words, so it was not saved.</p><button type="button" class="primary" id="sv-retry">Try again</button></div>
      <div class="modal-actions"><button type="button" data-close>Cancel</button><button class="primary" id="sv-save">Save</button></div>
    </form>`, { wide: true });
  if (isTouch()) setTimeout(() => s.el.contains(document.activeElement) && document.activeElement.blur(), 60); // no keyboard popping up over the tags
  s.el.closest('.modal-wrap').classList.add('sv-wrap');
  s.el.classList.add('sv-sheet');
  $('#sv-tags', s.el).append(tagChips(vocab, tags, (v) => (tags = v)));
  // the on-screen keyboard: keep the sheet above it
  const vv = window.visualViewport, wrap = s.el.closest('.modal-wrap');
  const fit = () => { if (vv) wrap.style.setProperty('--kb', `${Math.max(0, innerHeight - vv.height - vv.offsetTop)}px`); };
  vv?.addEventListener('resize', fit); vv?.addEventListener('scroll', fit); fit();
  const done = () => { vv?.removeEventListener('resize', fit); vv?.removeEventListener('scroll', fit); s.close(); };
  $('#sv-retry', s.el).onclick = () => { done(); retry(); };
  $('#sv-form', s.el).onsubmit = (e) => {
    e.preventDefault();
    if (!hasChart(chart)) { $('#sv-err', s.el).hidden = false; $('#sv-save', s.el).disabled = true; return; }
    const title = $('#sv-title', s.el).value.trim() || chart.title, artist = $('#sv-artist', s.el).value.trim();
    for (const t of tags) if (!store.db.tags.includes(t)) store.addTag(t);
    const it = store.add({ kind: 'chords', title, artist, tags, source: chart.source, key: chart.key, capo: chart.capo || 0,
      url: chart.url || `https://${chart.source === 'hopamchuan' ? 'hopamchuan.com' : 'tabs.ultimate-guitar.com'}/mock/${encodeURIComponent(chart.title)}`, originAt: Date.now(), text: chart.text, transpose: chart.transpose });
    store.logEvent('add-chords', it.title, `${siteName(chart.source)}${chart.key ? ` · key ${chart.key}` : ''}`);
    done();
    toast(`Saved “${it.title}”`, { label: 'Open', run: () => go(`#/item/${it.id}`) });
  };
}

function pasteChart() {
  const s = modal(`<h2>Paste a chord chart</h2>
    <form id="pc"><input name="title" placeholder="Title" required><input name="artist" placeholder="Artist (optional)">
    <textarea name="text" rows="10" placeholder="[C]Twinkle, twinkle, [F]little [C]star&#10;Put chords in square brackets before the syllable." required></textarea>
    <div class="modal-actions"><button type="button" data-close>Cancel</button><button class="primary">Save</button></div></form>`, { wide: true });
  $('#pc', s.el).onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const text = f.get('text');
    const first = text.match(/\[([A-G][#b]?m?)/);
    const it = store.add({ kind: 'chords', title: f.get('title'), artist: f.get('artist'), source: 'pasted', key: first ? first[1] : 'C', capo: 0, url: '', text, transpose: null });
    store.logEvent('add-chords', it.title, 'Pasted by hand');
    s.close();
    go(`#/item/${it.id}`);
  };
}

// ================= score =================
export const GEN_STAGES = ['Read the score', 'Arrange', 'Write the score', 'Draw the pages'];
export const OMR_STAGES = ['Read the notes', 'Read chord names and words', 'Check every bar', 'Write the score'];
export const LYRICS_STAGES = ['Read the score', 'Read the words on the sheet', 'Fit the words to the tune', 'Write the new score'];
export const SING_STAGES = ['Read the score', 'Load the voice', 'Sing', 'Piano and mix', 'Check'];
export const stagesOf = (j) => (j.kind === 'omr' ? OMR_STAGES : j.kind === 'lyrics' ? LYRICS_STAGES : j.kind === 'sing' ? SING_STAGES : j.gen ? GEN_STAGES : STAGES);
export const STAGES = ['Download audio', 'Separate voice and instruments', 'Find the notes', 'Read the lyrics', 'Find key, beat and chords', 'Write the score', 'Draw the pages'];

export function addScoreView(main) {
  const f = { src: 'yt', outputs: new Set(['original']) };
  main.innerHTML = `
    <header class="top"><a class="icon-btn back" href="#/library?kind=sheet" aria-label="Back">‹ Back</a><h1>Add score</h1></header>
    <form class="pad narrow form" id="sf">
      <div class="seg" id="sf-src"><button type="button" data-s="yt" class="on">${icon('link')}YouTube</button><button type="button" data-s="file">${icon('upload')}Audio file</button></div>
      <div id="sf-yt"><input id="sf-url" type="url" placeholder="https://www.youtube.com/watch?v=…" aria-label="YouTube link"></div>
      <div id="sf-file" hidden><label class="drop small"><input type="file" id="sf-audio" accept="audio/*,video/*" hidden><span class="btn">${icon('upload')}Choose audio file</span><span class="muted" id="sf-fname">MP3, M4A, WAV or a video</span></label></div>
      <label class="field">Title <input id="sf-title" placeholder="Filled in from the link or file"></label>
      <button class="primary big" id="sf-go">${icon('wave')}Start</button>
      <p class="muted small center"><a class="link" href="#/help">Help</a></p>
    </form>
    <div class="pad narrow" id="sf-jobs" hidden></div>`;
  // a recording always becomes the Original
  $('#sf-src', main).onclick = (e) => { const b = e.target.closest('[data-s]'); if (!b) return; f.src = b.dataset.s; $('#sf-src', main).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); $('#sf-yt', main).hidden = f.src !== 'yt'; $('#sf-file', main).hidden = f.src !== 'file'; };
  $('#sf-url', main).oninput = (e) => { if (/youtu/.test(e.target.value) && !$('#sf-title', main).value) $('#sf-title', main).value = 'Song from YouTube'; };
  $('#sf-audio', main).onchange = (e) => { const file = e.target.files[0]; if (!file) return; f.file = file.name; f.fileObj = file; $('#sf-fname', main).textContent = file.name; if (!$('#sf-title', main).value) $('#sf-title', main).value = titleCase(file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ')); };
  $('#sf', main).onsubmit = (e) => {
    e.preventDefault();
    const url = $('#sf-url', main).value.trim();
    if (f.src === 'yt' && !/^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be|facebook\.com|fb\.watch)\//.test(url)) return toast('Paste a YouTube or Facebook link first.');
    if (f.src === 'file' && !f.file) return toast('Choose an audio file first.');
    const title = $('#sf-title', main).value.trim() || 'Untitled song';
    if (store.mode === 'server' && f.src === 'file') { // the audio file goes to the Mac with the job
      store.uploadJob(f.fileObj, { title, outputs: [...f.outputs], source: 'Audio file · ' + f.file });
    } else store.addJob({ url: f.src === 'yt' ? url : undefined, title, source: f.src === 'yt' ? platformOf(url) : 'Audio file · ' + f.file, outputs: [...f.outputs], output: [...f.outputs].map((v) => VERSIONS[v]).join(' + ') });
    e.target.reset();
    $('#sf-fname', main).textContent = 'MP3, M4A, WAV or a video';
    f.file = null;
    setTimeout(() => $('#sf-jobs', main)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 300);
  };
  return jobsList($('#sf-jobs', main));
}

// only jobs still going: finished and failed ones live in Activities. They sit below the form, one compact card each.
function jobsList(host) {
  const draw = () => {
    const jobs = store.jobs().filter((j) => !j.dismissed && (j.status === 'running' || j.status === 'queued') && j.kind !== 'tags' && j.kind !== 'organize'); // auto-tag jobs and Organize pages scans show in their own windows
    host.hidden = !jobs.length;
    host.innerHTML = !jobs.length ? '' : `<h2 class="sub-h">In progress <a class="link small" href="#/activity">All activities ›</a></h2>` + jobs.map((j) => {
      const st = stagesOf(j), n = Math.min(j.stage || 0, st.length - 1);
      return `<section class="job compact ${j.status}">
        <div class="job-head"><div><b>${esc(j.title)}</b><small>${j.status === 'queued' ? 'Waiting' : `${n + 1}/${st.length} · ${esc(st[n])}`} · ${esc(ago(j.startedAt))}</small></div>
          ${j.status === 'running' ? `<button data-cancel="${j.id}">Cancel</button>` : ''}</div>
        ${j.status === 'running' ? `<progress max="${st.length}" value="${n + (j.progress || 0)}"></progress>` : ''}
      </section>`;
    }).join('');
  };
  host.onclick = (e) => {
    const c = e.target.closest('[data-cancel]');
    if (c) store.updateJob(c.dataset.cancel, { status: 'cancelled', doneAt: Date.now(), msg: 'Cancelled' }, { quiet: false });
  };
  draw();
  const a = store.onJobs(draw), b = store.on(draw);
  return () => { a(); b(); };
}

// mock progress: each stage takes a few seconds
let ticking = false;
export function tickJobs() {
  if (ticking) return;
  ticking = true;
  if (store.mode !== 'mock') { // real jobs run on the Mac; just watch them
    setInterval(() => { if (store.jobs().some((j) => j.status === 'running' || j.status === 'queued')) store.refreshJobs(); }, 2000);
    return;
  }
  const tunes = Object.keys(TUNES);
  setInterval(() => {
    for (const j of store.jobs()) {
      if (j.status !== 'running') continue;
      let { stage, progress } = j;
      progress += 0.12 + Math.random() * 0.1;
      if (progress >= 1) { stage++; progress = 0; }
      if (stage >= stagesOf(j).length) {
        const tune = j.tune || tunes[Math.floor(Math.random() * tunes.length)];
        const made = (j.outputs || ['original']).map((version) => store.add({ kind: 'score', title: j.title, artist: j.artist || '', tags: [VERSIONS[version], ...(j.tags || [])], tune, version,
          source: j.source, sourceUrl: j.sourceUrl || j.url || '', key: j.key || 'C major', bpm: TUNES[tune].bpm, transpose: 0 }));
        store.updateJob(j.id, { status: 'done', stage, progress: 1, doneAt: Date.now(), items: made.map((x) => ({ id: x.id, version: x.version })), msg: `Done — added ${made.map((x) => VERSIONS[x.version]).join(', ')}` }, { quiet: false });
        toast(made.length > 1 ? `${made.length} new versions of ${j.title} are ready` : `${VERSIONS[made[0].version]} of ${j.title} is ready`, { label: 'Open', run: () => go(`#/item/${made[0].id}`) });
      } else store.updateJob(j.id, stage !== j.stage ? { stage, progress, msg: `${stagesOf(j)[j.stage]} — done` } : { stage, progress });
    }
  }, 700);
}
