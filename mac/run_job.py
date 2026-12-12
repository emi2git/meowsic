"""One cloud job run by the EXISTING Meowsic runners (server/meowsic/runners.py, voice.py) in a throwaway library.

Started by mac/helper.py with server/.venv's python, never by hand on real data:

  server/.venv/bin/python mac/run_job.py --work <temp dir> --spec <temp dir>/spec.json [--engines <dir>]

spec.json (written by the helper after it checked every value):
  {id, kind: transcribe|omr|sing|version|lyrics|simplepiano|midi|chords|tags|photos, title, params: {...}, inputs: [{path}]}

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
        from meowsic import lyricsfit
        runners.OMR_DIR = lyricsfit.OMR_DIR = eng / 'omr'
        os.environ['MEOWSIC_OMR_PY'] = sys.executable
        voice.SING = eng / 'sing' / 'sing.py'
    cfg = db.Config(lib)
    db.init_db(cfg)
    if spec['kind'] in DIRECT:  # no job row: the existing pure / library code, called here
        out = work / 'out'
        out.mkdir(parents=True, exist_ok=True)
        try:
            result = DIRECT[spec['kind']](cfg, spec, [Path(i['path']) for i in spec.get('inputs') or []], out, Path(a.engines).resolve() if a.engines else None, work / 'cancel')
        except Cancelled:
            emit({'ev': 'result', 'status': 'cancelled', 'result': None, 'error': 'cancelled'})
            return 0
        except Exception as e:
            emit({'ev': 'result', 'status': 'failed', 'result': None, 'error': str(e)[:400]})
            return 0
        emit({'ev': 'result', 'status': 'done', 'result': result, 'error': ''})
        return 0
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
        elif kind in ('sing', 'version', 'lyrics'):
            if not ins: raise ValueError('no score')
            if kind == 'lyrics':  # inputs: score.musicxml + the sheet's pages (helper order: page-<n>.*, score.musicxml)
                score_in = [f for f in ins if f.suffix.lower() in ('.musicxml', '.xml')]
                pages_in = [f for f in ins if f.suffix.lower() in ('.jpg', '.png')]
                if len(score_in) != 1 or not pages_in: raise ValueError('a lyrics job needs one score and the sheet pages')
                ins = score_in
                sid = db.uid('s')
                sh = {'id': sid, 'kind': 'sheet', 'title': p.get('sheetTitle') or title, 'artist': '', 'tags': [],
                      'createdAt': t, 'updatedAt': t, 'pages': len(pages_in)}
                db.write_item(c, sh, new=True)
                sd = db.folder_path(cfg, sh['folder'])
                sd.mkdir(parents=True, exist_ok=True)
                for n, f in enumerate(pages_in, 1):
                    name = f'{sh["folder"]} {n}{f.suffix.lower()}'
                    shutil.copyfile(f, sd / name)
                    c.execute('INSERT INTO sheet_page(item_id, page, file) VALUES (?,?,?)', (sid, n, name))
                params['sheetId'] = sid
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
            source = {'version': '', 'lyrics': ''}.get(kind, 'Singing voice')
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
    if spec['kind'] in ('omr', 'version', 'sing', 'lyrics'):  # the source item is not a result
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


# ---------- kinds run directly (no runner thread, no job row) ----------
# Each: (cfg, spec, inputs, out dir, engines dir | None, cancel file) -> result (what the helper reports as done);
# files go to out/ under the fixed names of helper.RESULT_NAMES. Progress: emit({'ev': 'progress', ...}).

class Cancelled(Exception):
    pass


def _prog(p, msg=None, stage=0):
    emit({'ev': 'progress', 'stage': stage, 'progress': round(p, 3), 'msg': msg})


def _check(cancel: Path):
    if cancel.exists(): raise Cancelled()


def run_simplepiano(cfg, spec, ins, out, eng, cancel):
    """Simple piano with "main note only" (music21): the settings on the score -> clear.musicxml (a new version)."""
    from meowsic import simplepiano as sp
    from meowsic.db import credit_xml
    p = spec.get('params') or {}
    s = sp.settings(p.get('settings') or {}, sp.defaults(heard=False))
    _prog(0.1, 'Making it simpler (main note only)')
    text = ins[0].read_text(encoding='utf-8')
    new, a, b, found = sp.make(text, s)
    _check(cancel)
    if new == text: raise RuntimeError('Nothing to change with these settings')
    new = credit_xml(new, p.get('artist') or None, 'Arranged by Meowsic')
    (out / 'clear.musicxml').write_text(new, encoding='utf-8')
    files = {'musicxml': 'clear.musicxml'}
    try:
        sp.write_midi(out / 'clear.musicxml', out / 'clear.mid'); files['midi'] = 'clear.mid'
    except Exception:
        pass
    _prog(1, f"{a['rests']} → {b['rests']} rests")
    title = p.get('scoreTitle') or spec.get('title') or 'Untitled'
    return {'scores': [{'version': 'clear', 'title': title, 'artist': p.get('artist') or '', 'tags': [*[t for t in p.get('tags') or [] if t != sp.TAG], sp.TAG],
                        'key': p.get('key') or '', 'bpm': p.get('bpm'), 'source': f'From the score “{title}”, Simple piano (main note only)',
                        'sourceUrl': p.get('sourceUrl') or '', 'files': files}], 'before': a, 'after': b}


def run_midi(cfg, spec, ins, out, eng, cancel):
    """The score's MIDI made again from its MusicXML -> score.mid."""
    from meowsic.simplepiano import write_midi
    _prog(0.2, 'Writing the MIDI')
    write_midi(ins[0], out / 'score.mid')
    if not (out / 'score.mid').is_file(): raise RuntimeError('no MIDI was written')
    return {'files': ['score.mid']}


