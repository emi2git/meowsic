"""One cloud job run by the EXISTING Meowsic runners (server/meowsic/runners.py, voice.py) in a throwaway library.

Started by mac/helper.py with server/.venv's python, never by hand on real data:

  server/.venv/bin/python mac/run_job.py --work <temp dir> --spec <temp dir>/spec.json [--engines <dir>]

spec.json (written by the helper after it checked every value):
  {id, kind: transcribe|omr|sing|version, title, params: {...}, inputs: [{path}]}

It makes a temp Meowsic data folder <work>/lib (MEOWSIC_DATA points there, so nothing can fall back to
~/Documents/Meowsic), puts the downloaded inputs in as the source item (a sheet for omr, a score for sing / version,
an audio file for transcribe), queues a job row and runs it with runners.dispatch, exactly like the live server.
Results are copied to <work>/out under fixed names (see RESULT_NAMES in helper.py).

stdout: one line per event, '@@ ' + JSON:
  {"ev": "progress", "stage": n, "progress": 0..1, "msg": str|null}
  {"ev": "result", "status": "done"|"failed"|"cancelled", "result": {...}, "error": str}
A file <work>/cancel makes the job 'cancelled' (the runner stops at its next progress update).
--engines DIR (tests only): fake transcribe / omr / sing engines in DIR/{transcribe,omr,sing} instead of the real ones.
"""
import argparse
import json
import os
import shutil
import sqlite3
import sys
import threading
import time
import types
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]


def emit(obj):
    print('@@ ' + json.dumps(obj, ensure_ascii=False), flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--work', required=True)
    ap.add_argument('--spec', required=True)
    ap.add_argument('--engines')
    a = ap.parse_args()
    work = Path(a.work).resolve()
    spec = json.loads(Path(a.spec).read_text())
    lib = work / 'lib'
    lib.mkdir(parents=True, exist_ok=True)
    os.environ['MEOWSIC_DATA'] = str(lib)  # hard guard: any default data folder is this temp one
    if a.engines:
        eng = Path(a.engines).resolve()
        os.environ['MEOWSIC_TRANSCRIBE'] = str(eng / 'transcribe')
        os.environ['MEOWSIC_SING_PYTHON'] = sys.executable
    sys.path.insert(0, str(REPO / 'server'))
    from meowsic import db, jobs, runners, voice  # noqa: E402
    if a.engines:
        runners.OMR_DIR = eng / 'omr'
        voice.SING = eng / 'sing' / 'sing.py'
    cfg = db.Config(lib)
    db.init_db(cfg)
    try:
        jid = setup(cfg, db, spec)
    except Exception as e:
        emit({'ev': 'result', 'status': 'failed', 'error': f'bad job input: {e}', 'result': None})
        return 1
    stop = threading.Event()
    t = threading.Thread(target=watch, args=(cfg, jid, work / 'cancel', stop), daemon=True)
    t.start()
    app = types.SimpleNamespace(state=types.SimpleNamespace(cfg=cfg, job_runner=runners.dispatch))
    jobs.run_job(app, jid)
    stop.set(); t.join(5)
    c = db.connect(cfg)
    try:
        j = db.job_json(c.execute('SELECT * FROM job WHERE id=?', (jid,)).fetchone())
        status = j['status']
        last = next((e['msg'] for e in reversed(j['log']) if e.get('msg')), '')
        if status == 'done':
            try:
                result = collect(cfg, db, c, spec, j, work / 'out')
            except Exception as e:
                emit({'ev': 'result', 'status': 'failed', 'error': f'results not readable: {e}', 'result': None})
                return 1
            result['message'] = last
            emit({'ev': 'result', 'status': 'done', 'result': result, 'error': ''})
        else:
            err = last[len('Failed: '):] if last.startswith('Failed: ') else last
            emit({'ev': 'result', 'status': status, 'result': None, 'error': err or status})
    finally:
        c.close()
    return 0


def setup(cfg, db, spec) -> str:
    """The source item (sheet / score) from the inputs, then a queued job row. -> job id."""
    kind, p, ins = spec['kind'], spec.get('params') or {}, [Path(i['path']) for i in spec.get('inputs') or []]
    title = spec.get('title') or 'Untitled'
    params, t = {}, db.now_ms()
    c = db.connect(cfg)
    try:
        if kind == 'transcribe':
            if p.get('url'): params['url'] = p['url']
            elif ins: params['upload'] = str(ins[0])
            else: raise ValueError('no link or audio file')
            source = db.platform_of(p['url']) if p.get('url') else 'Audio file'
        elif kind == 'omr':
            if not ins: raise ValueError('no pages')
            sid = db.uid('s')
            it = {'id': sid, 'kind': 'sheet', 'title': p.get('sheetTitle') or title, 'artist': p.get('artist', ''),
                  'tags': p.get('tags') or [], 'createdAt': t, 'updatedAt': t, 'pages': len(ins)}
            db.write_item(c, it, new=True)
            d = db.folder_path(cfg, it['folder'])
            d.mkdir(parents=True, exist_ok=True)
            for n, f in enumerate(ins, 1):
                name = f'{it["folder"]} {n}{f.suffix.lower()}'
                shutil.copyfile(f, d / name)
                c.execute('INSERT INTO sheet_page(item_id, page, file) VALUES (?,?,?)', (sid, n, name))
            params['fromItemId'] = sid
            source = ''
        elif kind in ('sing', 'version'):
            if not ins: raise ValueError('no score')
            mid = db.uid('m')
            it = {'id': mid, 'kind': 'score', 'title': p.get('scoreTitle') or title, 'artist': p.get('artist', ''),
                  'tags': p.get('tags') or [], 'createdAt': t, 'updatedAt': t, 'version': p.get('sourceVersion') or 'original',
                  'key': p.get('key') or '', 'bpm': p.get('bpm'), 'sourceUrl': p.get('sourceUrl') or ''}
            db.write_item(c, it, new=True)
            d = db.folder_path(cfg, it['folder'])
            d.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ins[0], d / f'{it["folder"]}.musicxml')
            c.execute('UPDATE score SET musicxml=? WHERE item_id=?', (f'{it["folder"]}.musicxml', mid))
            params['fromItemId'] = mid
            if kind == 'sing':
                for k in ('voice', 'octave'):
                    if p.get(k) is not None: params[k] = p[k]
            source = '' if kind == 'version' else 'Singing voice'
        else:
            raise ValueError(f'unknown kind {kind}')
        for k in ('artist', 'tags'):
            if p.get(k) and kind in ('transcribe', 'version'): params[k] = p[k]
        outputs = p.get('outputs') or (['voice'] if kind == 'sing' else ['original'])
        jid = db.uid('job')
        c.execute("INSERT INTO job(id, kind, title, source, outputs, status, log, started_at, params) VALUES (?,?,?,?,?,'queued',?,?,?)",
                  (jid, kind, title, source, json.dumps(outputs), json.dumps([{'t': t, 'msg': 'Started'}]), t, json.dumps(params)))
        c.commit()
        return jid
    finally:
        c.close()


