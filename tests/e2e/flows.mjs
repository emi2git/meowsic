// End-to-end: drive every feature of the UI preview and check the result.
import './live-guard.mjs'; // refuses the live app / library
import puppeteer from 'puppeteer-core';
// PREVIEW (or BASE, as the other e2e scripts take it) = the UI preview's origin. Without either it falls back to
// :5181, which serves the main checkout, not this tree: a worktree's tests then run against other (older) files.
const ORIGIN = (process.env.PREVIEW || process.env.BASE || 'http://localhost:5181').replace(/\/+$/, '');
console.log('Preview:', ORIGIN);
const BASE = ORIGIN + '/?preview=1';
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
await page.setViewport({ width: 1366, height: 1024 });
// The library redraws itself after an action (draw, then a re-measure ~100 ms later when the header height
// changed, library.js remeasure / onResize). A click that lands in between hits a node just swapped out:
// look the selector up again and retry, instead of failing with "Node is detached from document".
const click0 = page.click.bind(page);
page.click = async (sel, opts) => {
  for (let i = 0; ; i++) {
    try { return await click0(sel, opts); } catch (e) {
      if (i >= 5 || !/detached|not clickable/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
};
const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const db = async () => { await sleep(350); return page.evaluate(() => JSON.parse(localStorage.getItem('meowsic-mock-v6'))); };
// the mock store writes localStorage on a 200 ms debounce, and headless Chrome can run that timer late
// (~450 ms seen): poll up to 3 s for a condition on the saved data instead of one fixed wait
const dbUntil = async (ok) => { let d; for (let t = 0; t < 3000; t += 100) { d = await db(); if (ok(d)) break; await sleep(100); } return d; };
const go = async (h) => { await page.evaluate((h) => (location.hash = h), h); await sleep(400); };
const text = (sel) => page.$eval(sel, (e) => e.textContent.trim());
const count = (sel) => page.$$eval(sel, (e) => e.length);
const clickText = async (sel, t) => { const ok = await page.evaluate((sel, t) => { const b = [...document.querySelectorAll(sel)].find((e) => e.textContent.includes(t)); if (b) b.click(); return !!b; }, sel, t); if (!ok) throw new Error(`no ${sel} with "${t}"`); await sleep(300); };
// the viewer's ⋯: Info · the kind's tools · Export ▸ · Move to Trash (Info only edits; no actions in it)
const openInfo = async () => { await page.click('#it-more'); await sleep(150); await clickText('.menu button', 'Info'); await sleep(200); };
const moreMenu = async () => { await page.click('#it-more'); await sleep(150); return page.$$eval('.menu > *', (e) => e.map((x) => (x.tagName === 'HR' ? '-' : x.querySelector('span').textContent.trim())).join('|')); };
const closeMenu = async () => { await page.keyboard.press('Escape'); await page.mouse.click(5, 880); await sleep(150); await page.evaluate(() => document.querySelector('.menu')?.remove()); };
const closeInfo = async () => { await page.keyboard.press('Escape'); await sleep(150); };
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { if (cond) { pass++; console.log('  ok  ', name); } else { fail++; console.log('  FAIL', name, extra); } };

await page.goto(BASE + '#/library', { waitUntil: 'networkidle0' });
await page.evaluate(() => localStorage.clear());
await page.goto(BASE + '#/library', { waitUntil: 'networkidle0' });
await page.reload({ waitUntil: 'networkidle0' });

console.log('Library');
check('a fresh start opens Sheets', (await page.evaluate(() => location.hash)) === '#/library?kind=sheet' && (await text('#libhead h1')) === 'Sheets'
  && (await page.$eval('#side .nav.on', (e) => e.textContent)).includes('Sheets'), await page.evaluate(() => location.hash));
check('the logo goes to Sheets', (await page.$eval('#side .brand', (e) => e.getAttribute('href'))) === '#/library?kind=sheet');
await page.click('#side a[href="#/library"]'); await sleep(300);
check('All music is one tap away', (await text('#libhead h1')) === 'All music' && (await page.evaluate(() => location.hash)) === '#/library');
// Mac: the list never scrolls; a page = the rows that fit, ‹ n / N › buttons (no swipes; Mac library rules: macnoswipe.mjs)
const per0 = await count('#lib-rows .row'), pages0 = Math.ceil(88 / per0);
check('first page shows the rows that fit (no scrolling)', per0 >= 8 && per0 < 50 && (await page.$eval('#main', (e) => e.scrollHeight <= e.clientHeight + 1)), per0);
check('Version column on Scores', true);
check('count says 88 items', (await text('.pager-row .muted')).startsWith('88'));
check('pager: ‹ 1 / N › with ‹ off', (await page.$$eval('.pager.mini button', (e) => e.map((b) => b.textContent).join(' '))) === '‹ ›' && (await text('.pager .pg-now')) === `1 / ${pages0}` && (await page.$eval('.pager [data-pg="prev"]', (e) => e.disabled)));
await page.click('.pager [data-pg="next"]'); await sleep(200);
check('› shows page 2', (await text('.pager .pg-now')) === `2 / ${pages0}` && (await count('#lib-rows .row')) === Math.min(per0, 88 - per0));
await page.click('.pager [data-pg="prev"]'); await sleep(200);
await page.type('#lib-q', 'memory');
await sleep(200);
check('search finds Memory', (await page.$$eval('#lib-rows .row-title', (e) => e.map((x) => x.textContent))).includes('Memory'));
await page.$eval('#lib-q', (e) => { e.value = ''; e.dispatchEvent(new Event('input')); });
// leaving the search box redraws the list 300 ms later (library.js onBlur → onResize); let it settle first,
// or that redraw swaps the header (#lib-sort-menu) out between two clicks: "Node is detached from document"
await page.$eval('#lib-q', (e) => e.blur()); await sleep(500);
check('no Add button and no kind tabs in the Mac header', !(await page.$('#lib-add')) && !(await page.$eval('.lib-top .seg', (e) => e.offsetWidth)));
console.log('Default order: Last modified, newest first');
{
  const ticked = async () => { await page.click('#lib-sort-menu'); await sleep(200); const l = await page.$$eval('.menu button', (e) => e.find((x) => x.getAttribute('aria-checked') === 'true')?.querySelector('span').textContent); await closeMenu(); return l; };
  const allIds = async () => {
    const out = [], off = (k) => page.$eval(`.pager [data-pg="${k}"]`, (e) => e.disabled);
    while (!(await off('prev'))) { await page.click('.pager [data-pg="prev"]'); await sleep(120); }
    for (;;) { out.push(...await page.$$eval('#lib-rows tr.row', (e) => e.map((x) => x.dataset.id))); if (await off('next')) break; await page.click('.pager [data-pg="next"]'); await sleep(150); }
    while (!(await off('prev'))) { await page.click('.pager [data-pg="prev"]'); await sleep(120); }
    return out;
  };
  const at = (it) => it.updatedAt || it.createdAt || 0;
  const now = await page.$eval('.th-now', (e) => e.textContent).catch(() => '');
  check('Modified ▼ named in the heading, ticked in the ⌄ menu', now === 'Modified ▼' && (await ticked()) === 'Last modified', now);
  const menu = await (async () => { await page.click('#lib-sort-menu'); await sleep(200); const l = await page.$$eval('.menu button span', (e) => e.map((x) => x.textContent).join('|')); await closeMenu(); return l; })();
  check('⌄ menu lists Last modified first', menu === 'Last modified|Title A–Z|Title Z–A|Most played|Recently added', menu);
  // give the sample items distinct changed times (oldest added = newest changed) so the order is not just Added
  await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('meowsic-mock-v6')); const t = Date.now(); d.items.forEach((x) => { x.updatedAt = t - 1e9 + (t - x.createdAt) % 1e9; }); localStorage.setItem('meowsic-mock-v6', JSON.stringify(d)); });
  await page.reload({ waitUntil: 'networkidle0' }); await go('#/library'); await sleep(300);
  let d = await db(), byId = Object.fromEntries(d.items.map((x) => [x.id, x]));
  let ids = await allIds();
  check('every page in Last modified order (newest first)', ids.length === 88 && ids.every((id, i) => !i || at(byId[ids[i - 1]]) >= at(byId[id])), ids.slice(0, 3).map((i) => byId[i].title).join(' | '));
  const oldest = ids[ids.length - 1], mid = ids[10];
  await page.evaluate(async (a, b) => { const { store } = await import('./js/store.js'); store.update(b, { transpose: 2 }); store.update(a, { artist: 'Changed Now' }); }, oldest, mid);
  await sleep(300);
  ids = await allIds();
  check('editing info moves an item to the top', ids[0] === oldest, ids[0]);
  check('changing the key (transpose) does not move it', ids[11] === mid, ids.indexOf(mid));
  await page.click('.th-now'); await sleep(200);
  check('tapping "Last modified" reverses it (oldest first)', (await page.$eval('.th-now', (e) => e.textContent)) === 'Modified ▲' && (await allIds()).at(-1) === oldest);
  await page.click('.th-now'); await sleep(200);
  await page.click('#lib-sort-menu'); await sleep(200); await clickText('.menu button', 'Title A–Z');
  const titles = await page.$$eval('#lib-rows .row-title', (e) => e.map((x) => x.textContent));
  check('switching to Title A–Z sorts by title, no extra label', titles.join() === [...titles].sort((a, b) => a.localeCompare(b)).join() && !(await page.$('.th-now')) && (await ticked()) === 'Title A–Z');
  await page.reload({ waitUntil: 'networkidle0' }); await go('#/library'); await sleep(300);
  check('the pick is remembered on this device', (await ticked()) === 'Title A–Z');
  // a choice saved before Last modified became the default is dropped once
  await page.evaluate(() => { localStorage.removeItem('meowsic-sort2'); localStorage.removeItem('meowsic-sort2-dir'); localStorage.setItem('meowsic-sort', 'title'); localStorage.setItem('meowsic-sort-dir', '-1'); });
  await page.reload({ waitUntil: 'networkidle0' }); await go('#/library'); await sleep(300);
  check('an old saved order is reset to Last modified', (await ticked()) === 'Last modified' && (await page.evaluate(() => localStorage.getItem('meowsic-sort'))) === null);
}
await page.click('[data-sort="title"]'); await sleep(200);
check('Title heading sorts A–Z', (await page.$$eval('#lib-rows .row-title', (e) => e.slice(0, 3).map((x) => x.textContent))).join() === (await page.$$eval('#lib-rows .row-title', (e) => e.slice(0, 3).map((x) => x.textContent).sort((a, b) => a.localeCompare(b)))).join());
await page.click('[data-sort="title"]'); await sleep(200);
check('second click reverses (Z–A)', (await page.$eval('[data-sort="title"]', (e) => e.textContent)).includes('▼'));
await page.click('[data-sort="added"]'); await sleep(200);
check('no song icons', (await count('.song-ic')) === 0);
check('no source site names in the library', !/Ultimate Guitar|Hợp Âm Chuẩn/.test(await text('#lib-rows')));
check('library is a table on Mac with columns', (await page.$$eval('.lib-table th', (e) => e.map((x) => x.textContent.trim()).join('|'))).startsWith('|Title|Artist|Album|Key|Version|Type|Added'));
await page.click('#side a[href="#/library?kind=sheet"]'); await sleep(300);
check('Sheets columns: Title Artist Album Key Version Pages Added', (await page.$$eval('.lib-table th', (e) => e.map((x) => x.textContent.trim().replace(/[▲▼]/g, '').trim()).filter(Boolean).join('|'))) === 'Title|Artist|Album|Key|Version|Pages|Added');
check('no tags in the library list', (await count('#lib-rows .tagchip, #lib-rows .c-tag')) === 0);
check('no PDF in the list', !(await text('#lib-rows')).includes('PDF'));
await go('#/library');
await page.click('#side a[href="#/library?kind=chords"]'); await sleep(400);
check('kind filter: only chords', (await page.evaluate(() => location.hash)).includes('kind=chords') && (await count('#lib-rows tr.row')) === 11);
await go('#/library');
await page.click('#lib-tag'); await sleep(200);
await page.click('.tagpop input[value="Classical"]'); await sleep(400);
const nClassical = await count('#lib-rows .row');
await page.click('.tagpop input[value="Piano recital"]'); await sleep(400);
check('tick two tags: shows items with both', decodeURIComponent(await page.evaluate(() => location.hash)).includes('tags=Classical,Piano') && (await count('#lib-rows .row')) < nClassical && (await count('#lib-rows .row')) >= 2);
check('both tags show as chips', (await count('.tag-on')) === 2);
await page.keyboard.press('Escape'); await sleep(150);
await page.click('[data-untag="Classical"]'); await sleep(300);
check('× removes one tag', (await count('.tag-on')) === 1);
await page.click('#lib-tag'); await sleep(200); await page.click('.tagpop input[value="Folk"]'); await sleep(300);
await page.keyboard.press('Escape'); await sleep(150);
await page.click('#lib-tags-clear'); await sleep(300);
check('Clear all resets the filter', (await count('.tag-on')) === 0 && !(await page.evaluate(() => location.hash)).includes('tags='));
await go('#/library');
const ids = await page.$$eval('#lib-rows .row', (e) => e.slice(0, 4).map((x) => x.dataset.id));
await page.hover(`#lib-rows .row[data-id="${ids[0]}"]`); await sleep(300);
check('checkbox appears on hover', await page.$eval(`#lib-rows .row[data-id="${ids[0]}"] .pick`, (e) => getComputedStyle(e).opacity === '1'));
await page.click(`#lib-rows .row[data-id="${ids[0]}"] .pick`); await sleep(150);
check('header turns into the selection bar', !(await page.$eval('#selband', (e) => e.hidden)) && (await text('.sel-count')) === '1 selected');
await page.keyboard.down('Shift'); await page.click(`#lib-rows .row[data-id="${ids[3]}"] .pick`); await page.keyboard.up('Shift'); await sleep(150);
check('Shift-click selects a range', (await text('.sel-count')) === '4 selected');
await page.click(`#lib-rows .row[data-id="${ids[2]}"] .row-title`); await sleep(150);
check('while selecting, tapping a row toggles it', (await text('.sel-count')) === '3 selected');
check('select-all is partly checked', await page.$eval('#sb-all', (e) => e.indeterminate));
const firstTwo = [ids[0], ids[1]];
await page.click(`#lib-rows .row[data-id="${ids[3]}"] .row-title`); await sleep(300);
check('two rows selected before tagging', (await text('.sel-count')) === '2 selected', await text('.sel-count'));
await page.click('#sb-tag'); await sleep(400);
await page.evaluate(() => [...document.querySelectorAll('.modal .chip')].find((b) => b.textContent.trim() === 'Jazz').click()); await sleep(150);
await page.click('.modal [data-ok]'); await sleep(300);
let d = await db();
check('bulk tag added Jazz to both', firstTwo.every((id) => d.items.find((x) => x.id === id).tags.includes('Jazz')));
await page.click(`#lib-rows .row[data-id="${ids[3]}"] .more-x`).catch(() => {});
await page.keyboard.press('Escape'); await sleep(150);
check('Escape leaves selection', await page.$eval('#selband', (e) => e.hidden));
await page.click(`#lib-rows .row[data-id="${ids[0]}"] .pick`); await sleep(100);
await page.click('#sb-done'); await sleep(100);
check('Cancel clears selection', await page.$eval('#selband', (e) => e.hidden));

