// The browser engine runs the same Python as the Mac: every Edit notes op (and the other engine functions) on
// synthetic scores, answered by CPython (server/tests/engine_cases.py) and by Pyodide in Node (web/vendor/pyodide +
// web/js/engine/meowsic-py.json, as the browser's worker loads them); the answers must be byte-identical.
// Also prints the engine's cold load and per-op times.   Run:  node tests/engine/parity.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPyodide } from '../../web/vendor/pyodide/pyodide.mjs';
import { bootEngine } from '../../web/js/engine/pyboot.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meowsic-parity-'));
try {
  const out = path.join(tmp, 'cases.json');
  const py = process.env.PYTHON || path.join(ROOT, 'server/.venv/bin/python');
  const t0 = Date.now();
  execFileSync(py, [path.join(ROOT, 'server/tests/engine_cases.py'), out], { stdio: 'inherit', cwd: path.join(ROOT, 'server') });
  const cpython = Date.now() - t0;
  const { cases } = JSON.parse(fs.readFileSync(out, 'utf8'));
  const pack = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/js/engine/meowsic-py.json'), 'utf8'));
  const eng = await bootEngine(loadPyodide, { indexURL: path.join(ROOT, 'web/vendor/pyodide') + '/', pack });
  let bad = 0;
  const times = {};
  for (const c of cases) {
    const t = performance.now();
    const got = eng.raw(c.fn, c.args), want = c.expect; // the JSON text each Python wrote, MusicXML inside
    times[c.name] = performance.now() - t;
    if (got !== want) {
      bad++;
      const k = [...got].findIndex((ch, i) => ch !== want[i]);
      console.log(`DIFFERS: ${c.name} (at char ${k}: …${got.slice(Math.max(0, k - 60), k + 60)}… vs …${want.slice(Math.max(0, k - 60), k + 60)}…)`);
    }
  }
  const ms = (x) => `${Math.round(x)} ms`;
  console.log(`engine cold load (Node): Pyodide ${ms(eng.timings.pyodide)}, modules ${ms(eng.timings.modules)}; CPython answered all cases in ${ms(cpython)} (incl. start)`);
  console.log('per op (Pyodide, Node): ' + Object.entries(times).filter(([k]) => k.startsWith('bench:') || k === 'lead: pitch' || k === 'piano: pitch').map(([k, v]) => `${k} ${ms(v)}`).join(', '));
  console.log(bad ? `FAIL: ${bad} of ${cases.length} cases differ` : `ok: ${cases.length} cases byte-identical (CPython vs Pyodide)`);
  process.exitCode = bad ? 1 : 0;
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
