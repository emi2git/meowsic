"""The lyrics-by-hand endpoints (Claude / scripts) — see lyricsedit.py for the routes and the pure steps they run
(melody, apply, set_lyrics, sheet_fit), which the browser engine (web/js/engine/) runs too."""
import shutil
import threading
from pathlib import Path

from fastapi import APIRouter, Body, Depends, HTTPException

from .autofill import fill_from_library, log_fill, recredit
from . import lyricsfit as lf
from .db import carried_tags, folder_path, get_item, now_ms, uid, write_item
from .items import cfg, conn, item_dir, must_item, safe_file
from .lyricsedit import TAG, _vkey, apply_body, melody, sha, sheet_fit
from .sheetversion import refresh_staves
from .undolog import _q, record_undo

router = APIRouter(prefix='/api')


def _xml_path(cf, it) -> Path:
    if it['kind'] != 'score': raise HTTPException(400, 'Not a score')
    p = safe_file(item_dir(cf, it), it['musicxml'] or f'{it["folder"]}.musicxml')
    if not p.is_file(): raise HTTPException(404, 'No MusicXML')
    return p


@router.get('/items/{item_id}/lyrics')
def get_lyrics(item_id: str, line: str | None = None, c=Depends(conn), cf=Depends(cfg)):
    it = must_item(c, item_id)
    return melody(_xml_path(cf, it).read_text(encoding='utf-8'), line)


