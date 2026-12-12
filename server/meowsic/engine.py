"""The browser engine's entry (web/js/engine/, Pyodide): the score ops as pure functions of MusicXML text, the same
code the Mac server runs. Nothing here touches FastAPI, the DB or files; the web worker loads the modules listed in
ENGINE_MODULES (scripts/engine-pack writes them into web/js/engine/meowsic-py.json) and calls call(name, json).

  editnotes_preview {xml, ops, part?}                   -> staffmove.preview_of (the editor's preview answer)
  editnotes_clip    {xml, ops, start, end, staves, part?} -> {clip}
  editnotes_apply   {xml, ops}                          -> {xml, moved, sha, what, tag, check, incomplete} (a Save)
  editnotes_rebase  {base, cur, ops}                    -> {xml, applied, failed: [[i, why]], what, sha, check, incomplete}
  lyrics_melody     {xml, line?}                        -> lyricsedit.melody
  lyrics_apply      {xml, body}                         -> {xml} (lyricsedit.apply_body)
  simplepiano_preview {xml, settings}                   -> simplepiano.preview_of; `main` (music21) is Mac-only: 501
  score_chords      {xml}                               -> {chords, from}
  check_bar         {xml, bar, action, alt?}            -> {xml} (barcheck.apply_check)
  credit            {xml, source?, ai?}                 -> {xml, by, changed} (creditxml: POST /api/items/{id}/credit)
  sha               {xml}                               -> {sha}
call() answers JSON: {ok: true, result} or {ok: false, status, detail} (the HTTPException an endpoint would answer).
"""
import json
import xml.etree.ElementTree as ET

from .errors import HTTPException

# what the browser needs (scripts/engine-pack; engine_test.py checks nothing else is imported)
ENGINE_MODULES = ('__init__', 'errors', 'engine', 'staffmove', 'barops', 'rangeops', 'structops', 'rescaleops', 'noteset',
                  'barnorm', 'easerests', 'divisions', 'multipart', 'chordops', 'chordname', 'dragops', 'octaveops',
                  'evenops', 'pedalops', 'editmerge', 'lyricsedit', 'lyricsfit', 'barcheck', 'simplepiano',
                  'smoothrhythm', 'chordfind', 'creditxml')


def _parse(xml):
    return ET.fromstring(xml.encode('utf-8'))


def editnotes_preview(xml, ops=(), part=None):
    from .staffmove import preview_of
    return preview_of(xml, list(ops or []), part)


def editnotes_clip(xml, ops=(), start=None, end=None, staves=None, part=None):
    from .staffmove import clip_from
    return clip_from(xml, list(ops or []), start, end, staves, part)


def editnotes_apply(xml, ops=()):
    from .staffmove import _sha, _tag, _what, apply_ops, check_bars, incomplete_bars
    ops = list(ops or [])
    if not ops: raise HTTPException(422, 'Nothing was changed')
    out, moved = apply_ops(xml, ops)
    return {'xml': out, 'moved': moved, 'sha': _sha(out), 'what': _what(ops), 'tag': _tag(ops), 'check': check_bars(out),
            'incomplete': incomplete_bars(_parse(out))}


def editnotes_rebase(base, cur, ops=()):
    from .editmerge import rebase
    from .staffmove import _sha, _what, check_bars, incomplete_bars
    ops = list(ops or [])
    out, applied, failed = rebase(base, cur, ops)
    return {'xml': out, 'applied': applied, 'failed': [[i, why] for i, why in failed],
            'what': _what([ops[i] for i in applied]) if applied else '', 'sha': _sha(out), 'check': check_bars(out),
            'incomplete': incomplete_bars(_parse(out))}


def lyrics_melody(xml, line=None):
    from .lyricsedit import melody
    return melody(xml, line)


def lyrics_apply(xml, body):
    from .lyricsedit import apply_body
    out, _ = apply_body(xml, body or {})
    return {'xml': out}


def simplepiano_preview(xml, settings=None):
    from .simplepiano import preview_of, settings as norm
    s = norm(settings or {})
    if s.get('main'): raise HTTPException(501, 'Main note only needs the Mac (music21)')
    return preview_of(xml, s)


def score_chords(xml):
    from .chordfind import chords_of
    names, src = chords_of(xml.encode('utf-8'))
    return {'chords': names, 'from': src}


def check_bar(xml, bar, action, alt=None):
    from .barcheck import apply_check
    if action not in ('ok', 'use'): raise HTTPException(400, 'action is ok or use')
    return {'xml': apply_check(xml, int(bar), action, alt)}


def credit(xml, source='', ai=0):
    from .creditxml import credit_xml, score_byline
    by = score_byline(source or '', ai)
    out = credit_xml(xml, None, by)
    return {'xml': out, 'by': by, 'changed': out != xml}


def sha(xml):
    from .lyricsedit import sha as _sha
    return {'sha': _sha(xml)}


FUNCS = {f.__name__: f for f in (editnotes_preview, editnotes_clip, editnotes_apply, editnotes_rebase, lyrics_melody,
                                 lyrics_apply, simplepiano_preview, score_chords, check_bar, credit, sha)}


def call(name: str, args: str) -> str:
    """One call from the web worker: name + JSON args -> JSON answer (never raises for a refused op)."""
    f = FUNCS.get(name)
    if f is None: return json.dumps({'ok': False, 'status': 404, 'detail': f'No engine function {name}'})
    try:
        return json.dumps({'ok': True, 'result': f(**json.loads(args or '{}'))})
    except HTTPException as e:
        return json.dumps({'ok': False, 'status': e.status_code, 'detail': e.detail})