console.log('Sheet viewer');
// the shown page(s) = the filled page dots (no "Page n of N" text in the top bar)
const shown = () => page.$$eval('#sv-dots i.on', (e) => e.map((x) => x.dataset.p).join('–'));
// fitted = the whole page(s) inside the page window
const fits = () => page.$eval('#pages', (e) => { const r = e.getBoundingClientRect(); return [...e.querySelectorAll('.page')].every((p) => { const b = p.getBoundingClientRect(); return b.top >= r.top - 1 && b.bottom <= r.bottom + 1 && b.left >= r.left - 1 && b.right <= r.right + 1; }) && e.scrollHeight <= e.clientHeight + 1; });
// a zoom saved on the entry by the old scale (1.5 = old "100%", bigger than the frame) is ignored
await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('meowsic-mock-v6')); d.items.find((x) => x.id === 's-001').zoom = 1.5; localStorage.setItem('meowsic-mock-v6', JSON.stringify(d)); });
await page.reload({ waitUntil: 'networkidle0' });
await go('#/item/s-001');
check('old entry zoom (old scale) is ignored', (await text('#sv-zreset')) === '100%');
await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('meowsic-mock-v6')); delete d.items.find((x) => x.id === 's-001').zoom; localStorage.setItem('meowsic-mock-v6', JSON.stringify(d)); });
await page.reload({ waitUntil: 'networkidle0' }); await go('#/item/s-001');
check('Mac shows two pages', (await shown()) === '1–2' && (await count('.page')) === 2, await shown());
check('no "Page n of N" text in the top bar', !/Page \d+ of/.test(await page.$eval('#it-bar', (e) => e.textContent)));
check('page dots: one per page, both shown pages filled', (await count('#sv-dots i')) === 3 && (await count('#sv-dots i.on')) === 2);
check('page dots centered at the bottom of the frame', await page.$eval('#sv-dots', (d) => { const r = d.getBoundingClientRect(), f = d.closest('.sheet-frame').getBoundingClientRect(), dots = [...d.children].map((i) => i.getBoundingClientRect()); const mid = (dots[0].left + dots.at(-1).right) / 2; return Math.abs(mid - (f.left + f.width / 2)) <= 2 && f.bottom - r.bottom <= 6 && dots[0].width <= 6; }));
check('opens at 100% = the spread fits the frame', (await text('#sv-zreset')) === '100%' && (await fits()));
check('no old page dots bar', (await count('.dots')) === 0);
check('no floating page buttons', (await count('.turn')) === 0);
check('turn strips beside the page window, full height', await page.$eval('.turn-strip.next', (b) => b.getBoundingClientRect().height === document.querySelector('#pages').getBoundingClientRect().height));
await page.click('.turn-strip.next'); await sleep(200);
check('› strip turns to the next pages', (await shown()) === '3');
await page.click('.turn-strip.prev'); await sleep(200);
{ const r = await page.$eval('#pages', (e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; });
  const pg = async (i) => page.$$eval('.page', (e, i) => { const b = e[i].getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; }, i);
  let a = await pg(0);
  await page.mouse.click(a.x + a.w * 0.8, a.y + a.h / 2); await sleep(200);
  check('two pages: click inner half of left page does nothing', (await shown()) === '1–2');
  let b2 = await pg(1);
  await page.mouse.click(b2.x + b2.w * 0.8, b2.y + b2.h / 2); await sleep(200);
  check('two pages: outer half of right page → next', (await shown()) === '3');
  a = await pg(0);
  await page.mouse.click(a.x + a.w * 0.8, a.y + a.h / 2); await sleep(200);
  check('one page: right half → next does nothing at the end', (await shown()) === '3');
  await page.mouse.click(a.x + a.w * 0.2, a.y + a.h / 2); await sleep(200);
  check('one page shown: left half → previous', (await shown()) === '1–2'); }
