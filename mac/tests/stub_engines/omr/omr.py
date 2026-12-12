"""Stub of omr/omr.py for tests: same argv and JSON steps; score.musicxml + check.json with one bar to check."""
import argparse, json, shutil, sys, time
from pathlib import Path

ap = argparse.ArgumentParser()
ap.add_argument('--out', required=True); ap.add_argument('--title', default=''); ap.add_argument('--first-verse', action='store_true')
ap.add_argument('pages', nargs='+')
a = ap.parse_args()
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
import os
if os.environ.get('STUB_SLOW'):
    for i in range(600):
        print(json.dumps({'step': 'notes', 'msg': None, 'progress': i / 600}), flush=True); time.sleep(0.5)
print(json.dumps({'step': 'notes', 'msg': f'{len(a.pages)} page(s) read', 'progress': 0.5}), flush=True)
shutil.copyfile(Path(__file__).resolve().parent.parent / 'tiny.musicxml', out / 'score.musicxml')
shutil.copyfile(a.pages[0], out / ('check-p1' + Path(a.pages[0]).suffix))
(out / 'check.json').write_text(json.dumps({'pages': [{'page': 1, 'file': 'check-p1' + Path(a.pages[0]).suffix}], 'bars': [{'bar': 2, 'page': 1, 'why': 'stub'}]}))
print(json.dumps({'step': 'done', 'msg': 'done', 'report': {'bars': 2, 'check': [{'page': 1, 'bar': 2}]}}), flush=True)
