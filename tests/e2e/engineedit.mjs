// Edit notes with the browser engine (store engine mode 'browser', the cloud): headless Chrome against a small stand-in
// for the cloud store (tests/engine/stub.mjs: web/ + MusicXML with ETag / If-Match, nothing else). A made-up piano
// score → open Edit notes (the engine loads: Pyodide in a Web Worker) → move a note to the left hand (button), a pitch
// up, undo / redo → Save into this score: the stored MusicXML is exactly the editor's, PUT with the ETag it opened
// (If-Match) → no editnotes request ever reached the store → again with a change on "another device" meanwhile (412):
// merged (both changes kept) → a clashing change: merged where it can, the full edit kept as "(my edits)".
// Prints the engine's cold load and per-op times in Chrome. Needs no Meowsic server.   Run: node engineedit.mjs
import './live-guard.mjs'; // refuses the live app / library
import puppeteer from 'puppeteer-core';
import { startStub } from '../engine/stub.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const check = (n, c, x = '') => { c ? pass++ : fail++; console.log(c ? '  ok  ' : '  FAIL', n, c ? '' : x); };

// a made-up piano score (4 bars), our own
const N = { 48: 'C3', 50: 'D3', 52: 'E3', 53: 'F3', 55: 'G3', 59: 'B3', 60: 'C4', 62: 'D4', 64: 'E4', 65: 'F4', 67: 'G4', 69: 'A4' };
const note = (ms, q, staff) => ms.map((m, k) => `<note>${k ? '<chord/>' : ''}<pitch><step>${N[m][0]}</step><octave>${N[m][1]}</octave></pitch><duration>${q * 2}</duration><voice>${staff === 2 ? 5 : 1}</voice><type>${{ 1: 'quarter', 2: 'half', 4: 'whole' }[q]}</type><staff>${staff}</staff></note>`).join('');
const RH = [[[[64], 1], [[64], 1], [[65], 1], [[67], 1]], [[[67], 1], [[65], 1], [[64], 1], [[62], 1]], [[[60], 1], [[60], 1], [[62], 1], [[64], 1]], [[[64, 60], 4]]];
const LH = [[[[48], 2], [[55], 2]], [[[59], 2], [[55], 2]], [[[53], 2], [[55], 2]], [[[48, 55], 4]]];
const XML = '<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="4.0"><work><work-title>Engine test</work-title></work><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list><part id="P1">'
  + RH.map((bar, k) => `<measure number="${k + 1}">${k ? '' : '<attributes><divisions>2</divisions><key><fifths>0</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves><clef number="1"><sign>G</sign><line>2</line></clef><clef number="2"><sign>F</sign><line>4</line></clef></attributes>'}`
    + bar.map(([ms, q]) => note(ms, q, 1)).join('') + '<backup><duration>8</duration></backup>' + LH[k].map(([ms, q]) => note(ms, q, 2)).join('') + '</measure>').join('') + '</part></score-partwise>';
const ITEM = { id: 'm-engine1', kind: 'score', title: 'Engine test', artist: 'Meowsic tests', musicxml: 'm-engine1.musicxml', version: 'original', tags: [], createdAt: 1, updatedAt: 1, staves: 2 };