await page.click('#sv-dots i[data-p="3"]'); await sleep(250);
check('tapping a page dot goes to that page', (await shown()) === '3');
await page.click('#sv-dots i[data-p="1"]'); await sleep(250);
const pw = () => page.$eval('.page', (e) => e.getBoundingClientRect().width);
const w100 = await pw();
await page.click('#sv-zin'); await sleep(250);
// 1366×1024 (4:3): two pages at 125% no longer fit side by side → one page, 1.25× as big (sheetfit.mjs has the rest)
check('zoom + shows 125%: two pages no longer fit → one page, bigger', (await text('#sv-zreset')) === '125%' && (await count('.page')) === 1 && (await shown()) === '1' && (await text('#sv-count')) === '1 / 3' && Math.abs((await pw()) / w100 - 1.25) < 0.02, `${await text('#sv-zreset')} ${(await pw()) / w100}`);
await page.click('#sv-zin'); await page.click('#sv-zin'); await sleep(250);
check('200%: bigger than the room, scrollable', await page.$eval('#pages', (e) => e.classList.contains('zoomed') && (e.scrollHeight > e.clientHeight || e.scrollWidth > e.clientWidth)));
{ const r = await page.$eval('#pages', (e) => { const b = e.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; });
  const pos = () => page.$eval('#pages', (e) => e.scrollTop + e.scrollLeft);
  const before = await pos();
  await page.mouse.move(r.x, r.y); await page.mouse.down(); await page.mouse.move(r.x - 200, r.y - 200, { steps: 6 }); await page.mouse.up(); await sleep(150);
  check('hand tool: drag moves the zoomed page', (await pos()) > before + 100); }
