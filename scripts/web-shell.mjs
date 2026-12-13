#!/usr/bin/env node
// The app shell lists, made from web/ itself (no packages, no build step for the app):
//   - web/index.html: one <link rel="modulepreload"> per module in the static import graph of its module scripts
//     (js/app.js), so the browser fetches them all at once instead of one import level after another (6 deep);
//   - web/sw.js: SHELL_FILES (every app file, precached when a new service worker installs; the app then runs from
//     that cache, cache-first) and BUILD (a hash of their contents: any change to an app file changes sw.js, so the
//     devices install the new worker even if SHELL was not bumped).
// Rerun after adding / removing an app file or changing a static import:  node scripts/web-shell.mjs
// --check: change nothing, exit 1 when index.html or sw.js differ from what this would write (cloud `npm test` and
// server/tests/test_webshell.py run it).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = process.env.MEOWSIC_WEB_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const CHECK = process.argv.includes('--check');

// not precached: the service worker itself, Workers config, the static request-access page (outside the app),
// Pyodide (its own cache, fetched when the engine first starts) and the piano samples (cached when first played)
const SKIP = /^(sw\.js|_headers|request-access\/|vendor\/pyodide\/|vendor\/piano\/)|(^|\/)\./;

function walk(dir, out = []) {
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(relative(WEB, p).split(sep).join('/'));
  }
  return out;
}

// static imports only (import … from, import '…', export … from); dynamic import() is loaded when used
const IMPORT_RX = [/^\s*import\s*(['"])([^'"\n]+)\1/gm, /^\s*(?:import|export)\s+[\w*$\s{},]*?\bfrom\s*(['"])([^'"\n]+)\1/gm];
export function importGraph(entries) {
  const seen = [], todo = [...entries];
  while (todo.length) {
    const f = todo.shift();
    if (seen.includes(f)) continue;
    if (!existsSync(join(WEB, f))) throw new Error(`missing module: ${f}`);
    seen.push(f);
    const src = readFileSync(join(WEB, f), 'utf8');
    for (const rx of IMPORT_RX) for (const m of src.matchAll(rx)) {
      const spec = m[2];
      if (!/^\.{0,2}\//.test(spec)) throw new Error(`${f}: a bare import (${spec}) — the app has no packages`);
      todo.push(spec.startsWith('/') ? spec.slice(1) : posix.normalize(posix.join(posix.dirname(f), spec)));
    }
  }
  return seen;
}

const ixPath = join(WEB, 'index.html'), swPath = join(WEB, 'sw.js');
const ix = readFileSync(ixPath, 'utf8'), sw = readFileSync(swPath, 'utf8');
const entries = [...ix.matchAll(/<script type="module" src="([^"]+)"/g)].map((m) => m[1].replace(/^\.?\//, ''));
const graph = importGraph(entries);

const START = '<!-- modulepreload: made by scripts/web-shell.mjs from the static imports of js/app.js; rerun it after changing imports -->';
const END = '<!-- /modulepreload -->';
const block = [START, ...graph.map((f) => `<link rel="modulepreload" href="${f}">`), END].join('\n');
const ixRx = new RegExp(`${START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${END}`);
if (!ixRx.test(ix) && !ix.includes('</head>')) throw new Error('index.html: no </head>');
const newIx = ixRx.test(ix) ? ix.replace(ixRx, block) : ix.replace('</head>', block + '\n</head>');

// the shell files: './' (the page itself) + every app file; hashed with index.html as it will be written
const files = walk(WEB).filter((f) => !SKIP.test(f));
const h = createHash('sha256');
for (const f of files) h.update(f + '\0').update(f === 'index.html' ? newIx : readFileSync(join(WEB, f))).update('\0');
const build = h.digest('hex').slice(0, 12);
const swBlock = `// made by scripts/web-shell.mjs (rerun it after changing any app file; npm test fails until then): every app file,\n`
  + `// precached at install, and a hash of their contents\n`
  + `const SHELL_FILES = ${JSON.stringify(['./', ...files])};\nconst BUILD = '${build}';`;
const swRx = /\/\/ made by scripts\/web-shell\.mjs[^\n]*\n\/\/[^\n]*\nconst SHELL_FILES = \[[^\n]*\];\nconst BUILD = '[^']*';/;
if (!swRx.test(sw)) throw new Error('sw.js: the generated SHELL_FILES / BUILD block is missing');
const newSw = sw.replace(swRx, swBlock);

const stale = [ix !== newIx && 'web/index.html (modulepreload list)', sw !== newSw && 'web/sw.js (SHELL_FILES / BUILD)'].filter(Boolean);
if (CHECK) {
  if (stale.length) { console.log(`web-shell: out of date: ${stale.join(', ')} — run: node scripts/web-shell.mjs (then bump SHELL in web/sw.js)`); process.exit(1); }
  console.log(`web-shell: ok (${graph.length} modules preloaded, ${files.length + 1} shell files, build ${build})`);
} else {
  if (ix !== newIx) writeFileSync(ixPath, newIx);
  if (sw !== newSw) writeFileSync(swPath, newSw);
  console.log(`web-shell: ${stale.length ? 'wrote ' + stale.join(', ') : 'up to date'} (${graph.length} modules, ${files.length + 1} shell files, build ${build})`);
}
