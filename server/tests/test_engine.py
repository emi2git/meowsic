"""The browser engine (engine.py, web/js/engine/): its modules stay pure (no FastAPI, DB, numpy, music21), the packed
copy for the browser is up to date, and call() answers like the endpoints. Parity with Pyodide: tests/engine/parity.mjs."""
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

from meowsic import engine

ROOT = Path(__file__).resolve().parents[2]


def test_pack_is_up_to_date():
    spec = importlib.util.spec_from_loader('engine_pack', loader=None)
    mod = importlib.util.module_from_spec(spec)
    mod.__file__ = str(ROOT / 'scripts' / 'engine-pack')
    exec((ROOT / 'scripts' / 'engine-pack').read_text(encoding='utf-8'), mod.__dict__)
    have = json.loads((ROOT / 'web' / 'js' / 'engine' / 'meowsic-py.json').read_text(encoding='utf-8'))
    assert have == mod.pack(), 'web/js/engine/meowsic-py.json is out of date: run scripts/engine-pack'


PURE = r'''
import json, sys
class Block:
    def find_spec(self, name, path=None, target=None):
        top = name.split('.')[0]
        if top in ('fastapi', 'starlette', 'pydantic', 'numpy', 'music21', 'sqlite3', 'PIL'): raise ImportError('blocked: ' + name)
        if name.startswith('meowsic.') and name.split('.')[1] not in ALLOWED: raise ImportError('not an engine module: ' + name)
sys.path.insert(0, sys.argv[1])
from meowsic.engine import ENGINE_MODULES as ALLOWED  # engine.py itself imports nothing at the top but errors
sys.meta_path.insert(0, Block())
import importlib
for m in ALLOWED: importlib.import_module('meowsic' if m == '__init__' else 'meowsic.' + m)
from meowsic import engine
x = open(sys.argv[2], encoding='utf-8').read()
a = json.loads(engine.call('editnotes_preview', json.dumps({'xml': x, 'ops': [{'op': 'pitch', 'refs': [1], 'by': 2}]})))
b = json.loads(engine.call('editnotes_preview', json.dumps({'xml': x, 'ops': [{'op': 'len', 'refs': [0], 'q': 9}]})))
print(json.dumps([a['ok'], b['ok'], b['status'], sorted(m for m in sys.modules if m.startswith('meowsic.'))]))
'''


def test_engine_modules_import_without_the_server():
    lead = Path(__file__).with_name('fixtures') / 'lead-sheet.musicxml'
    out = subprocess.run([sys.executable, '-c', PURE, str(ROOT / 'server'), str(lead)], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr[-2000:]
    ok, refused, status, mods = json.loads(out.stdout.strip().splitlines()[-1])
    assert ok and not refused and status == 400
    assert {m.split('.')[1] for m in mods} <= set(engine.ENGINE_MODULES)


def test_call_answers_like_an_endpoint():
    assert json.loads(engine.call('nope', '{}'))['status'] == 404
    r = json.loads(engine.call('editnotes_apply', json.dumps({'xml': '<score-partwise/>', 'ops': []})))
    assert r == {'ok': False, 'status': 422, 'detail': 'Nothing was changed'}
