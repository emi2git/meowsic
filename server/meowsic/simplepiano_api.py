"""The Simple piano endpoints — see simplepiano.py for the settings and the pure steps they run."""
import shutil

from fastapi import APIRouter, Body, Depends, HTTPException

from .autofill import fill_from_library, log_fill, recredit
from .db import carried_tags, folder_path, get_item, now_ms, uid, write_item
from .items import cfg, conn, item_dir, must_item
from .sheetversion import refresh_staves
from .simplepiano import TAG, defaults, make, preview_of, settings, transcribed
from .undolog import _q, record_undo

router = APIRouter(prefix='/api')


def _xml_path(cf, it):
    if it['kind'] != 'score' or not it.get('musicxml'): raise HTTPException(400, 'Not a score with MusicXML')
    p = item_dir(cf, it) / it['musicxml']
    if not p.is_file(): raise HTTPException(404, 'No MusicXML')
    return p


@router.get('/items/{item_id}/simplepiano')
def can_simplify(item_id: str, c=Depends(conn)):
    it = must_item(c, item_id)
    ok = it.get('kind') == 'score' and bool(it.get('musicxml'))
    return {'allowed': ok, 'why': None if ok else 'Not a score with MusicXML', 'defaults': defaults(c, it), 'transcribed': transcribed(c, it)}


@router.post('/items/{item_id}/simplepiano/preview')
def preview(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    from .lyricsedit import sha
    it = must_item(c, item_id)
    text = _xml_path(cf, it).read_text(encoding='utf-8')
    s = settings(body, defaults(c, it))
    return {**preview_of(text, s), 'sha': sha(text)}


def keep(d, name):
    (d / '.history').mkdir(exist_ok=True)
    rel = f'.history/simple-{now_ms()}-{name}'
    n = 1
    while (d / rel).exists(): rel = f'.history/simple-{now_ms() + n}-{name}'; n += 1
    shutil.copyfile(d / name, d / rel)
    return rel


@router.post('/items/{item_id}/simplepiano')
def save(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    from .lyricsedit import sha
    it = must_item(c, item_id)
    p = _xml_path(cf, it)
    text = p.read_text(encoding='utf-8')
    if body.get('sha') and body['sha'] != sha(text):
        raise HTTPException(409, 'This score was changed since the preview — open Simple piano again')
    s = settings(body, defaults(c, it))
    out, a, b, found = make(text, s)
    if out == text: raise HTTPException(422, 'Nothing to change with these settings')
    what = f"{a['rests']} → {b['rests']} rests" + (f", level {s['level']}" if s['level'] else '')
    if body.get('mode') == 'new':
        t = now_ms()
        new = {'id': uid('m'), 'kind': 'score', 'title': it['title'], 'artist': it.get('artist') or '',
               'tags': [*carried_tags(it.get('tags'), (TAG,)), TAG], 'createdAt': t, 'updatedAt': t, 'originAt': t,
               'version': 'clear', 'source': f'From the score {_q(it["title"])}, Simple piano',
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
        c.execute('UPDATE score SET musicxml=? WHERE item_id=?', (f'{new["folder"]}.musicxml', new['id']))
        refresh_staves(c, cf, new['id'])
        aid = record_undo(c, 'simple-piano', {'op': 'created', 'ids': [new['id']], 'titles': [new['title']]},
                          f'Simple piano: {it["title"]}', f'New version, {what} (the score it came from is untouched)')
        return {'ok': True, 'mode': 'new', 'item': get_item(c, new['id']), 'activity': aid, 'before': a, 'after': b, 'found': found}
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
    aid = record_undo(c, 'simple-piano', {'op': 'musicxml', 'id': it['id'], 'title': it['title'], 'file': p.name, 'before': hist,
                                          'beforeSha': sha(text), 'afterSha': sha(out), 'what': 'it was made simpler'},
                      f'Simple piano: {it["title"]}', f'{what}; the score before is kept in {hist}')
    return {'ok': True, 'mode': 'this', 'item': get_item(c, it['id']), 'activity': aid, 'history': hist, 'sha': sha(out),
            'before': a, 'after': b, 'found': found}
