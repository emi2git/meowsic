"""The Edit notes endpoints (web/js/views/editnotes.js): preview, clip (Copy) and Save, on the Mac.
The edits themselves are pure functions of (MusicXML text, ops) in staffmove.py (+ barops, rangeops, … and
editsafe's rebase in editmerge.py); the browser engine (web/js/engine/, Pyodide) runs the very same code there.

POST /api/items/{id}/editnotes/preview  {ops, sha?, part?} -> staffmove.preview_of(...)  (nothing saved)
     (with sha: the ops replay on the score as the editor opened it — editsafe.py keeps that copy)
POST /api/items/{id}/editnotes/clip     {ops, sha?, start, end, staves, part?} -> {clip}
POST /api/items/{id}/editnotes          {ops, mode: 'this'|'new', sha?, session?, xml?} -> saved like Fit lyrics (lyricsedit.py):
     'this' keeps the file before in items/<folder>/.history/notes-<ms>-<name> + an Activities 'musicxml' step;
     'new' makes a new score in the same group, tagged "Hands moved" / "Notes edited" (Undo moves it to the Trash).
     Never a dead-end 409: the score changed since the editor opened it (sha) -> the ops are merged onto the file
     now (editsafe.rebase); what can't merge is kept with the full edit as a new version "<title> (my edits)".
     The edit session's draft (editsafe.py) goes once saved.
"""
import re
import shutil
import xml.etree.ElementTree as ET

from fastapi import APIRouter, Body, Depends, HTTPException, Request

from .autofill import fill_from_library, log_fill, recredit
from .db import carried_tags, folder_path, get_item, now_ms, uid, write_item
from .items import cfg, conn, item_dir, must_item
from .sheetversion import refresh_staves
from .staffmove import TAG, TAG_EDIT, _sha, _tag, _what, apply_ops, check_bars, clip_from, incomplete_bars, preview_of
from .undolog import _q, record_undo
from . import editsafe

router = APIRouter(prefix='/api')


def _xml_path(cf, it):
    if it['kind'] != 'score' or not it.get('musicxml'): raise HTTPException(400, 'Not a score with MusicXML')
    p = item_dir(cf, it) / it['musicxml']
    if not p.is_file(): raise HTTPException(404, 'No MusicXML')
    return p


def _text_for(cf, it, body):
    """The text the editor's ops are made on: the score as it opened it (body.sha; editsafe keeps a copy), so an
    edit by another client meanwhile never shifts the notes under the user's edits. No sha: the file now."""
    text = _xml_path(cf, it).read_text(encoding='utf-8')
    want = body.get('sha')
    if not want or want == _sha(text):
        if not body.get('ops'): editsafe.keep_base(cf, it['id'], text)
        return text
    old = editsafe.base_text(cf, it, want)
    if old is None: raise HTTPException(409, 'The score as the editor opened it is no longer on the Mac — your edits are kept as a draft; open Edit notes again to restore them')
    return old