const stub = await startStub({ items: [{ item: ITEM, xml: XML }] });
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new' });
const errs = [];
try {
  const page = await b.newPage(); await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !/404|409|412|410|favicon/.test(m.text()) && errs.push(m.text()));
  const EN = (f, ...a) => page.evaluate(f, ...a);
  const idle = async () => { for (let i = 0; i < 200; i++) { await sleep(100); if (!(await EN(() => window.__editNotes?.busy))) break; } await sleep(400); };
  const timed = async (f) => { const t = Date.now(); await f(); await idle(); return Date.now() - t - 400; };
  const editNotesCalls = () => stub.log.filter((r) => /\/editnotes(\/preview|\/clip)?$/.test(r.path) && r.method === 'POST').length;
  const open = async () => {
    await page.goto(`${stub.url}#/item/${ITEM.id}`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('#osmd svg', { timeout: 20000 }); await sleep(500);
    const t = Date.now();
    await page.click('#sc-edit');
    await page.waitForFunction(() => window.__editNotes && !window.__editNotes.busy, { timeout: 60000 });
    return Date.now() - t;
  };
  const save = async (mode = 'this') => {
    await page.click('.notes-panel [data-a="save"]'); await sleep(300);
    await page.evaluate((m) => document.querySelector(`.np-save [data-mode="${m}"]`).click(), mode);
    await page.waitForFunction(() => !document.querySelector('.notes-panel'), { timeout: 30000 }); await sleep(800);
  };

  console.log('\nengine mode');
  const cold = await open();
  check('the cloud store puts Edit notes in browser engine mode', (await EN(async () => (await import(location.origin + '/js/store.js')).store.engineMode)) === 'browser');
  const boot = await EN(async () => (await import(location.origin + '/js/engine/engine.js')).engine.boot());
  console.log(`  engine cold load (Chrome, first open of Edit notes): ${cold} ms to an editable score; Pyodide ${boot.timings.pyodide} ms, modules ${boot.timings.modules} ms, worker total ${boot.timings.total} ms`);
  check('the editor opened on the score', (await EN(() => window.__editNotes.notes.filter((n) => !n.rest).length)) === 22, await EN(() => window.__editNotes.notes.length));

  console.log('\nedits run in the browser');
  const ref = await EN(() => window.__editNotes.notes.find((n) => !n.rest && n.bar === 0 && n.staff === 1 && n.on === 1).ref);
  await EN((r) => window.__editNotes.select([r]), ref); await sleep(200);
  const tMove = await timed(() => page.click('.notes-panel [data-a="down"]'));
  let ns = await EN(() => window.__editNotes.notes);
  check('↓ To left hand: the note is in the left hand', ns.some((n) => !n.rest && n.bar === 0 && n.staff === 2 && n.midi === 64 && n.on === 1));
  const r2 = ns.find((n) => !n.rest && n.bar === 1 && n.staff === 1 && n.on === 0).ref;
  const tPitch = await timed(() => EN((r) => window.__editNotes.run({ op: 'pitch', refs: [r], by: 2 }), r2));
  ns = await EN(() => window.__editNotes.notes);
  check('a pitch up (G4 → A4)', ns.some((n) => !n.rest && n.bar === 1 && n.staff === 1 && n.on === 0 && n.midi === 69));
  const tUndo = await timed(() => page.click('.notes-panel [data-a="undo"]'));
  check('undo: back to G4', (await EN(() => window.__editNotes.notes)).some((n) => !n.rest && n.bar === 1 && n.on === 0 && n.staff === 1 && n.midi === 67) && (await EN(() => window.__editNotes.step)) === 1);
  await page.click('.notes-panel [data-a="redo"]'); await idle();
  check('redo: A4 again', (await EN(() => window.__editNotes.step)) === 2);
  const perOp = await EN(async (xml) => { // the engine alone (worker round trip), 64 bars
    const { engine } = await import(location.origin + '/js/engine/engine.js');
    const big = xml.replace(/(<measure number="1">[\s\S]*<\/measure>)/, (m) => m.repeat(16));
    const t0 = performance.now(); await engine.editnotes(big, []); const t1 = performance.now();
    await engine.editnotes(big, [{ op: 'pitch', refs: [3], by: 1 }]); const t2 = performance.now();
    return { open64: Math.round(t1 - t0), pitch64: Math.round(t2 - t1) };
  }, XML);
  console.log(`  per op in the editor (round trip + redraw): move ${tMove} ms, pitch ${tPitch} ms, undo ${tUndo} ms; engine only, 64 bars: open ${perOp.open64} ms, pitch ${perOp.pitch64} ms`);
  const want = await EN(() => window.__editNotes.xml);
  check('no editnotes request reached the store (every op ran here)', editNotesCalls() === 0, editNotesCalls());

  console.log('\nsave');
  await save();
  const s = stub.scores.get(ITEM.id);
  check('the stored MusicXML is exactly the edited score', s.xml === want, `${s.xml.length} vs ${want.length}`);
  const put = stub.log.filter((r) => r.method === 'PUT');
  check('one PUT with If-Match = the ETag the editor opened', put.length === 1 && put[0].ifMatch === '"1"', JSON.stringify(put));
  check('what changed is sent for Activities', /left hand/.test(s.what || '') && /higher/.test(s.what || ''), s.what);

  console.log('\nchanged meanwhile on another device (412) → merged');
  await open();
  const nb = await EN(() => window.__editNotes.notes.find((n) => !n.rest && n.bar === 2 && n.staff === 1 && n.on === 0).ref);
  await EN((r) => window.__editNotes.run({ op: 'pitch', refs: [r], by: -1 }), nb); await idle();
  s.xml = s.xml.replace(/<step>C<\/step>(\s*)<octave>3<\/octave>/, '<step>D</step>$1<octave>3</octave>'); s.etag++; // the other device: bar 1's low C → D (left hand)
  const other = s.xml;
  await save();
  const merged = stub.scores.get(ITEM.id).xml;
  const putsNow = stub.log.filter((r) => r.method === 'PUT').slice(1);
  check('the first PUT got 412, the merge went with the new ETag', putsNow.length === 2 && putsNow[0].ifMatch === '"2"' && putsNow[1].ifMatch === '"3"', JSON.stringify(putsNow));
  check('both changes are in the score', merged !== other && /<step>D<\/step>\s*<octave>3<\/octave>/.test(merged) && /<step>B<\/step>\s*<octave>3<\/octave>/.test(merged.split('<measure')[3]));
  check('the merge note shows', /merged with a newer change/.test(await EN(() => document.querySelector('.save-note')?.textContent || '')), await EN(() => document.querySelector('.save-note')?.textContent));

  console.log('\na clashing change → "(my edits)" kept in full');
  await open();
  const nc = await EN(() => window.__editNotes.notes.find((n) => !n.rest && n.bar === 3 && n.staff === 1).ref);
  await EN((r) => window.__editNotes.run({ op: 'pitch', refs: [r], by: 1 }), nc); await idle();
  const mine = await EN(() => window.__editNotes.xml);
  const s2 = stub.scores.get(ITEM.id);
  s2.xml = s2.xml.replace(/(<measure number="4">[\s\S]*?)<step>E<\/step>/, '$1<step>F</step>'); s2.etag++; // the same bar changed elsewhere
  const before = stub.scores.size;
  await save();
  const copy = [...stub.scores.values()].find((x) => / \(my edits\)$/.test(x.item.title || ''));
  check('a new version "(my edits)" with the full edit', stub.scores.size === before + 1 && copy && copy.xml === mine);
  check('the score itself keeps the other change', /<step>F<\/step>/.test(stub.scores.get(ITEM.id).xml.split('<measure')[4]));
  check('no editnotes request reached the store', editNotesCalls() === 0, editNotesCalls());
  const cached = await EN(async () => { const c = await caches.open('meowsic-pyodide-0.27.7'); return (await c.keys()).map((r) => r.url.split('/').pop()); });
  check('the service worker keeps Pyodide (next start offline / no download)', ['pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide.asm.js'].every((f) => cached.includes(f)), JSON.stringify(cached));
  check('no page errors', errs.length === 0, errs.join(' | '));
  await page.close();
} finally {
  await b.close();
  await stub.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
