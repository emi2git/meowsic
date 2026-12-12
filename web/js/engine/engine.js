// The browser engine (store engine mode 'browser', the cloud): the Mac's pure score ops (server/meowsic: staffmove,
// barops, rangeops, … editmerge) run here unchanged, in Pyodide inside a Web Worker (worker.js). Started on first use
// (~10 MB once, then the service worker's copy); one worker per page, calls answered in order.
//   await engine.call('editnotes_preview', {xml, ops, part}) -> result, or throws Error(detail) with .status
// Functions: server/meowsic/engine.py (editnotes_preview / _clip / _apply / _rebase, lyrics_*, simplepiano_preview,
// score_chords, check_bar, sha).
let worker = null, seq = 0;
const waiting = new Map();

function start() {
  worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module', name: 'meowsic-engine' });
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    if (!w) return;
    waiting.delete(data.id);
    if (data.ok) w.res(data.result);
    else w.rej(Object.assign(new Error(typeof data.detail === 'string' ? data.detail : data.detail?.message || `Failed (${data.status})`), { status: data.status }));
  };
  worker.onerror = (e) => { // the worker itself failed to load: every waiting call fails; the next call starts it again
    for (const w of waiting.values()) w.rej(Object.assign(new Error(`The editing engine could not start (${e.message || 'worker error'})`), { status: 503 }));
    waiting.clear(); worker.terminate(); worker = null;
  };
}

export function call(fn, args = {}) {
  if (!worker) start();
  const id = ++seq;
  return new Promise((res, rej) => { waiting.set(id, { res, rej }); worker.postMessage({ id, fn, args }); });
}

export const engine = {
  call,
  boot: () => call('__boot'), // {version, timings: {pyodide, modules, total} ms}
  editnotes: (xml, ops, part) => call('editnotes_preview', { xml, ops, part }),
  clip: (xml, ops, start, end, staves, part) => call('editnotes_clip', { xml, ops, start, end, staves, part }),
  apply: (xml, ops) => call('editnotes_apply', { xml, ops }),
  rebase: (base, cur, ops) => call('editnotes_rebase', { base, cur, ops }),
  sha: async (xml) => (await call('sha', { xml })).sha,
  stop() { worker?.terminate(); worker = null; },
};