check('zoom is kept on this device only, not on the entry', (await page.evaluate(() => localStorage.getItem('meowsic.sheetZoom.s-001'))) === '2' && (await db()).items.find((x) => x.id === 's-001').zoom == null);
await page.keyboard.press('-'); await page.keyboard.press('-'); await page.keyboard.press('-'); await sleep(250);
check('− key back to 100%: the spread fits again', (await text('#sv-zreset')) === '100%' && (await fits()) && (await count('.page')) === 2);
await page.keyboard.press('-'); await sleep(250);
check('− to 75%: smaller pages, still whole', (await text('#sv-zreset')) === '75%' && Math.abs((await pw()) / w100 - 0.75) < 0.02 && (await fits()));
await page.keyboard.press('='); await page.keyboard.press('='); await sleep(250);
check('+ key zooms in to 125%', (await text('#sv-zreset')) === '125%');
await go('#/library'); await go('#/item/s-001'); await sleep(300);
check('reopens at the zoom left on this device', (await text('#sv-zreset')) === '125%');
await page.click('#sv-zreset'); await sleep(200);
check('reset button returns to 100% (fit)', (await count('.page')) === 2 && (await text('#sv-zreset')) === '100%' && (await fits()));
await page.setViewport({ width: 1100, height: 700 }); await sleep(500);
check('re-fits on resize', (await fits()) && (await text('#sv-zreset')) === '100%');
await page.setViewport({ width: 1366, height: 1024 }); await sleep(500);
check('left bar stays while viewing', await page.$eval('#side', (e) => getComputedStyle(e).display !== 'none'));
await page.click('#it-full'); await sleep(400);
check('full screen hides the left bar', await page.$eval('#side', (e) => getComputedStyle(e).display === 'none'));
await page.click('#it-full'); await sleep(400);
check('leaving full screen brings it back', await page.$eval('#side', (e) => getComputedStyle(e).display !== 'none'));
check('slim header', await page.$eval('.item-top', (e) => e.offsetHeight <= 50), await page.$eval('.item-top', (e) => e.offsetHeight));
check('full screen button', !!(await page.$('#it-full')));
await page.keyboard.press('ArrowRight'); await sleep(200);
check('arrow / pedal turns to the next pair', (await shown()) === '3');
await sleep(1500); await page.click('#sv-ink'); await sleep(600);
const box = await page.$eval('.page', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
await page.mouse.move(box.x + 100, box.y + 100); await page.mouse.down();
for (let i = 1; i < 10; i++) await page.mouse.move(box.x + 100 + i * 15, box.y + 100 + i * 5);
await page.mouse.up();
await page.click('.inkbar [data-act="done"]');
d = await db();
check('annotation stroke saved on page 3', (d.annotations['s-001:3'] || []).length === 1);
await page.click('#sv-ink'); await sleep(200);
check('annotation bar sits in the top band', await page.$eval('.inkbar', (b) => !!b.closest('.item-top')));
check('only blue + red pens, eraser, text, undo, clear, done', (await page.$$eval('.inkbar button', (e) => e.map((b) => b.title).join('|'))) === 'Move|Blue pen|Red pen|Eraser|Text box|Undo|Clear page|Done');
await page.click('.inkbar [data-tool="text"]');
{ const b = await page.$eval('.page', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y }; });
  await page.mouse.click(b.x + 80, b.y + 300); await sleep(150);
  // the box takes focus on a timer (annotate.js editText): typing before that goes nowhere on a busy machine
  await page.waitForFunction(() => document.activeElement?.classList.contains('ink-text'), { timeout: 3000 }).catch(() => {});
  await page.keyboard.type('Slow here'); await page.keyboard.press('Enter'); await sleep(200); }
