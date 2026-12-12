"""The Check bars endpoints (GET / POST /api/items/{id}/check) — see barcheck.py for the file format and the pure
steps (open_bars, apply_check, carry_lyrics …) they run; the browser engine runs those too."""
import json
import shutil
from pathlib import Path

from fastapi import APIRouter, Body, Depends, HTTPException

from .barcheck import apply_check, check_file, open_bars, page_file
from .db import now_ms
from .items import cfg, conn, item_dir, must_item
from .lyrics_api import _xml_path
from .lyricsedit import sha
from .sheetversion import refresh_staves
from .undolog import record_undo

router = APIRouter(prefix='/api')


def _load(cf, it):
    d = item_dir(cf, it)
    p = check_file(d, it['folder'])
    if not p: raise HTTPException(404, 'This score has no bars to check')
    return d, p, json.loads(p.read_text(encoding='utf-8'))


@router.get('/items/{item_id}/check')
def get_check(item_id: str, c=Depends(conn), cf=Depends(cfg)):
    it = must_item(c, item_id)
    if not check_file(item_dir(cf, it), it['folder']):  # most scores: no check kept (200, not a 404 on every open)
        return {'none': True, 'bars': [], 'pages': [], 'open': []}
    d, _, data = _load(cf, it)
    text = _xml_path(cf, it).read_text(encoding='utf-8')
    still = set(open_bars(text))
    for pg in data.get('pages', []):
        f = page_file(d, it['folder'], pg['page'])
        pg['url'] = f'/api/items/{item_id}/file/{f.name}' if f else None
    last = {}
    for x in data.get('decisions', []): last[x['bar']] = x
    for b in data.get('bars', []):
        b['open'] = b['bar'] in still
        b['decision'] = last.get(b['bar']) if not b['open'] else None
    data['open'] = sorted(still)
    data['sha'] = sha(text)
    return data


def _keep(d: Path, name: str) -> str:
    (d / '.history').mkdir(exist_ok=True)
    rel = f'.history/check-{now_ms()}-{name}'
    while (d / rel).exists(): rel = f'.history/check-{now_ms() + 1}-{name}'
    shutil.copyfile(d / name, d / rel)
    return rel


@router.post('/items/{item_id}/check')
def post_check(item_id: str, body: dict = Body(...), c=Depends(conn), cf=Depends(cfg)):
    it = must_item(c, item_id)
    d, cp, data = _load(cf, it)
    action = body.get('action')
    if action not in ('ok', 'use'): raise HTTPException(400, 'action is ok or use')
    p = _xml_path(cf, it)
    text = p.read_text(encoding='utf-8')
    if body.get('sha') and body['sha'] != sha(text): raise HTTPException(409, 'This score was changed since — open the check again')
    many = body.get('bars')
    if many is not None:  # "Mark all as looks right"
        if action != 'ok': raise HTTPException(400, 'Several bars at once: action ok only')
        try: want = open_bars(text) if many == 'all' else [int(b) for b in many]
        except (TypeError, ValueError): raise HTTPException(400, 'bars is "all" or a list of bar numbers')
        bars = [b for b in want if b in open_bars(text)]
        if not bars: raise HTTPException(409, 'No bars are waiting for a check')
    else:
        try: bars = [int(body.get('bar'))]
        except (TypeError, ValueError): raise HTTPException(400, 'bar (a number) is required')
        if bars[0] not in open_bars(text): raise HTTPException(409, f'Bar {bars[0]} is not waiting for a check')
    bar = bars[0]
    entry = next((b for b in data.get('bars', []) if b['bar'] == bar), None)
    alt = None
    if action == 'use':
        alt = next((a for a in (entry or {}).get('alternatives', []) if a['id'] == body.get('alt')), None)
        if not alt: raise HTTPException(400, 'No such other reading for this bar')
    out = text
    for b in bars: out = apply_check(out, b, action, alt['musicxml'] if alt else None)
    hist = _keep(d, p.name)
    orig = it.get('musicxmlOriginal')
    if not orig:  # like note edits: the first change keeps the untouched file ("Revert")
        orig = f'{it["folder"]} (original).musicxml'
        if not (d / orig).exists(): shutil.copyfile(p, d / orig)
    p.write_text(out, encoding='utf-8')
    c.execute('UPDATE score SET musicxml=?, musicxml_original=? WHERE item_id=?', (p.name, orig, it['id']))
    c.execute('UPDATE item SET updated_at=? WHERE id=?', (now_ms(), it['id']))
    refresh_staves(c, cf, it['id'])
    for b in bars: data.setdefault('decisions', []).append({'bar': b, 'action': action, 'alt': alt['id'] if alt else None, 'at': now_ms()})
    cp.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
    what = (f'{len(bars)} bars marked OK' if len(bars) > 1 else f'bar {bar}: ' + ('marked OK' if action == 'ok' else f'{alt["label"]} put in'))
    aid = record_undo(c, body.get('act') or 'bar-check',
                      {'op': 'musicxml', 'id': it['id'], 'title': it['title'], 'file': p.name, 'before': hist,
                       'beforeSha': sha(text), 'afterSha': sha(out), 'what': 'bar check'},
                      f'Checked a bar: {it["title"]}', f'{what}; the score before is kept in {hist}')
    return {'ok': True, 'activity': aid, 'history': hist, 'sha': sha(out), 'open': open_bars(out)}
