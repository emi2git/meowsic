"""Stub of sing/sing.py for tests: same argv, writes fake vocal.m4a / vocal.wav and the final JSON line."""
import argparse, json
from pathlib import Path

ap = argparse.ArgumentParser()
for k in ('--xml', '--out', '--name', '--voice'): ap.add_argument(k)
ap.add_argument('--bpm', type=float); ap.add_argument('--octave', type=int); ap.add_argument('--check', action='store_true')
a = ap.parse_args()
out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
assert '<score-partwise' in Path(a.xml).read_text()
print(json.dumps({'stage': 0, 'progress': 0.5, 'msg': 'singing'}), flush=True)
(out / f'{a.name}.m4a').write_bytes(b'\x00\x00\x00\x18ftypM4A stub audio')
(out / f'{a.name}.wav').write_bytes(b'RIFF\x24\x00\x00\x00WAVEfmt stub wav')  # RIFF....WAVE: the Worker sniffs it
print(json.dumps({'done': True, 'm4a': str(out / f'{a.name}.m4a'), 'wav': str(out / f'{a.name}.wav'), 'bpm': a.bpm or 100,
                  'report': {'within50cPct': 99, 'notes': 6, 'notesSilent': 0, 'voice': a.voice or 'zh_target', 'octaveShift': 0}}), flush=True)