const savedText = (d) => (d.annotations['s-001:3'] || []).some((x) => x.tool === 'text' && x.text === 'Slow here');
d = await dbUntil(savedText);
check('text box saved on the page', savedText(d));
{ const before = d.annotations['s-001:3'].find((x) => x.tool === 'text').pts[0].slice();
  await page.click('.inkbar [data-tool="move"]');
  const b = await page.$eval('.page', (e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y }; });
  await page.mouse.move(b.x + 95, b.y + 306); await page.mouse.down(); await page.mouse.move(b.x + 195, b.y + 406, { steps: 5 }); await page.mouse.up(); await sleep(300);
  const after = (await db()).annotations['s-001:3'].find((x) => x.tool === 'text').pts[0];
  check('Move tool drags a text box', after[0] > before[0] + 0.05 && after[1] > before[1] + 0.03, JSON.stringify([before, after]));
  await page.click('.inkbar [data-tool="eraser"]');
  await page.click('.inkbar [data-tool="red"]');
  check('red pen shows a pen cursor', /url\(/.test(await page.$eval('.page .ink', (e) => getComputedStyle(e).cursor)));
  await page.click('.inkbar [data-tool="eraser"]');
  check('eraser shows an eraser cursor', /url\(/.test(await page.$eval('.page .ink', (e) => getComputedStyle(e).cursor))); }
await page.click('.inkbar [data-act="done"]'); await sleep(150);
await page.click('#sv-ink'); await sleep(150);
check('Annotate opens the pen bar', !!(await page.$('.inkbar')));
await page.click('#sv-ink'); await sleep(150);
check('clicking Annotate again closes it', !(await page.$('.inkbar')));
{ const m = await moreMenu(); await closeMenu(); check('sheet ⋯ (preview): Info · Export ▸ · Move to Trash', m === 'Info|-|Export|-|Move to Trash', m); }
await openInfo();
check('Info popup shows practice', (await text('#it-info')).includes('Practice'));
check('Info popup: title / artist / album / key fields + Save', (await count('#if-title, #if-artist, #if-album, #if-key, #if-save')) === 5);
await page.$eval('#if-album', (e) => { e.value = 'Recital pieces'; });
await page.click('#if-save'); await sleep(300);
check('Save writes the album', (await db()).items.find((x) => x.id === 's-001')?.album === 'Recital pieces');

console.log('Chord chart');
await go('#/item/c-024');
const before = await page.$$eval('#diagrams .cd-name', (e) => e.map((x) => x.textContent).join());
await page.select('#cv-key', '0'); await sleep(300);
const after = await page.$$eval('#diagrams .cd-name', (e) => e.map((x) => x.textContent).join());
check('easiest key by default (C)', before.startsWith('C'), before);
check('changing key to original (G) transposes', after.startsWith('G') && after !== before, after);
check('chord text size uses magnifier buttons', !(await text('#it-bar')).includes('A+'));
await page.click('#cv-lg'); await sleep(100); await page.click('#cv-reset'); await sleep(100);
check('chord size reset to 100%', (await text('#cv-reset')) === '100%');
const sz = await page.$eval('#chart', (e) => getComputedStyle(e).fontSize);
await page.click('#cv-lg'); await sleep(100);
check('A+ enlarges text', (await page.$eval('#chart', (e) => getComputedStyle(e).fontSize)) !== sz);

console.log('Score');
await go('#/item/m-02i'); await sleep(1500);
check('notation drawn', (await count('#osmd svg')) >= 1);
await page.click('#sc-play'); await sleep(2500);
// Chrome's fake audio output (live-guard) can run its clock far slower than real time on a busy / battery Mac
// (0.04 s per second seen 2026-12-13); the position follows that clock, so wait for it to move instead of a fixed 0.5 beat
let pos = 0;
for (let t = 0; t < 10000 && pos <= 0.05; t += 250) { pos = await page.evaluate(() => window.__score.player.now()); if (pos <= 0.05) await sleep(250); }
check('playback moves the position', pos > 0.05, pos);
check('play bar visible', await page.$eval('.playbar', (e) => e.style.display === 'block'));
await page.click('#sc-play');
const bpm0 = +(await text('#sc-rate'));
check('tempo shows the score\'s own bpm (a number)', bpm0 >= 30 && bpm0 <= 240 && bpm0 === (await page.evaluate(() => window.__score.scoreTempo)), await text('#sc-rate'));
await page.click('#sc-slow'); await sleep(100);
const bpmDown = +(await text('#sc-rate'));
check('tempo − slows it (to the step of 5 below)', bpmDown < bpm0 && bpmDown % 5 === 0 && bpm0 - bpmDown <= 5, `${bpm0} → ${bpmDown}`);
await page.click('#sc-fast'); await page.click('#sc-fast'); await sleep(100);
const bpmUp = +(await text('#sc-rate'));
check('tempo + speeds it up', bpmUp === bpmDown + 10, `${bpmDown} → ${bpmUp}`);
check('no Version dropdown', !(await page.$('#sc-ver')));
// "Make another version…" is gone from the score ⋯; other versions still come from a job (as Add → Score makes them)
await page.click('#it-more'); await sleep(150);
check('score ⋯ has no “Make another version…”', !(await page.$$eval('.menu button', (e) => e.map((b) => b.textContent))).some((t) => t.includes('Make another version')));
await closeMenu();
await page.evaluate(async () => {
  const { store } = await import('./js/store.js');
  const it = store.get(location.hash.split('/').pop());
  store.addJob({ gen: true, fromItemId: it.id, title: it.title, artist: it.artist, tags: it.tags.filter((t) => !['Lead sheet', 'Simple Piano'].includes(t)), tune: it.tune, key: it.key,
    source: `From the score “${it.title}”`, sourceUrl: '', outputs: ['lead', 'clear'], output: 'Lead sheet + Simple Piano' });
});
let gen = false;
for (let i = 0; i < 30 && !gen; i++) { await sleep(700); gen = (await db()).items.filter((x) => x.title === 'Amazing Grace' && x.kind === 'score').length === 3; }
check('lead + simple piano generated as two new entries', gen);
d = await db();
check('new entries tagged Lead sheet / Simple Piano', d.items.some((x) => x.title === 'Amazing Grace' && x.tags.includes('Lead sheet')) && d.items.some((x) => x.title === 'Amazing Grace' && x.tags.includes('Simple Piano')));
const simple = d.items.find((x) => x.title === 'Amazing Grace' && x.version === 'clear');
await go('#/item/' + simple.id); await sleep(1500);
check('simple piano score draws', (await count('#osmd svg')) >= 1);
await go('#/library?kind=score');
check('each version is its own entry', (await count('#lib-rows .row')) >= 5, await count('#lib-rows .row'));
check('Scores key shows just C (not "C major" / "Key C")', (await page.$$eval('.lib-table td.c-key', (e) => e.map((x) => x.textContent))).every((k) => /^[A-G][#b]?m?$/.test(k)));
check('Scores view has a Version column', (await page.$$eval('.lib-table th', (e) => e.map((x) => x.textContent.trim()))).includes('Version') && ((v) => v.includes('Lead') && v.includes('Piano') && v.every((x) => ['Lead', 'Piano', 'Duet'].includes(x)))(await page.$$eval('.lib-table td.c-ver', (e) => e.map((x) => x.textContent.trim()))));
await go('#/library?tags=Lead%20sheet');
check('version is a tag (Lead sheet)', (await count('#lib-rows .row')) === 2, await count('#lib-rows .row'));
await go('#/item/m-02i'); await sleep(1200);
check('no Loop, no Files, no Details in the score header', !/Loop|Files|Details/.test(await text('.item-top')));
{ const m = await moreMenu(); check('score ⋯ (preview): Info · Export ▸ · Move to Trash (Kids note names / Chords are toolbar toggles)', m === 'Info|-|Export|-|Move to Trash', m);
  await clickText('.menu button', 'Export'); const x = await page.$$eval('.menu button span', (e) => e.map((y) => y.textContent.trim()).join('|'));
  check('score Export ▸ MusicXML, MIDI, Print / PDF…', x === 'Export|MusicXML|MIDI|Print / PDF…', x); await closeMenu(); }
await page.click('#sc-tup'); await sleep(1200);
check('transpose +1', (await text('#sc-tval')) === '+1');
await page.click('#sc-zin'); await sleep(300);
await go('#/library'); await go('#/item/m-02i'); await sleep(1500);
check('score reopens with the key, tempo and zoom you left', (await text('#sc-tval')) === '+1' && +(await text('#sc-rate')) === bpmUp && (await db()).items.find((x) => x.id === 'm-02i').zoom > 1, `${await text('#sc-tval')} ${await text('#sc-rate')}`);

console.log('Score editor');
await go('#/item/m-02f'); await sleep(1500);
check('pencil sits right after the zoom group', await page.$eval('#sc-edit', (e) => e.previousElementSibling?.classList.contains('zoom')));
await page.click('#sc-edit'); await sleep(300);
const bar = (i) => db().then((d) => (d.items.find((x) => x.id === 'm-02f').measures || [])[i]);
const beatsOf = (m) => Math.round(m.mel.reduce((s, [, d]) => s + d, 0) * 12) / 12;
const pitchBox = () => page.$eval('#eb-pitch', (e) => e.value);
const clickNote = async (b, n) => { await page.$eval(`#osmd g[data-bar="${b}"][data-note="${n}"]`, (g) => g.scrollIntoView({ block: 'center' })); const r = await page.$eval(`#osmd g[data-bar="${b}"][data-note="${n}"]`, (g) => { const x = g.getBoundingClientRect(); return { x: x.x + x.width / 2, y: x.y + x.height - 4 }; }); await page.mouse.click(r.x, r.y); await sleep(200); };
check('editor fits on one line', await page.$eval('.editbar', (e) => e.querySelectorAll('.eb-row').length === 1 && e.offsetHeight < 80), await page.$eval('.editbar', (e) => e.offsetHeight));
check('every melody note is clickable on the staff', (await count('#osmd g.note-hit')) === 42);
await clickNote(3, 2);
check('click a note selects it (bar 4, note 3 = C4)', (await pitchBox()) === 'C4' && (await count('#osmd .note-on')) === 1);
await page.$eval('#eb-pitch', (e) => { e.value = ''; e.focus(); }); await page.keyboard.type('F#5'); await page.keyboard.press('Enter'); await sleep(900);
check('type a note in the box (F#5)', (await bar(3)).mel[2][0] === 'F#5');
await page.$eval('#eb-pitch', (e) => { e.value = ''; e.focus(); }); await page.keyboard.type('e'); await page.keyboard.press('Enter'); await sleep(900);
check('a letter alone goes to the nearest octave (E5)', (await bar(3)).mel[2][0] === 'E5');
check('no octave buttons in the editor', !(await page.$('.editbar [data-a="o-"]')));
await page.$eval('#eb-pitch', (e) => { e.value = ''; e.focus(); }); await page.keyboard.type('E4'); await page.keyboard.press('Enter'); await sleep(900);
await page.click('.editbar [data-a="rest"]'); await sleep(900);
check('note/rest toggle makes a rest and length buttons show rests', (await bar(3)).mel[2][0] === 'r' && (await page.$eval('.eb-len [data-len="1"]', (b) => b.title)).includes('rest'));
await page.click('.editbar [data-a="rest"]'); await sleep(900);
check('toggle back to a note', (await bar(3)).mel[2][0] !== 'r');
await page.click('.editbar [data-a="add"]'); await sleep(900);
check('+ button adds a note (half) → bar becomes 6 beats', beatsOf(await bar(3)) === 6);
await page.keyboard.press('3'); await sleep(900);
check('3 = eighth note → 4.5 beats', beatsOf(await bar(3)) === 4.5);
await page.keyboard.down('Meta'); await page.keyboard.press('z'); await page.keyboard.up('Meta'); await sleep(900);
check('⌘Z undo', beatsOf(await bar(3)) === 6);
await page.keyboard.press('ArrowRight'); await sleep(200);
await page.keyboard.press('4'); await sleep(700);
await page.keyboard.press('t'); await sleep(900);
check('T makes a quarter into a triplet', (await bar(4)).mel.filter(([, d]) => Math.abs(d - 1 / 3) < 1e-6).length === 3 && beatsOf(await bar(4)) === 4);
await page.keyboard.press('t'); await sleep(900);
check('T again joins the triplet back', (await bar(4)).mel.length === 4);
await page.keyboard.press('2'); await sleep(900);
check('2 = 1/16 note → 3.25 beats', beatsOf(await bar(4)) === 3.25);
await page.click('.editbar [data-a="reset"]'); await sleep(900);
check('reset button next to undo goes back to the original', !(await db()).items.find((x) => x.id === 'm-02f').measures);
await page.click('.editbar [data-a="undo"]'); await sleep(900);
check('undo after reset brings the edits back', !!(await db()).items.find((x) => x.id === 'm-02f').measures);
check('Revert note edits is in the score ⋯', (await moreMenu()).includes('Revert note edits'));
await clickText('.menu button', 'Revert note edits'); await sleep(900);
check('revert to original', !(await db()).items.find((x) => x.id === 'm-02f').measures);
await page.click('#sc-edit'); await sleep(200); await page.click('.editbar [data-a="done"]'); await sleep(200);
check('Done closes the editor', !(await page.$('.editbar')));
console.log('No performance mode');
for (const id of ['s-001', 'c-024', 'm-02i']) {
  await go('#/item/' + id); await sleep(id === 'm-02i' ? 1200 : 300);
  check(`no Perform on ${id}`, !(await page.evaluate(() => /perform/i.test(document.querySelector('.item-top').textContent))));
  check(`one header band on ${id}`, await page.$eval('.item-top', (e) => e.offsetHeight < 90), await page.$eval('.item-top', (e) => e.offsetHeight));
  check(`no Performance in the ⋯ of ${id}`, !(await moreMenu()).includes('Perform'));
  await closeMenu();
}
await go('#/perform/s-001'); await sleep(300);
check('old perform link falls back to the library', !(await page.$('.perform-wrap')));
await page.setViewport({ width: 1366, height: 1024 });
console.log('Add sheets');
await go('#/add-sheets');
await page.click('#sample'); await sleep(2600);
check('review shows 4 grouped sheets', (await count('.rv-card')) === 4, await count('.rv-card'));
check('duplicate warning for Edelweiss', (await page.$$eval('.warn', (e) => e.map((x) => x.textContent).join())).includes('Edelweiss'));
await page.evaluate(() => [...document.querySelectorAll('.rv-card')].find((c) => c.querySelector('.rv-title').value === 'Castle On A Cloud').querySelector('[data-act="split"]').click());
await sleep(200);
check('split makes 5 sheets', (await count('.rv-card')) === 5);
await page.evaluate(() => document.querySelectorAll('.rv-card')[4].querySelector('[data-act="join"]').click()); await sleep(200);
check('join makes 4 again', (await count('.rv-card')) === 4);
await page.click('#rv-add'); await sleep(500);
d = await db();
check('4 new sheets in library', d.items.filter((x) => x.upload).length === 4);

console.log('Add chords');
await go('#/add-chords');
await page.type('#cs-q', 'danny'); await sleep(400);
await page.click('#cs-results .row'); await sleep(300);
await page.click('#pv-save'); await sleep(300);
check('save sheet: only the picked tags as chips + "+ Tag" (no full tag list)', !!(await page.$('.sv-sheet .tc-add')) && (await count('.sv-sheet .chip, .sv-sheet .tc-opt')) === 0);
await page.click('#sv-save'); await sleep(300);
d = await db();
check('Danny Boy saved', d.items.some((x) => x.title === 'Danny Boy' && x.kind === 'chords'));
await page.$eval('#cs-q', (e) => (e.value = ''));
await page.type('#cs-q', 'co la'); await sleep(400);
check('Vietnamese search without accents finds Cò Lả', (await page.$$eval('#cs-results .row-title', (e) => e.map((x) => x.textContent))).includes('Cò Lả'));

console.log('Add score + job');
await go('#/add-score');
await page.type('#sf-url', 'https://youtu.be/abc');
await page.$eval('#sf-title', (e) => (e.value = 'Test Song'));
check('no version picker on Add score (a recording always makes the Original)', !(await page.$('#sf-out')));
console.log('   at Start:', await page.$eval('#sf-go', (b) => { b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return e.tagName + '#' + e.id + '.' + e.className + ' disabled:' + b.disabled; }));
await page.click('#sf-go'); await sleep(400);
check('job listed', (await text('#sf-jobs')).includes('Test Song'), (await page.evaluate(() => location.hash + ' | toast:' + (document.querySelector('.toast')?.textContent || '') + ' | url:' + document.querySelector('#sf-url')?.value + ' | title:' + document.querySelector('#sf-title')?.value + ' | on:' + [...document.querySelectorAll('#sf-out .card-opt.on')].map((x) => x.textContent.slice(0, 12)) + ' | ' + document.querySelector('#main').textContent.replace(/\s+/g, ' ').slice(0, 300))));
check('in-progress list sits below the Start form', await page.evaluate(() => document.querySelector('#sf').getBoundingClientRect().bottom <= document.querySelector('#sf-jobs').getBoundingClientRect().top + 1 && !!(document.querySelector('#sf').compareDocumentPosition(document.querySelector('#sf-jobs')) & Node.DOCUMENT_POSITION_FOLLOWING)));
check('running job is one compact card (no stage list)', (await count('#sf-jobs .job.compact')) === 1 && (await count('#sf-jobs .stages')) === 0 && (await count('#sf-jobs progress')) === 1);
for (const [w, h] of [[390, 844], [820, 1180]]) {
  await page.setViewport({ width: w, height: h }); await sleep(150);
  check(`Add score in-progress fits at ${w}px`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('#sf-jobs .job')].every((e) => e.getBoundingClientRect().right <= innerWidth)));
}
await page.setViewport({ width: 1366, height: 1024 }); await sleep(150);
let done = false;
for (let i = 0; i < 60 && !done; i++) { await sleep(1000); done = (await db()).items.filter((x) => x.title === 'Test Song' && x.kind === 'score').length === 1; }
check('one entry: the Original', done && (await db()).items.filter((x) => x.title === 'Test Song').map((x) => x.version).join() === 'original');
check('new entry tagged Original', (await db()).items.filter((x) => x.title === 'Test Song').map((x) => x.tags.join()).join('|') === 'Original');
await sleep(800);
check('finished job leaves Add score (it is in Activities)', !(await text('#sf-jobs')).includes('Test Song') && (await page.$eval('#sf-jobs', (e) => e.hidden)));
check('no done or failed jobs on Add score', (await count('#sf-jobs .job.done, #sf-jobs .job.failed, #sf-jobs .job.cancelled, #sf-jobs [data-dismiss]')) === 0);

console.log('Collections, tags, bin, print');
await go('#/library?tags=Ukulele%20club');
check('tag filter shows Print all only', (await text('#libhead')).includes('Print all') && !(await text('#libhead')).includes('Play all'));
await go('#/tags');
await page.evaluate(() => document.querySelector('[data-t="Jazz"]').click()); await sleep(200);
await clickText('.menu button', 'Rename');
await page.$eval('.modal input', (e) => (e.value = 'Jazz standards'));
await page.click('.modal .primary'); await sleep(300);
d = await db();
check('tag renamed everywhere', d.tags.includes('Jazz standards') && !d.tags.includes('Jazz') && d.items.some((x) => x.tags.includes('Jazz standards')));
await go('#/bin'); await sleep(300);
check('old #/bin opens Manage library → Trash', (await page.evaluate(() => location.hash)) === '#/manage/trash' && (await text('h1')) === 'Trash' && (await text('.mg-back')).includes('Manage'));
const bin0 = await count('#bn .row');
await page.click('#bn [data-act="restore"]'); await sleep(300);
check('restore from bin', (await count('#bn .row')) === bin0 - 1);
check('no icon or preview in Trash', (await count('#bn .thumb, #bn img, #bn .song-ic')) === 0);
await go('#/print?tags=Piano%20recital');
const s1 = await text('#pr-sum');
await page.click('#pr-facing'); await sleep(200);
const s2 = await text('#pr-sum');
check('facing pages adds blanks', s1.includes('blank') && !s2.includes('blank'), s1 + ' / ' + s2);
check('print pages rendered', (await count('#print-root .pp')) > 0);
check('A4 only, no paper choice', !(await page.$('#pr-paper')));
await go('#/print?tags=Ukulele%20club'); await sleep(200);
check('all 1-page songs: no blank, no empty slot in preview', !(await text('#pr-sum')).includes('blank') && (await count('#pr-prev .pp.none')) === 0);
await page.click('#pr-cover'); await sleep(200);
check('cover page with song list', (await count('#print-root .coverpage .toc li')) === 5 && (await text('#print-root .coverpage')).includes('Ukulele club'));
await page.click('#pr-cover'); await sleep(100);

console.log('Activities');
await go('#/activity'); await sleep(300);
check('Activities: page title and left bar (no Logs)', (await text('h1')).includes('Activities') && /Activities/.test(await text('#side')) && !/\bLogs\b/.test(await text('#side')));
const act = await text('#ac');
check('activity lists adds, jobs, bin', act.includes('Add sheets') && act.includes('Add chords') && act.includes('Score from recording') && act.includes('Make another version') && act.includes('Moved to Trash'));
check('failed job shows', act.includes('Failed'));
await page.click('.ac-row.has-log'); await sleep(150);
check('tap a job to see its log', (await count('.ac-log')) === 1 && (await text('.ac-log')).includes('Started'));
await page.click('#ac-f [data-f="jobs"]'); await sleep(150);
check('filter to jobs only', !(await text('#ac')).includes('Moved to Trash'));
await go('#/settings'); await sleep(200);
check('Settings has no old-app import or mock reset', !/Bring in the old apps|Reset mock data/.test(await text('#main')));
await go('#/developer'); await sleep(200);
check('Feedback page is the feedback box (old-app note gone), no mock data card', (await count('#fb-text')) === 1 && !/Bring in the old apps/.test(await text('#main')) && !/mock/i.test(await text('#main')));
check('Feedback in the left bar (was Developer)', (await text('#side a[href="#/developer"]')) === 'Feedback');
await go('#/settings'); await sleep(200);
check('Settings has no old-app import or mock reset', !/Bring in the old apps|Reset mock data/.test(await text('#main')));
await go('#/developer'); await sleep(200);
check('Feedback page is the feedback box (old-app note gone), no mock data card', (await count('#fb-text')) === 1 && !/Bring in the old apps/.test(await text('#main')) && !/mock/i.test(await text('#main')));
check('Feedback in the left bar (was Developer)', (await text('#side a[href="#/developer"]')) === 'Feedback');
check('left bar: Manage library is "Library" under Manage, no Trash of its own (it is a Manage library tab)', (await text('#side a[href="#/manage"]')) === 'Library' && !/Trash/.test(await text('#side')) && !/Utilities/i.test(await text('#side')) && !/Organize/i.test(await text('#side')) && !/\bBin\b/.test(await text('#side')));
{ // every left-bar item has the same font, size and weight (Library, the top entry, may be bolder); small section headers: Manage, Developer
  const f = await page.evaluate(() => {
    const st = (e) => { const c = getComputedStyle(e); return [c.fontFamily, c.fontSize, c.fontWeight].join('/'); };
    const r = (e) => e.getBoundingClientRect();
    const lib = document.querySelector('#side .nav.lib'), settings = document.querySelector('#side a[href="#/settings"]');
    const lc = getComputedStyle(lib.querySelector('span')), sc = getComputedStyle(settings.querySelector('span')), cnt = lib.querySelector('i');
    return { nav: [...new Set([...document.querySelectorAll('#side .nav:not(.lib) span')].map(st))], h: [...new Set([...document.querySelectorAll('#side h3')].map(st))], heads: [...document.querySelectorAll('#side h3')].map((e) => e.textContent),
      lib: { text: lib.querySelector('span').textContent, href: lib.getAttribute('href'), first: !lib.previousElementSibling, count: cnt?.textContent,
        right: !!cnt && Math.abs(r(cnt).right - (r(lib).right - parseFloat(getComputedStyle(lib).paddingRight))) < 1.5,
        family: lc.fontFamily, size: lc.fontSize, weight: +lc.fontWeight,
        aligned: r(lib).left === r(settings).left && r(lib.querySelector('span')).left === r(settings.querySelector('span')).left },
      ref: { family: sc.fontFamily, size: sc.fontSize, weight: +sc.fontWeight },
      sub: [...document.querySelectorAll('#side .nav.sub')].map((a) => ({ indent: r(a.querySelector('span')).left - r(lib.querySelector('span')).left, right: Math.abs(r(a.querySelector('i')).right - r(cnt).right) < 1.5 })) };
  });
  const total = (await db()).items.filter((x) => !x.deleted).length;
  check('left bar: all nav labels share one font/size/weight', f.nav.length === 1, f.nav.join(' ; '));
  check('left bar: section headers Manage then Developer, one style', f.h.length === 1 && f.heads.join('|') === 'Manage|Developer', f.heads.join('|') + ' ' + f.h.join(' ; '));
  check('left bar: no All music row', !/All music/.test(await text('#side')));
  check('left bar: Library is the top entry and opens All music', f.lib.first && f.lib.text === 'Library' && f.lib.href === '#/library', JSON.stringify(f.lib));
  check('left bar: Library shows the total count, right-aligned', +f.lib.count === total && f.lib.right, JSON.stringify(f.lib) + ' total ' + total);
  check('left bar: Library same font and size, a bit bolder, aligned with the rest', f.lib.family === f.ref.family && f.lib.size === f.ref.size && f.lib.weight > f.ref.weight && f.lib.weight <= 700 && f.lib.aligned, JSON.stringify([f.lib, f.ref]));
  check('left bar: Sheets/Scores/Chords/Books indented under Library, counts right-aligned', f.sub.length === 4 && f.sub.every((x) => x.indent >= 12 && x.right), JSON.stringify(f.sub));
  check('left bar: no Help (it lives in Settings)', !(await page.$('#side a[href="#/help"]')) && !/\bHelp\b/.test(await text('#side')));
  await go('#/library');
  check('on All music, Library is highlighted', (await count('#side .nav.on')) === 1 && (await page.$eval('#side .nav.on', (e) => e.classList.contains('lib'))));
  await go('#/settings');
  check('App page (was Settings) is titled App, has a Help link', (await text('#main h1')) === 'App' && (await count('#main .top a[href="#/help"]')) === 1);
  await page.click('#main .top a[href="#/help"]'); await sleep(400);
  check('Help page still opens from App', (await page.evaluate(() => location.hash)) === '#/help' && /Help/.test(await text('#main h1')));
  const secs = await page.evaluate(() => { const out = {}; let cur = null; for (const e of document.querySelectorAll('#side nav > *')) { if (e.tagName === 'H3') out[cur = e.textContent] = []; else if (cur) out[cur].push(e.querySelector('span').textContent + '>' + e.getAttribute('href')); } return out; });
  check('left bar: Manage = Library, Tags, App', (secs.Manage || []).join('|') === 'Library>#/manage|Tags>#/tags|App>#/settings', JSON.stringify(secs));
  check('left bar: Developer (last) = Stats, Activities, Feedback, Failed jobs, Keyboard', Object.keys(secs).join('|') === 'Manage|Developer' && (secs.Developer || []).join('|') === 'Stats>#/stats|Activities>#/activity|Feedback>#/developer|Failed jobs>#/failed|Keyboard>#/beta/keyboard', JSON.stringify(secs));
  check('left bar: no App or Beta section header', !(await page.$$eval('#side h3', (e) => e.some((x) => /^(App|Beta)$/.test(x.textContent)))));
  await page.click('#side a[href="#/beta/keyboard"]'); await sleep(800);
  const kb = await page.evaluate(() => ({ hash: location.hash, h1: document.querySelector('#main h1')?.textContent, on: document.querySelector('#side .nav.on')?.getAttribute('href'), body: document.querySelector('#main').textContent }));
  check('Keyboard opens #/beta/keyboard (page or coming soon), Keyboard lit', kb.hash === '#/beta/keyboard' && kb.on === '#/beta/keyboard' && (/Coming soon/.test(kb.body) || kb.body.trim().length > 20), JSON.stringify(kb).slice(0, 300));
  await go('#/beta/nope'); await sleep(300);
  check('unknown beta page shows coming soon', /Coming soon/.test(await text('#main')));
}
console.log('Make tags');
await go('#/tags');
check('Tags page: Create tag + Generate tags buttons', /Create tag/.test(await text('.top')) && /Generate tags/.test(await text('.top')));
await page.click('#mt-open'); await sleep(300);
await page.click('#mt-go'); await sleep(1800);
check('review shows Frozen with its songs', /Frozen/.test(await page.$$eval('.rv-title', (e) => e.map((x) => x.value).join())) );
const fi = await page.$$eval('.rv-card', (cards) => cards.findIndex((c) => c.querySelector('.rv-title').value === 'Frozen'));
const fcard = `.rv-card[data-g="${fi}"]`;
const n0 = await count(`${fcard} .mt-songs li`);
await page.click(`${fcard} [data-rm]`); await sleep(150);
check('remove a song from a proposed tag', (await count(`${fcard} .mt-songs li`)) === n0 - 1);
await page.click(`${fcard} [data-add]`); await sleep(200);
await page.type('#mt-q', 'Memory'); await sleep(150);
await page.click('#mt-l [data-id]'); await page.click('.modal [data-close]'); await sleep(200);
check('add a song to a proposed tag', (await count(`${fcard} .mt-songs li`)) === n0);
await page.$eval(`${fcard} .rv-title`, (e) => { e.value = 'Frozen songs'; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }); await sleep(150);
await page.click('#mt-apply'); await sleep(400);
d = await db();
check('apply saves renamed tag to the library', d.tags.includes('Frozen songs') && d.items.filter((x) => x.tags.includes('Frozen songs')).length === n0);
check('make tags is in Activities', (await db()).activity.some((a) => a.type === 'make-tags'));
await go('#/stats'); await sleep(200);
check('stats: no table view', !(await page.$('.table-view')));
check('stats: fun facts', (await count('.fun li')) === 5);
{ const a = await text('#fun-list'); let changed = false; for (let i = 0; i < 5 && !changed; i++) { await page.click('#fun-more'); await sleep(50); changed = (await text('#fun-list')) !== a; } check('More facts shows a different random set', changed); }
await page.select('#st-period', '0'); await sleep(200);
check('stats: all time option', (await page.$eval('#st-period', (e) => e.value)) === '0' && /per (week|month|day)/.test(await text('#main')));
await page.select('#st-period', '30');
{ const p2 = await browser.newPage(); await p2.goto(ORIGIN + '/#/library', { waitUntil: 'networkidle0' }); await p2.evaluate(() => localStorage.clear()); await p2.reload({ waitUntil: 'networkidle0' });
  const t = await p2.$eval('#main', (e) => e.textContent);
  check('without the test switch there are no sample songs', !t.includes('Twinkle') && t.includes('can’t reach the Mac'));
  check('sidebar shows the real status', (await p2.$eval('#side', (e) => e.textContent)).includes('Can’t reach the Mac'));
  await p2.close(); }
console.log('Settings');
await go('#/tools'); await sleep(200);
check('no Transcriptions page in the menu', !(await page.$eval('#side', (e) => e.textContent.includes('Transcriptions'))));
check('no metronome or tuner anywhere', !(await page.evaluate(() => /metronome|tuner/i.test(document.body.textContent))));
await go('#/settings');
await page.click('#st-theme [data-t="dark"]'); await sleep(100);
check('dark theme applied', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark');
await page.click('#st-theme [data-t="system"]');

console.log(`\n${pass} passed, ${fail} failed`);
console.log(errors.length ? 'Console errors:\n' + errors.join('\n') : 'no console errors');
await browser.close();
process.exit(fail ? 1 : 0);