def run_chords(cfg, spec, ins, out, eng, cancel):
    """Find chords online (chords.py): a search, or one chart from an allowed site -> result.json."""
    from meowsic import chords
    p = spec.get('params') or {}
    if eng:  # tests: no network; canned answers from the stub engines folder
        canned = json.loads((eng / 'chords' / 'answers.json').read_text())
        res = canned['search'] if p.get('op') == 'search' else canned['fetch']
    elif p.get('op') == 'search':
        _prog(0.2, 'Searching the chord sites')
        res = chords.search(p['q'], p.get('lang') or 'auto')
    else:
        _prog(0.2, 'Fetching the chords')
        res = chords.fetch_song(p['url'])  # its own allowed-host check too
    (out / 'result.json').write_text(json.dumps(res, ensure_ascii=False), encoding='utf-8')
    return {'files': ['result.json']}


def run_tags(cfg, spec, ins, out, eng, cancel):
    """AI tags (ai.py, the offline model): rows.json {rows, vocab} -> result.json {suggestions} | {groups}."""
    from meowsic import ai
    p = spec.get('params') or {}
    data = json.loads(ins[0].read_text(encoding='utf-8'))
    rows, vocab = data.get('rows') or [], [v for v in data.get('vocab') or [] if isinstance(v, str)]
    if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows): raise RuntimeError('rows.json: bad rows')
    rows = [{'id': str(r.get('id', '')), 'kind': str(r.get('kind', '')), 'title': str(r.get('title', '')), 'artist': str(r.get('artist') or ''),
             'version': str(r.get('version') or ''), 'printed': bool(r.get('printed')), 'tags': [str(t) for t in r.get('tags') or []], 'page': str(r.get('page') or '')}
            for r in rows]
    if eng:  # tests: no model; the stub answers every prompt with its first tag for every song
        def stub(prompts, max_tokens=0):
            return [json.dumps({str(n): {'add': vocab[:1], 'why': 'stub'} for n in range(1, 41)}) for _ in prompts]
        ai.complete_many = stub

    def progress(done, total, msg):
        _check(cancel)
        _prog(0.95 * done / max(total, 1), msg)
    if p.get('mode') == 'collections':
        res = {'groups': ai.collections(rows, [l for l in p.get('look') or ai.LOOKS if l in ai.LOOKS], vocab, progress, cancelled=lambda: cancel.exists())}
    else:
        res = {'suggestions': ai.autotag(rows, vocab, progress)}
    (out / 'result.json').write_text(json.dumps(res, ensure_ascii=False), encoding='utf-8')
    return {'files': ['result.json']}


PHOTOS_MAX = 60


