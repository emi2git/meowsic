"""Stub of transcribe/driver.py for tests: same argv and '@@ ' events, writes a tiny score per version (no download)."""
import json, os, shutil, sys
from pathlib import Path

src, versions, opts = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
root = Path(os.environ['TRANSCRIBE_ROOT'])
tiny = Path(__file__).resolve().parent.parent / 'tiny.musicxml'
if os.environ.get('STUB_FAIL') or 'fail' in src:
    print('@@ ' + json.dumps({'ev': 'error', 'error': 'stub failure'}), flush=True); sys.exit(1)
for v in versions:
    st = [{'name': n, 'status': 'done', 'secs': 0.1, 'info': None} for n in ('fetch', 'separate', 'piano notes', 'analyze', 'score')]
    print('@@ ' + json.dumps({'ev': 'stages', 'version': v, 'stages': st}), flush=True)
    d = root / 'song' / 'versions' / v
    d.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(tiny, d / 'score.musicxml')
    (d / 'score.mid').write_bytes(b'MThd\x00\x00\x00\x06\x00\x00\x00\x01\x01\xe0')
    (d / 'score.json').write_text(json.dumps({'key': 'C', 'bpm': 96}))
    print('@@ ' + json.dumps({'ev': 'made', 'version': v, 'dir': str(root / 'song'), 'has_vocals': False}), flush=True)