def watch(cfg, jid, cancel_file: Path, stop: threading.Event):
    """Forward the job row's progress as events; the cancel file → status 'cancelled'."""
    seen, last = 0, None
    while not stop.wait(0.5):
        try:
            c = sqlite3.connect(cfg.db_path, timeout=5)
            try:
                if cancel_file.exists():
                    c.execute("UPDATE job SET status='cancelled' WHERE id=? AND status IN ('queued','running')", (jid,))
                    c.commit()
                st, pr, lg = c.execute('SELECT stage, progress, log FROM job WHERE id=?', (jid,)).fetchone()
            finally:
                c.close()
        except sqlite3.Error:
            continue
        log = json.loads(lg or '[]')
        msgs = [e.get('msg') for e in log[seen:] if e.get('msg')]
        seen = len(log)
        now = (st, round(pr or 0, 2))
        if msgs or now != last:
            last = now
            for m in msgs or [None]:
                emit({'ev': 'progress', 'stage': st, 'progress': round(pr or 0, 3), 'msg': m})


def collect(cfg, db, c, spec, j, out: Path) -> dict:
    """The job's results under fixed names in out/ + what the cloud needs to make the items."""
    out.mkdir(parents=True, exist_ok=True)
    if spec['kind'] == 'sing':
        it = db.get_item(c, j['fromItemId'])
        d = db.folder_path(cfg, it['folder'])
        files = {}
        if it.get('vocalAudio') and (d / it['vocalAudio']).is_file():
            shutil.copyfile(d / it['vocalAudio'], out / 'vocal.m4a'); files['m4a'] = 'vocal.m4a'
            wav = d / (Path(it['vocalAudio']).stem + '.wav')
            if wav.is_file(): shutil.copyfile(wav, out / 'vocal.wav'); files['wav'] = 'vocal.wav'
        if 'm4a' not in files: raise RuntimeError('the voice wrote no audio')
        return {'vocal': {'files': files, 'bpm': it.get('vocalBpm')}}
    ids = j['result'] if isinstance(j['result'], list) else []
    if spec['kind'] in ('omr', 'version', 'sing'):  # the source item is not a result
        ids = [i for i in ids if i != j['fromItemId']]
    scores = []
    for i in ids:
        it = db.get_item(c, i)
        if not it or it['kind'] != 'score': continue
        v, d, files = it['version'], db.folder_path(cfg, it['folder']), {}
        for col, ext in (('musicxml', 'musicxml'), ('midi', 'mid'), ('pdf', 'pdf')):
            if it.get(col) and (d / it[col]).is_file():
                shutil.copyfile(d / it[col], out / f'{v}.{ext}'); files[col] = f'{v}.{ext}'
        chk = d / f'{it["folder"]} check.json'
        if chk.is_file():  # bars to check (omr): the page pictures get fixed names too
            data = json.loads(chk.read_text(encoding='utf-8'))
            pics = []
            for pg in data.get('pages', []):
                src = d / str(pg.get('file', ''))
                if src.is_file() and src.parent == d:
                    name = f'{v}.check-p{int(pg["page"])}.jpg'
                    shutil.copyfile(src, out / name); pg['file'] = name; pics.append(name)
            data.pop('sheetId', None)
            (out / f'{v}.check.json').write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
            files['check'] = f'{v}.check.json'
            if pics: files['checkPages'] = pics
        if 'musicxml' not in files: continue
        scores.append({'version': v, 'title': it['title'], 'artist': it['artist'], 'album': it.get('album') or '',
                       'tags': it['tags'], 'key': it.get('key') or '', 'bpm': it.get('bpm'), 'staves': it.get('staves'),
                       'source': it.get('source') or '', 'sourceUrl': it.get('sourceUrl') or '', 'files': files})
    if not scores: raise RuntimeError('the job made no score')
    return {'scores': scores}


if __name__ == '__main__':
    sys.exit(main())
