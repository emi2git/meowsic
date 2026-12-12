// The browser engine's Web Worker (module worker): Pyodide + the pure score modules (pyboot.js), so an edit never
// freezes the page. Messages: {id, fn, args} -> {id, ok, result | status, detail, ms}; fn '__boot' only starts it
// and answers {version, timings}. Started by engine.js.
import { loadPyodide } from '../../vendor/pyodide/pyodide.mjs';
import { bootEngine } from './pyboot.js';

let ready = null;
async function start() {
  const t0 = performance.now();
  const pack = await (await fetch(new URL('./meowsic-py.json', import.meta.url))).json();
  const eng = await bootEngine(loadPyodide, { indexURL: new URL('../../vendor/pyodide/', import.meta.url).href, pack });
  eng.timings.total = Math.round(performance.now() - t0);
  return eng;
}
self.onmessage = async ({ data }) => {
  const { id, fn, args } = data || {};
  let eng;
  try { eng = await (ready ||= start()); } catch (e) {
    ready = null; // the next call tries again (e.g. offline before the files were saved)
    return self.postMessage({ id, ok: false, status: 503, detail: `The editing engine could not start (${e?.message || e})` });
  }
  if (fn === '__boot') return self.postMessage({ id, ok: true, result: { version: eng.version, timings: eng.timings } });
  const t = performance.now();
  const r = eng.call(fn, args);
  self.postMessage({ id, ...r, ms: Math.round(performance.now() - t) });
};