@router.post('/items/{item_id}/editnotes/preview')
def preview(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    return _preview(c, cf, item_id, body)


def _preview(c, cf, item_id, body):
    it = must_item(c, item_id)
    return preview_of(_text_for(cf, it, body), body.get('ops') or [], body.get('part'))


@router.post('/items/{item_id}/editnotes/clip')
def clip(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    """Copy: {ops, start, end, staves} -> {clip} (rangeops.clip_of) from the score as the edits so far leave it."""
    it = must_item(c, item_id)
    return clip_from(_text_for(cf, it, body), body.get('ops') or [], body.get('start'), body.get('end'), body.get('staves'), body.get('part'))


def keep(d, name):
    (d / '.history').mkdir(exist_ok=True)
    rel = f'.history/notes-{now_ms()}-{name}'
    n = 1
    while (d / rel).exists(): rel = f'.history/notes-{now_ms() + n}-{name}'; n += 1
    shutil.copyfile(d / name, d / rel)
    return rel


def _save_new(c, cf, it, out, ops, what, title=None, source=None, detail=None):
    """A new score in the same group as `it` -> (item, activity id)."""
    t = now_ms()
    new = {'id': uid('m'), 'kind': 'score', 'title': title or it['title'], 'artist': it.get('artist') or '',
           'tags': [*carried_tags(it.get('tags'), (TAG, TAG_EDIT)), _tag(ops)], 'createdAt': t, 'updatedAt': t, 'originAt': t,
           'version': it.get('version') or 'original', 'source': source or f'From the score {_q(it["title"])}, notes edited',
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
    aid = record_undo(c, 'edit-notes', {'op': 'created', 'ids': [new['id']], 'titles': [new['title']]},
                      f'Edited notes: {new["title"]}', detail or f'New score, {what} (the score it came from is untouched)')
    return get_item(c, new['id']), aid


def _save_this(c, cf, it, p, text, out, what):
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
    aid = record_undo(c, 'edit-notes', {'op': 'musicxml', 'id': it['id'], 'title': it['title'], 'file': p.name, 'before': hist,
                                        'beforeSha': _sha(text), 'afterSha': _sha(out), 'what': 'notes were edited'},
                      f'Edited notes: {it["title"]}', f'{what}; the score before is kept in {hist}')
    return hist, aid


@router.post('/items/{item_id}/editnotes')
def save(item_id: str, request: Request, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    """{ops, mode, sha?, session?, xml?}. When the file changed since the editor opened it (sha), nothing is refused:
    the ops are replayed on the file as it is now (editsafe.rebase) and saved ("merged with a newer change"); ops
    that can't apply are left out there, and the whole edited score is kept as a new version "<title> (my edits)"."""
    it = must_item(c, item_id)
    p = _xml_path(cf, it)
    text = p.read_text(encoding='utf-8')
    ops = body.get('ops') or []
    if not ops: raise HTTPException(422, 'Nothing was changed')
    session = body.get('session') or request.headers.get(editsafe.HEADER)
    stale = bool(body.get('sha')) and body['sha'] != _sha(text)
    base = text
    if stale:
        base = editsafe.base_text(cf, it, body['sha'])
    if base is not None: full, _ = apply_ops(base, ops)  # the score exactly as the user saw it in the editor
    elif isinstance(body.get('xml'), str) and body['xml'].lstrip().startswith('<'): full = body['xml']
    else: raise HTTPException(409, 'The score as the editor opened it is no longer on the Mac, so the edits could not be replayed. Nothing was lost: they are kept as a draft in this browser — open Edit notes again to restore them')
    what = _what(ops)
    done = lambda j: (editsafe.drop_draft(cf, it['id'], session) if session and re.match(r'^[A-Za-z0-9_-]{4,64}$', session) else None, j)[1]
    if body.get('mode') == 'new':
        item, aid = _save_new(c, cf, it, full, ops, what, detail=f'New score, {what} (the score it came from is untouched)' + (' · made from the score as the editor opened it (it was changed meanwhile)' if stale else ''))
        return done({'ok': True, 'mode': 'new', 'item': item, 'activity': aid, 'incomplete': incomplete_bars(ET.fromstring(full.encode('utf-8')))})
    if not stale:
        hist, aid = _save_this(c, cf, it, p, text, full, what)
        return done({'ok': True, 'mode': 'this', 'item': get_item(c, it['id']), 'activity': aid, 'history': hist, 'sha': _sha(full), 'check': check_bars(full),
                     'incomplete': incomplete_bars(ET.fromstring(full.encode('utf-8')))})
    # changed meanwhile: merge
    merged, applied, failed = editsafe.rebase(base, text, ops) if base is not None else (text, [], [(i, 'the score before is gone') for i in range(len(ops))])
    out = {'ok': True, 'mode': 'this', 'merged': True, 'applied': len(applied), 'failed': len(failed)}
    if applied:
        hist, aid = _save_this(c, cf, it, p, text, merged, f'{_what([ops[i] for i in applied])} (merged with a newer change)')
        out.update(activity=aid, history=hist)
    final = merged if applied else text
    if failed:
        copy_item, caid = _save_new(c, cf, it, full, ops, what, title=f'{it["title"]} (my edits)',
                                    source=f'From the score {_q(it["title"])}: your edits in full (that score was changed meanwhile)',
                                    detail=f'Your edits in full ({what}), kept as a new version because the score was changed meanwhile and {len(failed)} of {len(ops)} edits could not be merged')
        out.update(copy=copy_item, copyActivity=caid)
        out['message'] = (f'This score was changed meanwhile. {len(applied)} of {len(ops)} edits were merged into it; '
                          f'all your edits are also kept in full as "{copy_item["title"]}".') if applied else \
                         (f'This score was changed meanwhile and your edits could not be merged into it — they are kept in full as "{copy_item["title"]}". This score is unchanged.')
    else: out['message'] = 'Saved — merged with a newer change to this score.'
    out.update(item=get_item(c, it['id']), sha=_sha(final), check=check_bars(final), incomplete=incomplete_bars(ET.fromstring(final.encode('utf-8'))))
    return done(out)