@router.post('/items/{item_id}/lyrics/preview')
def preview(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    from fastapi.responses import PlainTextResponse
    it = must_item(c, item_id)
    out, _ = apply_body(_xml_path(cf, it).read_text(encoding='utf-8'), body)
    return PlainTextResponse(out, media_type='application/vnd.recordare.musicxml+xml')


def keep(d: Path, name: str) -> str | None:
    """Copy items/<folder>/<name> into .history/lyrics-<ms>-<name>; returns that path (relative)."""
    if not name or not (d / name).is_file(): return None
    (d / '.history').mkdir(exist_ok=True)
    rel = f'.history/lyrics-{now_ms()}-{name}'
    while (d / rel).exists(): rel = f'.history/lyrics-{now_ms() + 1}-{name}'
    shutil.copyfile(d / name, d / rel)
    return rel


def _count(notes): return len([n for n in notes or [] if str(n.get('text') or '').strip()])


@router.post('/items/{item_id}/lyrics')
def save(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    it = must_item(c, item_id)
    p = _xml_path(cf, it)
    text = p.read_text(encoding='utf-8')
    if body.get('sha') and body['sha'] != sha(text):
        raise HTTPException(409, 'This score was changed since the editor opened it — close the editor and open it again')
    out, vs = apply_body(text, body)
    n = sum(_count(x.get('notes')) for x in vs.values())
    what = f'{n} syllable{"s" if n != 1 else ""}, verse{"s" if len(vs) > 1 else ""} {", ".join(sorted(vs, key=_vkey))}'
    if body.get('mode') == 'new':
        t = now_ms()
        new = {'id': uid('m'), 'kind': 'score', 'title': it['title'], 'artist': it.get('artist') or '',
               'tags': [*carried_tags(it.get('tags'), (TAG,)), TAG], 'createdAt': t, 'updatedAt': t, 'originAt': t,
               'version': it.get('version') or 'original', 'source': f'From the score {_q(it["title"])} + lyrics fitted by hand',
               'groupId': it.get('groupId') or uid('g'), 'key': it.get('key') or '', 'bpm': it.get('bpm'), 'ai': it.get('ai') or 0,
               'sourceUrl': it.get('sourceUrl') or ''}
        if not it.get('groupId'): c.execute('UPDATE score SET group_id=? WHERE item_id=?', (new['groupId'], it['id']))
        filled = fill_from_library(c, new)  # Album (and an empty Artist) from the library; never the key
        if filled.get('artist'): out = recredit(out, new['artist'])
        write_item(c, new, new=True)
        log_fill(c, [(new, filled)])
        d = folder_path(cf, new['folder'])
        d.mkdir(parents=True, exist_ok=True)
        (d / f'{new["folder"]}.musicxml').write_text(out, encoding='utf-8')
        cols = {'musicxml': f'{new["folder"]}.musicxml'}
        if it.get('midi') and (item_dir(cf, it) / it['midi']).is_file():
            shutil.copyfile(item_dir(cf, it) / it['midi'], d / f'{new["folder"]}.mid')
            cols['midi'] = f'{new["folder"]}.mid'
        c.execute(f'UPDATE score SET {",".join(f"{k}=?" for k in cols)} WHERE item_id=?', [*cols.values(), new['id']])
        refresh_staves(c, cf, new['id'])
        aid = record_undo(c, 'lyrics-fit', {'op': 'created', 'ids': [new['id']], 'titles': [new['title']]},
                          f'Fitted lyrics: {it["title"]}', f'New score with {what} (the score it came from is untouched)')
        return {'ok': True, 'mode': 'new', 'item': get_item(c, new['id']), 'activity': aid}
    d = p.parent
    hist = keep(d, p.name)
    orig = it.get('musicxmlOriginal')
    if not orig:  # like note edits: the first change keeps the untouched file ("Revert")
        orig = f'{it["folder"]} (original).musicxml'
        if not (d / orig).exists(): shutil.copyfile(p, d / orig)
    p.write_text(out, encoding='utf-8')
    c.execute('UPDATE score SET musicxml=?, musicxml_original=? WHERE item_id=?', (p.name, orig, it['id']))
    c.execute('UPDATE item SET updated_at=? WHERE id=?', (now_ms(), it['id']))
    refresh_staves(c, cf, it['id'])
    aid = record_undo(c, 'lyrics-fit', {'op': 'musicxml', 'id': it['id'], 'title': it['title'], 'file': p.name, 'before': hist,
                                        'beforeSha': sha(text), 'afterSha': sha(out), 'what': 'lyrics'},
                      f'Fitted lyrics: {it["title"]}', f'{what}; the score before is kept in {hist}')
    return {'ok': True, 'mode': 'this', 'item': get_item(c, it['id']), 'activity': aid, 'history': hist, 'sha': sha(out)}


def undo_musicxml(c, cf, s, mode):
    """Activities → Undo of a 'Fitted lyrics' row: the MusicXML before (from .history). What is there now is kept
    in .history too. Conflict when the score was changed again since."""
    it = get_item(c, s['id'])
    what = _q(it['title'] if it else s.get('title', ''))
    if not it or it.get('deleted'): return [{'status': 'skip', 'what': what, 'why': 'the score is gone'}]
    d = folder_path(cf, it['folder'])
    p = d / s['file']
    src = d / (s.get('before') or '')
    if not s.get('before') or not src.is_file(): return [{'status': 'conflict', 'what': what, 'why': 'the earlier file is missing from .history'}]
    now = sha(p.read_text(encoding='utf-8')) if p.is_file() else None
    if now == s.get('beforeSha'): return [{'status': 'skip', 'what': what, 'why': 'already back'}]
    if now != s.get('afterSha') and mode != 'force': return [{'status': 'conflict', 'what': what, 'why': 'the score was changed since'}]
    if mode != 'check':
        keep(d, s['file'])
        shutil.copyfile(src, p)
        c.execute('UPDATE item SET updated_at=? WHERE id=?', (now_ms(), it['id']))
        refresh_staves(c, cf, it['id'])
    return [{'status': 'ok', 'what': what}]


# ---------- the words of a sheet ----------

_reads: dict = {}  # (sheet id, updatedAt) -> {status, progress, error, path}
_lock = threading.Lock()


def _read_bg(cf, sheet, k):
    def ev(e):
        _reads[k]['progress'] = round(lf.OMR_STEP.get(e.get('step'), 0) * 0.9 + 0.1 * (e.get('progress') or 0), 3)
    try:
        _reads[k].update(status='done', path=str(lf.read_sheet(cf, sheet, ev)), progress=1)
    except Exception as e:  # shown in the editor
        _reads[k].update(status='failed', error=str(e))


@router.post('/items/{item_id}/lyrics/sheet')
def from_sheet(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    it = must_item(c, item_id)
    sh = get_item(c, str(body.get('sheetId') or ''))
    if not sh or sh['kind'] != 'sheet': raise HTTPException(404, 'No such sheet')
    k = (sh['id'], sh.get('updatedAt') or 0)
    cache = cf.work_dir / 'lyricsfit' / f"{sh['id']}-{sh.get('updatedAt') or 0}" / 'out' / 'score.musicxml'
    with _lock:
        st = _reads.get(k)
        if cache.is_file(): st = _reads[k] = {'status': 'done', 'path': str(cache), 'progress': 1}
        elif st and st['status'] == 'failed':
            _reads.pop(k, None)  # said once; the next call reads it again
            raise HTTPException(422, st.get('error') or 'Could not read the sheet')
        elif not st:
            if not sh.get('pageFiles'): raise HTTPException(400, 'That sheet has no pages')
            if not lf.omr_python(): raise HTTPException(503, 'Reading sheets is not set up on this Mac (omr/.venv missing)')
            st = _reads[k] = {'status': 'running', 'progress': 0}
            threading.Thread(target=_read_bg, args=(cf, sh, k), daemon=True).start()
    if st['status'] != 'done': return {'status': 'running', 'progress': st.get('progress', 0)}
    res = sheet_fit(_xml_path(cf, it).read_text(encoding='utf-8'), Path(st['path']).read_text(encoding='utf-8'), body.get('line'))
    return {'status': 'done', **res}