def run_photos(cfg, spec, ins, out, eng, cancel):
    """Add sheet music from the Photos album: the photos the cloud does not have yet (known.json: photo ids, page
    sha256s, the last check) -> page-<n>.jpg + result.json {songs: [{title, pages: [{file, photoId, sha256, takenAt}]}]}.
    Photos is only read (photoimport.list_album / fetch: osxphotos in migrate/.venv; MEOWSIC_FAKE_PHOTOS in tests)."""
    import hashlib
    from PIL import Image, ImageOps
    from meowsic import grouping, photoimport as pi, titles, trim
    p = spec.get('params') or {}
    album = p.get('album') or 'SHEET'
    known = json.loads(ins[0].read_text(encoding='utf-8'))
    have_ids, have_sha, last = set(known.get('photoIds') or []), set(known.get('sha256') or []), known.get('lastCheck')
    if eng: os.environ['MEOWSIC_FAKE_PHOTOS'] = str(eng / 'photos')  # tests: never the real Photos library
    _prog(0.05, f'Looking at the album')
    a = pi.list_album(cfg, album)
    if a.get('error'): raise RuntimeError(a.get('message') or a['error'])
    new = [x for x in a.get('photos') or [] if x['id'] not in have_ids and x.get('sha256') not in have_sha
           and (last is None or (x.get('added') or x.get('date') or 0) > last)]
    new.sort(key=lambda x: x.get('date') or 0)
    new = new[:PHOTOS_MAX]
    if not new: return {'files': ['result.json'], 'songs': 0, **_write_photos(out, [])}
    tmp = out.parent / 'photos'
    tmp.mkdir(exist_ok=True)
    got = pi.fetch(cfg, album, [x['id'] for x in new], tmp)
    if isinstance(got.get('error'), str): raise RuntimeError(got.get('message') or got['error'])
    pages, vision = [], titles.available() and not eng
    for k, x in enumerate(new):
        _check(cancel)
        _prog(0.1 + 0.8 * k / len(new), f'Reading photo {k + 1} of {len(new)}')
        r = got.get(x['id']) or {}
        if r.get('error') or not r.get('file'): continue
        f = tmp / r['file']
        name = f'page-{len(pages) + 1}.jpg'
        with Image.open(f) as im: ImageOps.exif_transpose(im).convert('RGB').save(out / name, quality=90)
        pg = {'file': name, 'photoId': x['id'], 'sha256': r.get('sha256') or x.get('sha256'), 'takenAt': x.get('date'),
              'layout': grouping.layout(out / name), 'title': {'title': '', 'confidence': 0.0}}
        try: an = trim.analyze(out / name)
        except Exception: an = {}
        pg.update({'dots': an.get('dots'), 'box': an.get('box'), 'trim': an.get('trim')})
        if vision:
            try: pg['title'] = {k2: v for k2, v in titles.detect(cfg, out / name).items() if k2 in ('title', 'confidence')}
            except Exception: pass
        pages.append(pg)
    for pg, r in zip(pages, grouping.propose(pages)): pg['start'] = r['start']
    songs = []
    for pg in pages:
        if pg.get('start') or not songs:
            t = (pg['title'] or {}).get('title') or ''
            songs.append({'title': t if (pg['title'] or {}).get('confidence', 0) >= 0.5 else '', 'pages': []})
        songs[-1]['pages'].append({k2: pg[k2] for k2 in ('file', 'photoId', 'sha256', 'takenAt')})
    for n, sg in enumerate(songs, 1):
        sg['title'] = sg['title'] or f'Photos {time.strftime("%Y-%m-%d")} ({n})'
    _prog(1, f'{len(pages)} new page(s), {len(songs)} song(s)')
    return {'files': ['result.json', *[pg['file'] for pg in pages]], **_write_photos(out, songs)}


def _write_photos(out: Path, songs):
    (out / 'result.json').write_text(json.dumps({'songs': songs}, ensure_ascii=False), encoding='utf-8')
    return {'songs': len(songs)}


DIRECT = {'simplepiano': run_simplepiano, 'midi': run_midi, 'chords': run_chords, 'tags': run_tags, 'photos': run_photos}


if __name__ == '__main__':
    sys.exit(main())
