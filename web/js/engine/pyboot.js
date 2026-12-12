// Boot the browser engine's Python (shared by worker.js in the browser and the parity test in Node):
// Pyodide (web/vendor/pyodide, self-hosted) + the pure score modules of server/meowsic packed by scripts/engine-pack
// (meowsic-py.json) written into Pyodide's in-memory file system, then meowsic.engine.call(name, json) -> json.
export async function bootEngine(loadPyodide, { indexURL, pack }) {
  const t0 = Date.now();
  const py = await loadPyodide({ indexURL, fullStdLib: false });
  const t1 = Date.now();
  py.FS.mkdirTree('/engine/meowsic');
  for (const [name, src] of Object.entries(pack.files)) py.FS.writeFile(`/engine/${name}`, src);
  const callPy = py.runPython("import sys\nsys.path.insert(0, '/engine')\nfrom meowsic.engine import call\ncall");
  // raw: the JSON text exactly as Python wrote it (the parity test compares it byte for byte)
  const raw = (fn, args = {}) => callPy(fn, JSON.stringify(args));
  const call = (fn, args = {}) => {
    try { return JSON.parse(raw(fn, args)); } catch (e) { return { ok: false, status: 500, detail: String(e?.message || e).trim().split('\n').slice(-1)[0] || 'engine error' }; }
  };
  // import every module the ops need now, not on the first edit
  py.runPython("import importlib\nfrom meowsic.engine import ENGINE_MODULES\nfor m in ENGINE_MODULES:\n    importlib.import_module('meowsic' if m == '__init__' else 'meowsic.' + m)");
  return { py, call, raw, version: pack.version, timings: { pyodide: t1 - t0, modules: Date.now() - t1 } };
}
